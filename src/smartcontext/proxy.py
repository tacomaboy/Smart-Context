"""Anthropic-API-compatible reverse proxy, plus Codex's Responses API.

Point ``ANTHROPIC_BASE_URL`` at this and every Claude API client -- Claude Code,
the SDKs, the ``ant`` CLI -- routes through it. Codex reaches it through a
``model_providers`` entry whose ``base_url`` is ``http://127.0.0.1:4711/codex``
(``requires_openai_auth = true``, ``supports_websockets = false``): its
``/codex/*`` requests forward to the ChatGPT backend with their own auth.

Two properties the whole design hangs on:

* **Requests only.** We modify the outbound request and never the response, so
  streaming relays byte-for-byte. No SSE parsing, no re-framing, no chance of
  corrupting a ``tool_use`` block on the way back.
* **Fail open.** Any error in the local pipeline -- Ollama down, malformed body,
  a bug in the pruner -- falls back to forwarding the original bytes untouched.
  A context optimiser that can take your Claude access down with it is a bad
  trade at any savings.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse

from .config import Settings
from .local_model import LocalModel
from .pruner import Pruner, estimate_payload_tokens, estimate_responses_tokens
from .real_usage import RealUsageClient
from .store import Store, session_key_for, session_key_for_responses
from .tokens import estimate_tokens, relative_input_cost, usage_summary

log = logging.getLogger("smartcontext.proxy")

# Hop-by-hop headers, plus ones httpx must recompute for the rewritten body.
_SKIP_REQUEST_HEADERS = {
    "host", "content-length", "connection", "keep-alive", "transfer-encoding",
    "upgrade", "proxy-authorization", "proxy-connection", "te", "trailer",
    "accept-encoding",
}
_SKIP_RESPONSE_HEADERS = {
    "content-length", "content-encoding", "connection", "keep-alive",
    "transfer-encoding", "upgrade", "trailer",
}


def _runtime_config_snapshot(settings: Settings) -> dict[str, Any]:
    return {
        "mode": settings.mode,
        "local_model": settings.local_model,
        "min_block_chars": settings.min_block_chars,
        "keep_budget_chars": settings.keep_budget_chars,
        "chunk_chars": settings.chunk_chars,
        "trim_tools": settings.trim_tools,
        "max_tools": settings.max_tools,
        "trim_tools_retry_missing": settings.trim_tools_retry_missing,
        "scan_scope": settings.scan_scope,
    }


def _coerce_int(name: str, value: Any, *, minimum: int) -> int:
    if isinstance(value, bool):
        raise ValueError(f"{name} must be an integer")
    try:
        out = int(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{name} must be an integer") from exc
    if out < minimum:
        raise ValueError(f"{name} must be >= {minimum}")
    return out


def _coerce_bool(name: str, value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        raw = value.strip().lower()
        if raw in {"1", "true", "yes", "on"}:
            return True
        if raw in {"0", "false", "no", "off"}:
            return False
    raise ValueError(f"{name} must be a boolean")


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    settings.validate()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        yield
        await app.state.client.aclose()
        await app.state.real_usage.aclose()
        app.state.store.close()

    app = FastAPI(title="smart-context", docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.settings = settings
    app.state.store = Store(settings.db_path)
    app.state.local = LocalModel(
        model=settings.local_model,
        base=settings.ollama_base,
        timeout_s=settings.local_timeout_s,
        num_ctx=settings.local_num_ctx,
    )
    app.state.pruner = Pruner(settings, app.state.store, app.state.local)
    app.state.client = httpx.AsyncClient(
        timeout=httpx.Timeout(settings.upstream_timeout_s, connect=10.0),
        follow_redirects=False,
        # Honour a company web proxy from the environment (HTTPS_PROXY), but never
        # `smart-context intercept`: it would hand the request straight back here.
        trust_env=not _env_proxy_is_intercept(),
    )
    app.state.real_usage = RealUsageClient(settings.admin_api_key)

    # ------------------------------------------------------------ control

    @app.get("/_smartcontext/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "mode": settings.mode,
            "upstream": settings.upstream,
            "local_model": settings.local_model,
            "local_model_available": await app.state.local.available(),
            "db": str(settings.db_path),
        }

    @app.get("/_smartcontext/stats")
    async def stats() -> dict[str, Any]:
        return app.state.store.stats()

    @app.get("/_smartcontext/savings-estimate")
    async def savings_estimate() -> dict[str, Any]:
        """What trimming would save, for the dashboard's projection.

        Joins two offline results: ``tools/savings_estimate.py`` (share of real
        usage saved at each cut rate, replayed from session history) and
        ``tools/keepbench.py`` (the cut rate each local model actually achieves
        without losing the answer). Either may be missing until it is run.
        """
        results = settings.data_dir / "results"

        def load(name: str) -> Any:
            try:
                return json.loads((results / name).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None

        bench = load("keepbench.json")
        return {
            "local_model": settings.local_model,
            "mode": settings.mode,
            "savings": load("savings.json"),
            "keepbench": bench.get("summary") if isinstance(bench, dict) else None,
        }

    @app.get("/_smartcontext/rate-limits")
    async def rate_limits(limit: int = 500, provider: str | None = None) -> list[dict[str, Any]]:
        """Recorded upstream rate-limit headers, oldest first, with parsed windows.

        For Claude subscription traffic these are the plan's own utilization
        figures per window -- the live gauge Anthropic otherwise only shows
        inside its apps. They refresh only when traffic passes through here.
        """
        rows = app.state.store.rate_limits(limit=max(1, min(limit, 5000)), provider=provider)
        for row in rows:
            row["windows"] = parse_unified_windows(row["headers"])
        return rows

    @app.get("/_smartcontext/config")
    async def config() -> dict[str, Any]:
        return {"ok": True, "config": _runtime_config_snapshot(settings)}

    @app.post("/_smartcontext/config")
    async def config_update(request: Request) -> Response:
        try:
            body = await request.json()
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            return JSONResponse(status_code=400, content={"ok": False, "error": "invalid JSON body"})
        if not isinstance(body, dict):
            return JSONResponse(status_code=400, content={"ok": False, "error": "JSON body must be an object"})

        updates: dict[str, Any] = {}
        try:
            if "mode" in body:
                mode = str(body["mode"]).strip().lower()
                if mode not in {"shadow", "prune"}:
                    raise ValueError("mode must be 'shadow' or 'prune'")
                updates["mode"] = mode
            if "local_model" in body:
                raw_model = body["local_model"]
                if not isinstance(raw_model, str):
                    raise ValueError("local_model must be a string")
                model_name = raw_model.strip()
                if not model_name or len(model_name) > 120 or not re.fullmatch(r"[A-Za-z0-9._:/-]+", model_name):
                    raise ValueError("invalid local_model name")
                updates["local_model"] = model_name
            if "min_block_chars" in body:
                updates["min_block_chars"] = _coerce_int("min_block_chars", body["min_block_chars"], minimum=0)
            if "keep_budget_chars" in body:
                updates["keep_budget_chars"] = _coerce_int("keep_budget_chars", body["keep_budget_chars"], minimum=1)
            if "chunk_chars" in body:
                updates["chunk_chars"] = _coerce_int("chunk_chars", body["chunk_chars"], minimum=1)
            if "trim_tools" in body:
                updates["trim_tools"] = _coerce_bool("trim_tools", body["trim_tools"])
            if "max_tools" in body:
                updates["max_tools"] = _coerce_int("max_tools", body["max_tools"], minimum=1)
            if "trim_tools_retry_missing" in body:
                updates["trim_tools_retry_missing"] = _coerce_bool(
                    "trim_tools_retry_missing", body["trim_tools_retry_missing"]
                )
            if "scan_scope" in body:
                scan_scope = str(body["scan_scope"]).strip().lower()
                if scan_scope not in {"tail", "full"}:
                    raise ValueError("scan_scope must be 'tail' or 'full'")
                updates["scan_scope"] = scan_scope
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

        before = _runtime_config_snapshot(settings)
        try:
            for key, value in updates.items():
                setattr(settings, key, value)
            settings.validate()
            app.state.local.model = settings.local_model
        except Exception as exc:  # noqa: BLE001 - restore prior values on any validation failure
            for key, value in before.items():
                setattr(settings, key, value)
            app.state.local.model = settings.local_model
            return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

        return {"ok": True, "updated": updates, "config": _runtime_config_snapshot(settings)}

    @app.get("/_smartcontext/requests")
    async def requests_log(limit: int = 25) -> dict[str, Any]:
        return {"requests": list(app.state.store.iter_requests(limit))}

    @app.get("/_smartcontext/requests/{request_id}")
    async def request_detail(request_id: int) -> Response:
        detail = app.state.store.request_detail(request_id)
        if detail is None:
            return JSONResponse(status_code=404, content={"ok": False, "error": "not found"})
        return JSONResponse(content=detail)

    @app.post("/_smartcontext/reset")
    async def reset(wipe_chunks: bool = False) -> dict[str, Any]:
        app.state.store.reset(wipe_chunks=wipe_chunks)
        return {"ok": True, "wiped_chunks": wipe_chunks}

    @app.get("/_smartcontext/real-usage")
    async def real_usage(days: int = 7) -> dict[str, Any]:
        return await app.state.real_usage.fetch(days=days)

    @app.get("/_smartcontext/dashboard-data")
    async def dashboard_data() -> dict[str, Any]:
        store: Store = app.state.store
        stats = store.stats()
        elided = store.elided_tokens()
        sent = stats.get("total_prompt_tokens", 0)
        return {
            "mode": settings.mode,
            "local_model": settings.local_model,
            "local_model_available": await app.state.local.available(),
            "config": _runtime_config_snapshot(settings),
            "stats": stats,
            # Exact, from response usage objects.
            "sent_tokens": sent,
            # Estimated, from our own chunk sizing. Labelled as such in the UI.
            "elided_tokens_est": elided,
            "effective_multiplier": round((sent + elided) / sent, 2) if sent else None,
            "timeline": store.timeline(40),
        }

    @app.get("/dashboard", response_class=HTMLResponse)
    async def dashboard() -> HTMLResponse:
        page = Path(__file__).parent / "static" / "dashboard.html"
        return HTMLResponse(page.read_text(encoding="utf-8"))

    @app.get("/_smartcontext/recall")
    async def recall(q: str = "", handle: str = "", limit: int = 5) -> dict[str, Any]:
        store: Store = app.state.store
        if handle:
            chunk = store.get_chunk(handle)
            return {"found": bool(chunk), "content": chunk.content if chunk else None}
        results = store.search(q, limit=limit) if q else store.recent(limit=limit)
        return {
            "results": [
                {"handle": c.handle, "preview": c.preview(), "tokens_est": c.token_est}
                for c in results
            ]
        }

    @app.post("/_smartcontext/prune-text")
    async def prune_text_endpoint(request: Request) -> Response:
        """Trim a single tool output string for hook-based clients (e.g. Antigravity)."""
        started = time.perf_counter()
        try:
            body = await request.json()
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            return JSONResponse(status_code=400, content={"ok": False, "error": "invalid JSON body"})
        if not isinstance(body, dict) or not isinstance(body.get("text"), str):
            return JSONResponse(
                status_code=400,
                content={"ok": False, "error": "JSON body must be an object with string field 'text'"},
            )

        text = body["text"]
        task = str(body.get("task") or "")[:2500]
        source = str(body.get("source") or "")[:600]
        session_key = str(body.get("session_key") or "hook")[:64]
        tool_use_id = str(body["tool_use_id"]) if body.get("tool_use_id") is not None else None
        model = str(body.get("model") or "antigravity")
        client_tag = str(body.get("client") or "antigravity").strip() or "antigravity"
        est_before = estimate_tokens(text)

        if len(text) < settings.min_block_chars:
            return JSONResponse(
                content={
                    "ok": True,
                    "modified": False,
                    "text": text,
                    "handles": [],
                    "est_tokens_before": est_before,
                    "est_tokens_after": est_before,
                    "local_model_used": False,
                    "note": f"{client_tag} | below min_block_chars",
                }
            )

        record: dict[str, Any] = {
            "ts": time.time(),
            "session_key": session_key,
            "model": model,
            "mode": settings.mode,
            "streaming": 0,
            "status": 200,
            "est_tokens_before": est_before,
            "est_tokens_after": est_before,
            "blocks_filtered": 0,
            "local_model_used": 0,
            "note": client_tag,
            "latest_user_turn": task[:1600] if task else None,
            "tool_trim_tokens_saved_est": 0,
        }

        if settings.mode != "prune":
            record["note"] = f"{client_tag} | shadow mode: measured only"
            record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
            app.state.store.log_request(record)
            return JSONResponse(
                content={
                    "ok": True,
                    "modified": False,
                    "text": text,
                    "handles": [],
                    "est_tokens_before": est_before,
                    "est_tokens_after": est_before,
                    "local_model_used": False,
                    "note": record["note"],
                }
            )

        try:
            result = await app.state.pruner.prune_text(
                text,
                task=task,
                session_key=session_key,
                tool_use_id=tool_use_id,
                source=source,
            )
        except Exception as exc:  # noqa: BLE001 - fail open
            log.exception("hook text pruning failed; returning original text")
            record["note"] = f"{client_tag} | prune error, passed through: {exc}"
            record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
            app.state.store.log_request(record)
            return JSONResponse(
                content={
                    "ok": True,
                    "modified": False,
                    "text": text,
                    "handles": [],
                    "est_tokens_before": est_before,
                    "est_tokens_after": est_before,
                    "local_model_used": False,
                    "note": record["note"],
                }
            )

        record["est_tokens_after"] = result.est_after
        record["blocks_filtered"] = 1 if result.modified else 0
        record["local_model_used"] = int(result.used_local)
        record["note"] = f"{client_tag} | {result.note}" if result.note else client_tag
        record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
        if result.modified:
            record["prune_details"] = [
                {
                    "message_index": 0,
                    "block_index": 0,
                    "tool_use_id": tool_use_id,
                    "before_text": text,
                    "after_text": result.text,
                    "handles": result.handles,
                    "before_tokens_est": result.est_before,
                    "after_tokens_est": result.est_after,
                }
            ]
        app.state.store.log_request(record)
        return JSONResponse(
            content={
                "ok": True,
                "modified": result.modified,
                "text": result.text,
                "handles": result.handles,
                "est_tokens_before": result.est_before,
                "est_tokens_after": result.est_after,
                "local_model_used": result.used_local,
                "note": record["note"],
            }
        )

    # -------------------------------------------------------------- proxy

    @app.post("/v1/messages")
    async def messages(request: Request) -> Response:
        raw = await request.body()
        started = time.perf_counter()

        payload: dict[str, Any] | None
        try:
            parsed = json.loads(raw)
            payload = parsed if isinstance(parsed, dict) else None
        except (json.JSONDecodeError, UnicodeDecodeError):
            payload = None

        if payload is None:
            # Not something we understand -- forward verbatim.
            return await _forward(app, request, raw, streaming=False, record=None)

        session_key = session_key_for(payload)
        if settings.capture:
            _capture_payload(settings, session_key, payload)
        streaming = bool(payload.get("stream"))
        latest_user_turn = _latest_user_turn_info(payload)
        record: dict[str, Any] = {
            "ts": time.time(),
            "session_key": session_key,
            "model": payload.get("model"),
            "mode": settings.mode,
            "streaming": int(streaming),
            "est_tokens_before": estimate_payload_tokens(payload),
            "est_tokens_after": None,
            "blocks_filtered": 0,
            "local_model_used": 0,
            "note": "",
            "latest_user_turn": latest_user_turn["text"] if latest_user_turn else None,
            "latest_user_message_index": latest_user_turn["message_index"] if latest_user_turn else None,
            "latest_user_text_block_index": latest_user_turn["text_block_index"] if latest_user_turn else None,
            "tool_trim_tokens_saved_est": 0,
        }

        body = raw
        retry_original_body: bytes | None = None
        if settings.mode == "prune":
            try:
                working = payload
                tools_changed = False
                if settings.trim_tools:
                    latest_text = latest_user_turn["text"] if latest_user_turn else ""
                    tools_tokens_before = _estimate_tools_tokens(payload)
                    working, before_tools, after_tools, trim_method = await _trim_tools_catalog(
                        working,
                        local=app.state.local,
                        max_tools=settings.max_tools,
                        latest_user_text=latest_text,
                    )
                    tools_changed = before_tools > after_tools
                    tools_tokens_after = _estimate_tools_tokens(working)
                    record["tool_trim_tokens_saved_est"] = max(0, tools_tokens_before - tools_tokens_after)
                    if tools_changed:
                        record["note"] = f"tools trimmed {before_tools}->{after_tools} ({trim_method})"

                result = await app.state.pruner.prune(working, session_key)
                record["est_tokens_after"] = result.est_after
                record["blocks_filtered"] = result.blocks_filtered
                record["local_model_used"] = int(result.local_model_used)
                record["prune_details"] = result.details
                if result.note:
                    record["note"] = f"{record.get('note', '')} | {result.note}".strip(" |")
                if result.modified or tools_changed:
                    forward_payload = result.payload if result.modified else working
                    body = json.dumps(forward_payload).encode("utf-8")
                if tools_changed and settings.trim_tools_retry_missing:
                    retry_payload = result.payload if result.modified else working
                    if isinstance(payload.get("tools"), list):
                        retry_payload = dict(retry_payload)
                        retry_payload["tools"] = payload["tools"]
                        retry_original_body = json.dumps(retry_payload).encode("utf-8")
            except Exception as exc:  # noqa: BLE001 - never break the request
                log.exception("pruning failed; forwarding original request")
                record["note"] = f"prune error, passed through: {exc}"
        else:
            record["est_tokens_after"] = record["est_tokens_before"]
            record["note"] = "shadow mode: measured only"

        record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
        return await _forward(
            app,
            request,
            body,
            streaming=streaming,
            record=record,
            retry_original_body=retry_original_body,
        )

    @app.post("/codex/responses")
    async def codex_responses(request: Request) -> Response:
        raw = await request.body()
        started = time.perf_counter()

        payload: dict[str, Any] | None = None
        # A compressed body is opaque to us; forward it as-is (fail open).
        if not request.headers.get("content-encoding"):
            try:
                parsed = json.loads(raw)
                payload = parsed if isinstance(parsed, dict) else None
            except (json.JSONDecodeError, UnicodeDecodeError):
                payload = None

        if payload is None:
            # Codex always streams; relaying as a stream is correct either way.
            return await _forward(app, request, raw, streaming=True, record=None, usage_kind="responses")

        session_key = session_key_for_responses(payload)
        if settings.capture:
            _capture_payload(settings, session_key, payload)
        streaming = bool(payload.get("stream"))
        latest = _latest_responses_user_text(payload)
        record: dict[str, Any] = {
            "ts": time.time(),
            "session_key": session_key,
            "model": payload.get("model"),
            "mode": settings.mode,
            "streaming": int(streaming),
            "est_tokens_before": estimate_responses_tokens(payload),
            "est_tokens_after": None,
            "blocks_filtered": 0,
            "local_model_used": 0,
            "note": "codex",
            "latest_user_turn": latest["text"] if latest else None,
            "latest_user_message_index": latest["index"] if latest else None,
            "latest_user_text_block_index": None,
            "tool_trim_tokens_saved_est": 0,
        }

        body = raw
        if settings.mode == "prune":
            try:
                result = await app.state.pruner.prune_responses(payload, session_key)
                record["est_tokens_after"] = result.est_after
                record["blocks_filtered"] = result.blocks_filtered
                record["local_model_used"] = int(result.local_model_used)
                record["prune_details"] = result.details
                if result.note:
                    record["note"] = f"codex | {result.note}"
                if result.modified:
                    body = json.dumps(result.payload, separators=(",", ":")).encode("utf-8")
            except Exception as exc:  # noqa: BLE001 - never break the request
                log.exception("codex pruning failed; forwarding original request")
                record["note"] = f"codex | prune error, passed through: {exc}"
        else:
            record["est_tokens_after"] = record["est_tokens_before"]
            record["note"] = "codex | shadow mode: measured only"

        record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
        return await _forward(
            app, request, body, streaming=streaming, record=record, usage_kind="responses"
        )

    @app.api_route(
        "/{path:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )
    async def passthrough(request: Request, path: str) -> Response:
        if path == "_smartcontext" or path.startswith("_smartcontext/"):
            return JSONResponse(status_code=404, content={"ok": False, "error": "unknown control endpoint"})
        raw = await request.body()
        return await _forward(app, request, raw, streaming=False, record=None)

    return app


def _env_proxy_is_intercept(env: dict[str, str] | None = None) -> bool:
    """True when HTTPS_PROXY (any case) points at the local intercept proxy."""
    from urllib.parse import urlsplit

    env = os.environ if env is None else env
    intercept_port = int(env.get("SMARTCONTEXT_INTERCEPT_PORT", "4712"))
    for key in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"):
        value = env.get(key)
        if not value:
            continue
        try:
            url = urlsplit(value if "://" in value else f"http://{value}")
            if url.hostname in {"127.0.0.1", "localhost", "::1"} and url.port == intercept_port:
                return True
        except ValueError:
            continue
    return False


def _is_codex_path(path: str) -> bool:
    return path == "/codex" or path.startswith("/codex/")


def _latest_responses_user_text(payload: dict[str, Any], limit: int = 1600) -> dict[str, Any] | None:
    """Preview and index of the newest user message in a Responses ``input``."""
    items = payload.get("input")
    if not isinstance(items, list):
        return None
    for index in range(len(items) - 1, -1, -1):
        item = items[index]
        if not isinstance(item, dict) or item.get("type") != "message" or item.get("role") != "user":
            continue
        content = item.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            text = " ".join(
                part.get("text", "") for part in content
                if isinstance(part, dict) and isinstance(part.get("text"), str)
            )
        else:
            continue
        return {"text": text[:limit], "index": index}
    return None


_UNIFIED_WINDOW = re.compile(r"^anthropic-ratelimit-unified-([a-z0-9_]+)-(utilization|reset|status)$")


def parse_unified_windows(headers: dict[str, str]) -> dict[str, dict[str, Any]]:
    """Group ``anthropic-ratelimit-unified-<window>-<field>`` headers by window.

    ``utilization`` is a 0-1 fraction of the window used; ``reset`` becomes
    ``resets_at`` in epoch milliseconds.
    """
    windows: dict[str, dict[str, Any]] = {}
    for name, value in headers.items():
        match = _UNIFIED_WINDOW.match(name.lower())
        if not match:
            continue
        window, field_name = match.groups()
        entry = windows.setdefault(window, {})
        if field_name == "utilization":
            try:
                entry["utilization"] = float(value)
            except ValueError:
                pass
        elif field_name == "reset":
            try:
                number = float(value)
                entry["resets_at"] = int(number * 1000 if number < 1e12 else number)
            except ValueError:
                entry["reset_raw"] = value
        else:
            entry["status"] = value
    return windows


def _capture_rate_limits(store: Store, headers: httpx.Headers) -> None:
    """Keep the upstream's rate-limit headers. Diagnostic: never load-bearing."""
    try:
        found = {
            k.lower(): v for k, v in headers.items() if k.lower().startswith("anthropic-ratelimit-")
        }
        if found:
            store.log_rate_limit("anthropic", found)
    except Exception:  # noqa: BLE001
        log.exception("failed to record rate-limit headers")


