"""Control, inspection, and hook endpoints (``/_smartcontext/*`` and ``/dashboard``)."""

from __future__ import annotations

import hmac
import json
import logging
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse

from .config import Settings
from .providers.registry import build_provider_registry, serialize_providers
from .providers.usage import parse_unified_windows
from .store import Store
from .tokens import estimate_tokens

log = logging.getLogger("smartcontext.control")

_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$")
_LOCALHOST_HOSTS = {"localhost", "127.0.0.1", "::1"}
_MUTATING_METHODS = {"POST", "PUT", "DELETE", "PATCH"}


def is_localhost_origin(origin: str | None) -> bool:
    """Allow requests without Origin (CLI/curl) or originating from loopback."""
    if not origin:
        return True
    try:
        host = (urlsplit(origin).hostname or "").lower()
    except ValueError:
        return False
    return host in _LOCALHOST_HOSTS


def _clamp_int(value: int, *, minimum: int, maximum: int) -> int:
    return max(minimum, min(maximum, int(value)))


def runtime_config_snapshot(settings: Settings) -> dict[str, Any]:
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
        "deepseek_mode": settings.deepseek_mode,
        "deepseek_min_block_chars": settings.deepseek_min_block_chars,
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


def _check_control_access(request: Request, settings: Settings) -> Response | None:
    if request.method in _MUTATING_METHODS:
        origin = request.headers.get("origin")
        if not is_localhost_origin(origin):
            return JSONResponse(status_code=403, content={"ok": False, "error": "forbidden origin"})
    if settings.control_token:
        auth = request.headers.get("authorization") or ""
        expected = f"Bearer {settings.control_token}"
        if not hmac.compare_digest(auth.encode("utf-8"), expected.encode("utf-8")):
            return JSONResponse(status_code=401, content={"ok": False, "error": "unauthorized"})
    return None