def _latest_user_turn_info(payload: dict[str, Any], limit: int = 1600) -> dict[str, Any] | None:
    """Best-effort text preview and location of the newest user turn."""
    messages = payload.get("messages")
    if not isinstance(messages, list):
        return None

    for message_index in range(len(messages) - 1, -1, -1):
        message = messages[message_index]
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        content = message.get("content")
        text, text_block_index = _content_to_text(content)
        if not text:
            return None
        text = text.strip()
        if len(text) > limit:
            text = text[: limit - 1] + "…"
        return {
            "text": text,
            "message_index": message_index,
            "text_block_index": text_block_index,
        }
    return None


def _content_to_text(content: Any) -> tuple[str, int | None]:
    if isinstance(content, str):
        return content, None
    if isinstance(content, list):
        parts: list[str] = []
        first_text_block_index: int | None = None
        for i, block in enumerate(content):
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and isinstance(block.get("text"), str):
                if first_text_block_index is None:
                    first_text_block_index = i
                parts.append(block["text"])
        if parts:
            return "\n\n".join(parts), first_text_block_index
    try:
        return json.dumps(content, ensure_ascii=False), None
    except Exception:
        return "", None


def _recent_tool_use_names(payload: dict[str, Any], limit: int = 32) -> set[str]:
    names: set[str] = set()
    messages = payload.get("messages")
    if not isinstance(messages, list):
        return names

    for msg in reversed(messages):
        if not isinstance(msg, dict):
            continue
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name = block.get("name")
            if isinstance(name, str) and name.strip():
                names.add(name.strip().lower())
                if len(names) >= limit:
                    return names
    return names


async def _trim_tools_catalog(
    payload: dict[str, Any],
    *,
    local: LocalModel,
    max_tools: int,
    latest_user_text: str,
) -> tuple[dict[str, Any], int, int, str]:
    """Trim `tools` to a subset likely relevant to this turn.

    Primary path uses the local model; fallback uses a deterministic heuristic.
    """
    tools = payload.get("tools")
    if not isinstance(tools, list):
        return payload, 0, 0, "none"
    if len(tools) <= max_tools:
        return payload, len(tools), len(tools), "none"

    # Local-model ranking first: summarize each tool as one chunk and ask for
    # the indices most likely needed for this turn.
    chunks: list[str] = []
    for i, tool in enumerate(tools):
        if isinstance(tool, dict):
            name = str(tool.get("name") or f"tool_{i}")
            desc = str(tool.get("description") or "")[:400]
            schema = json.dumps(tool.get("input_schema") or tool.get("parameters") or {}, ensure_ascii=False)[:1200]
            chunks.append(f"name: {name}\ndescription: {desc}\nschema: {schema}")
        else:
            chunks.append(str(tool)[:1800])

    decision = await local.select_chunks(
        task=(latest_user_text or "Pick tools relevant to the current user request."),
        chunks=chunks,
        keep_at_least=0,
    )
    if decision is not None and decision.keep:
        keep_local = sorted(idx for idx in decision.keep if 0 <= idx < len(tools))[:max_tools]
        if keep_local:
            trimmed = dict(payload)
            trimmed["tools"] = [tools[i] for i in keep_local]
            return trimmed, len(tools), len(keep_local), "local"

    # Fallback: deterministic heuristic if local selection is unavailable.
    recent_used = _recent_tool_use_names(payload)
    user_text = (latest_user_text or "").lower()

    ranked: list[tuple[int, int]] = []
    for idx, tool in enumerate(tools):
        score = 0
        name = ""
        if isinstance(tool, dict) and isinstance(tool.get("name"), str):
            name = tool["name"].strip()
        low = name.lower()

        if low and low in recent_used:
            score += 100
        if low and user_text:
            relaxed = re.sub(r"[^a-z0-9]+", " ", low).strip()
            if low in user_text or (relaxed and relaxed in user_text):
                score += 10

        ranked.append((score, idx))

    ranked.sort(key=lambda pair: (-pair[0], pair[1]))
    keep_idx = sorted(idx for score, idx in ranked[:max_tools] if score > 0)

    trimmed = dict(payload)
    trimmed["tools"] = [tools[i] for i in keep_idx]
    return trimmed, len(tools), len(keep_idx), "heuristic"