def register_control_routes(app: FastAPI, settings: Settings) -> None:
    """Attach control, telemetry, provider discovery, and hook routes to ``app``."""

    @app.get("/_smartcontext/health")
    async def health() -> dict[str, Any]:
        available = await app.state.local.available()
        return {
            "ok": True,
            "mode": settings.mode,
            "upstream": settings.upstream,
            "local_model": settings.local_model,
            "local_model_available": available,
            "ollama_base": getattr(app.state.local, "_live_base", None),
            "db": str(settings.db_path),
        }

    @app.get("/_smartcontext/providers")
    async def providers_list(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        registry = getattr(app.state, "providers", None) or build_provider_registry(settings)
        return JSONResponse(content={"providers": serialize_providers(settings, registry)})

    @app.get("/_smartcontext/stats")
    async def stats(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        return JSONResponse(content=app.state.store.stats())

    @app.get("/_smartcontext/savings-estimate")
    async def savings_estimate(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        results = settings.data_dir / "results"

        def load(name: str) -> Any:
            try:
                return json.loads((results / name).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return None

        bench = load("keepbench.json")
        return JSONResponse(
            content={
                "local_model": settings.local_model,
                "mode": settings.mode,
                "savings": load("savings.json"),
                "keepbench": bench.get("summary") if isinstance(bench, dict) else None,
            }
        )

    @app.get("/_smartcontext/rate-limits")
    async def rate_limits(
        request: Request, limit: int = 500, provider: str | None = None
    ) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        rows = app.state.store.rate_limits(
            limit=_clamp_int(limit, minimum=1, maximum=5000), provider=provider
        )
        for row in rows:
            row["windows"] = parse_unified_windows(row["headers"])
        return JSONResponse(content=rows)

    @app.get("/_smartcontext/config")
    async def config(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        return JSONResponse(content={"ok": True, "config": runtime_config_snapshot(settings)})

    @app.post("/_smartcontext/config")
    async def config_update(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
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
                if (
                    not model_name
                    or ".." in model_name
                    or model_name.endswith("/")
                    or not _MODEL_NAME_RE.fullmatch(model_name)
                ):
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
            if "deepseek_mode" in body:
                ds_mode = str(body["deepseek_mode"]).strip().lower()
                if ds_mode not in {"inherit", "prune", "shadow"}:
                    raise ValueError("deepseek_mode must be 'inherit', 'prune', or 'shadow'")
                updates["deepseek_mode"] = ds_mode
            if "deepseek_min_block_chars" in body:
                updates["deepseek_min_block_chars"] = _coerce_int(
                    "deepseek_min_block_chars", body["deepseek_min_block_chars"], minimum=0
                )
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

        before = runtime_config_snapshot(settings)
        try:
            for key, value in updates.items():
                setattr(settings, key, value)
            settings.validate()
            app.state.local.model = settings.local_model
        except Exception:  # noqa: BLE001 - restore prior values on any validation failure
            log.exception("failed to apply runtime config update")
            for key, value in before.items():
                setattr(settings, key, value)
            app.state.local.model = settings.local_model
            return JSONResponse(status_code=400, content={"ok": False, "error": "invalid configuration update"})

        return JSONResponse(content={"ok": True, "updated": updates, "config": runtime_config_snapshot(settings)})

    @app.get("/_smartcontext/requests")
    async def requests_log(request: Request, limit: int = 25) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        clamped = _clamp_int(limit, minimum=1, maximum=5000)
        return JSONResponse(content={"requests": list(app.state.store.iter_requests(clamped))})

    @app.get("/_smartcontext/requests/{request_id}")
    async def request_detail(request: Request, request_id: int) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        detail = app.state.store.request_detail(request_id)
        if detail is None:
            return JSONResponse(status_code=404, content={"ok": False, "error": "not found"})
        return JSONResponse(content=detail)

    @app.post("/_smartcontext/reset")
    async def reset(request: Request, wipe_chunks: bool = False) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        app.state.store.reset(wipe_chunks=wipe_chunks)
        return JSONResponse(content={"ok": True, "wiped_chunks": wipe_chunks})

    @app.get("/_smartcontext/real-usage")
    async def real_usage(request: Request, days: int = 7) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        return JSONResponse(content=await app.state.real_usage.fetch(days=_clamp_int(days, minimum=1, maximum=90)))

    @app.get("/_smartcontext/dashboard-data")
    async def dashboard_data(request: Request) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        store: Store = app.state.store
        stats_data = store.stats()
        elided = store.elided_tokens()
        sent = stats_data.get("total_prompt_tokens", 0)
        return JSONResponse(
            content={
                "mode": settings.mode,
                "local_model": settings.local_model,
                "local_model_available": await app.state.local.available(),
                "config": runtime_config_snapshot(settings),
                "stats": stats_data,
                "sent_tokens": sent,
                "elided_tokens_est": elided,
                "effective_multiplier": round((sent + elided) / sent, 2) if sent else None,
                "timeline": store.timeline(40),
            }
        )

    @app.get("/dashboard", response_class=HTMLResponse)
    async def dashboard() -> HTMLResponse:
        page = Path(__file__).parent / "static" / "dashboard.html"
        return HTMLResponse(page.read_text(encoding="utf-8"))

    @app.get("/_smartcontext/recall")
    async def recall(request: Request, q: str = "", handle: str = "", limit: int = 5) -> Response:
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        store: Store = app.state.store
        if handle:
            chunk = store.get_chunk(handle)
            return JSONResponse(content={"found": bool(chunk), "content": chunk.content if chunk else None})
        clamped = _clamp_int(limit, minimum=1, maximum=50)
        results = store.search(q, limit=clamped) if q else store.recent(limit=clamped)
        return JSONResponse(
            content={
                "results": [
                    {"handle": c.handle, "preview": c.preview(), "tokens_est": c.token_est}
                    for c in results
                ]
            }
        )

    @app.post("/_smartcontext/prune-text")
    async def prune_text_endpoint(request: Request) -> Response:
        """Trim a single tool output string for hook-based clients (e.g. Antigravity)."""
        denied = _check_control_access(request, settings)
        if denied is not None:
            return denied
        started = time.perf_counter()
        raw = await request.body()
        if len(raw) > settings.max_request_bytes:
            return JSONResponse(status_code=413, content={"ok": False, "error": "request body too large"})
        try:
            body = json.loads(raw)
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
            record["note"] = f"{client_tag} | prune error, passed through: {type(exc).__name__}"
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
                    "before_text": text[:200_000],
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