def _outbound_headers(request: Request) -> dict[str, str]:
    return {
        k: v for k, v in request.headers.items()
        if k.lower() not in _SKIP_REQUEST_HEADERS
    }


def _estimate_tools_tokens(payload: dict[str, Any]) -> int:
    tools = payload.get("tools")
    if not isinstance(tools, list):
        return 0
    total = 0
    for tool in tools:
        try:
            text = json.dumps(tool, ensure_ascii=False)
        except (TypeError, ValueError):
            text = str(tool)
        total += estimate_tokens(text)
    return total


def _inbound_headers(resp: httpx.Response) -> dict[str, str]:
    return {
        k: v for k, v in resp.headers.items()
        if k.lower() not in _SKIP_RESPONSE_HEADERS
    }


def _capture_payload(settings: Settings, session_key: str, payload: dict[str, Any]) -> None:
    """Write the raw, unredacted request to disk for offline sweep fixtures.

    Best-effort only -- a capture failure must never affect the live request,
    same fail-open rule as the pruner itself.
    """
    try:
        settings.captures_dir.mkdir(parents=True, exist_ok=True)
        name = f"{time.time_ns()}_{session_key}.json"
        (settings.captures_dir / name).write_text(
            json.dumps(payload), encoding="utf-8"
        )
    except Exception:  # noqa: BLE001 - capture is diagnostic, never load-bearing
        log.exception("failed to capture request payload")


async def _forward(
    app: FastAPI,
    request: Request,
    body: bytes,
    *,
    streaming: bool,
    record: dict[str, Any] | None,
    retry_original_body: bytes | None = None,
    usage_kind: str = "anthropic",
) -> Response:
    settings: Settings = app.state.settings
    client: httpx.AsyncClient = app.state.client
    store: Store = app.state.store

    base = settings.codex_upstream if _is_codex_path(request.url.path) else settings.upstream
    url = f"{base}{request.url.path}"
    if request.url.query:
        url = f"{url}?{request.url.query}"
    headers = _outbound_headers(request)

    if streaming:
        return await _forward_streaming(client, store, request, url, headers, body, record, usage_kind)

    try:
        resp = await client.request(request.method, url, headers=headers, content=body)
    except httpx.HTTPError as exc:
        log.error("upstream request failed: %s", exc)
        if record is not None:
            record["status"] = 502
            record["note"] = f"{record.get('note', '')} | upstream error: {exc}".strip(" |")
            store.log_request(record)
        return JSONResponse(
            status_code=502,
            content={"type": "error", "error": {"type": "api_error", "message": f"upstream unreachable: {exc}"}},
        )

    # One-shot fallback: if tools were trimmed and upstream rejects with a
    # missing-tool style error, retry once with the original tool catalog.
    if retry_original_body is not None and _is_missing_tool_error(resp):
        try:
            retry_resp = await client.request(request.method, url, headers=headers, content=retry_original_body)
            if record is not None:
                record["note"] = (
                    f"{record.get('note', '')} | auto-retried with full tools after missing-tool error"
                ).strip(" |")
            resp = retry_resp
        except httpx.HTTPError as exc:
            log.warning("retry with full tools failed: %s", exc)
            if record is not None:
                record["note"] = f"{record.get('note', '')} | full-tools retry failed: {exc}".strip(" |")

    _capture_rate_limits(store, resp.headers)
    if record is not None:
        record["status"] = resp.status_code
        _record_usage_from_json(record, resp.content, usage_kind)
        store.log_request(record)

    return Response(
        content=resp.content,
        status_code=resp.status_code,
        headers=_inbound_headers(resp),
        media_type=resp.headers.get("content-type"),
    )


def _is_missing_tool_error(resp: httpx.Response) -> bool:
    if resp.status_code not in {400, 404, 409, 422}:
        return False
    try:
        payload = resp.json()
    except ValueError:
        return False
    if not isinstance(payload, dict):
        return False

    message = ""
    if isinstance(payload.get("error"), dict):
        message = str(payload["error"].get("message") or "")
    if not message:
        message = str(payload.get("message") or "")
    m = message.lower()
    if "tool" not in m:
        return False
    return (
        "not available" in m
        or "not found" in m
        or "unknown tool" in m
        or "tool not" in m
    )


async def _forward_streaming(
    client: httpx.AsyncClient,
    store: Store,
    request: Request,
    url: str,
    headers: dict[str, str],
    body: bytes,
    record: dict[str, Any] | None,
    usage_kind: str = "anthropic",
):
    """Relay the upstream response byte-for-byte, sniffing usage off a copy.

    The upstream is contacted *before* the response starts, so the client gets
    the upstream's real status and headers. Answering 200 regardless would
    hide a 429 or 529 from the client's retry logic, and dropping the headers
    would strip the rate-limit figures both Claude Code and Codex read.
    """
    seen: dict[str, Any] = {}
    upstream_request = client.build_request(request.method, url, headers=headers, content=body)
    try:
        resp = await client.send(upstream_request, stream=True)
    except httpx.HTTPError as exc:
        log.error("upstream stream failed: %s", exc)
        if record is not None:
            record["status"] = 502
            record["note"] = f"{record.get('note', '')} | upstream error: {exc}".strip(" |")
            store.log_request(record)
        return JSONResponse(
            status_code=502,
            content={"type": "error", "error": {"type": "api_error", "message": f"upstream unreachable: {exc}"}},
        )

    _capture_rate_limits(store, resp.headers)

    async def stream():
        status = resp.status_code
        pending = b""
        try:
            async for chunk in resp.aiter_bytes():
                yield chunk
                pending += chunk
                *lines, pending = pending.split(b"\n")
                for line in lines:
                    if line.startswith(b"data:"):
                        _sniff_usage(line[5:].strip().decode("utf-8", "replace"), seen)
        except httpx.HTTPError as exc:
            log.error("upstream stream failed mid-response: %s", exc)
            status = 502
            payload = json.dumps(
                {"type": "error", "error": {"type": "api_error", "message": str(exc)}}
            )
            yield f"event: error\ndata: {payload}\n\n".encode("utf-8")
        finally:
            await resp.aclose()
            if record is not None:
                record["status"] = status
                if usage_kind == "responses":
                    _apply_responses_usage(record, seen)
                else:
                    _apply_usage(record, seen)
                store.log_request(record)

    return StreamingResponse(
        stream(),
        status_code=resp.status_code,
        headers=_inbound_headers(resp),
        media_type=resp.headers.get("content-type"),
    )


def _sniff_usage(data: str, seen: dict[str, Any]) -> None:
    """Accumulate usage fields from message_start / message_delta events.

    ``message_start`` carries input and cache counts; ``message_delta`` carries
    the final output count. Merging both gives the full picture.
    """
    if not data or data == "[DONE]":
        return
    try:
        event = json.loads(data)
    except json.JSONDecodeError:
        return
    if not isinstance(event, dict):
        return

    usage = event.get("usage")
    if usage is None and isinstance(event.get("message"), dict):
        usage = event["message"].get("usage")
    # Responses API: `response.completed` carries usage under `response`.
    if usage is None and isinstance(event.get("response"), dict):
        usage = event["response"].get("usage")
    if isinstance(usage, dict):
        for key, value in usage.items():
            if isinstance(value, int) and value:
                seen[key] = value
            elif isinstance(value, dict):
                # e.g. input_tokens_details.cached_tokens
                for inner, inner_value in value.items():
                    if isinstance(inner_value, int) and inner_value:
                        seen[f"{key}.{inner}"] = inner_value


def _record_usage_from_json(record: dict[str, Any], content: bytes, usage_kind: str = "anthropic") -> None:
    try:
        parsed = json.loads(content)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return
    if isinstance(parsed, dict):
        if usage_kind == "responses":
            _apply_responses_usage(record, parsed.get("usage") or {})
        else:
            _apply_usage(record, parsed.get("usage") or {})


def _usage_detail(usage: dict[str, Any], outer: str, inner: str) -> int:
    flat = usage.get(f"{outer}.{inner}")
    if isinstance(flat, int):
        return flat
    nested = usage.get(outer)
    if isinstance(nested, dict) and isinstance(nested.get(inner), int):
        return nested[inner]
    return 0


def _apply_responses_usage(record: dict[str, Any], usage: dict[str, Any]) -> None:
    """Responses usage nests cached input inside input_tokens; split it out."""
    total_in = int(usage.get("input_tokens") or 0)
    cached = _usage_detail(usage, "input_tokens_details", "cached_tokens")
    summary = {
        "input_tokens": max(0, total_in - cached),
        "cache_read_input_tokens": cached,
        "cache_creation_input_tokens": 0,
        "output_tokens": int(usage.get("output_tokens") or 0),
    }
    record["input_tokens"] = summary["input_tokens"]
    record["cache_read_tokens"] = summary["cache_read_input_tokens"]
    record["cache_write_tokens"] = 0
    record["output_tokens"] = summary["output_tokens"]
    record["relative_input_cost"] = round(relative_input_cost(summary), 2)


def _apply_usage(record: dict[str, Any], usage: dict[str, Any]) -> None:
    summary = usage_summary(usage)
    record["input_tokens"] = summary["input_tokens"]
    record["cache_read_tokens"] = summary["cache_read_input_tokens"]
    record["cache_write_tokens"] = summary["cache_creation_input_tokens"]
    record["output_tokens"] = summary["output_tokens"]
    record["relative_input_cost"] = round(relative_input_cost(summary), 2)
