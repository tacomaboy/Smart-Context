"""Reverse proxy for Anthropic Messages, Codex Responses, DeepSeek, and extra providers.

Two properties the whole design hangs on:

* **Requests only.** We modify the outbound request and never the response, so
  streaming relays byte-for-byte. No SSE parsing, no re-framing, no chance of
  corrupting a ``tool_use`` block on the way back.
* **Fail open.** Any error in the local pipeline -- Ollama down, malformed body,
  a bug in the pruner -- falls back to forwarding the original bytes untouched.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

from .config import Settings
from .control_routes import register_control_routes, runtime_config_snapshot
from .local_model import LocalModel
from .providers import (
    ProviderSpec,
    apply_openai_chat_usage,
    apply_responses_usage,
    apply_usage,
    build_provider_registry,
    capture_rate_limits,
    parse_unified_windows,
    record_usage_from_json,
    resolve_upstream_url,
    sniff_usage,
)
from .pruner import (
    Pruner,
    estimate_chat_completions_tokens,
    estimate_payload_tokens,
    estimate_responses_tokens,
)
from .real_usage import RealUsageClient
from .store import (
    Store,
    session_key_for,
    session_key_for_chat_completions,
    session_key_for_responses,
)
from .tokens import estimate_tokens

log = logging.getLogger("smartcontext.proxy")

# Backwards-compatible internal aliases for callers/tests.
_runtime_config_snapshot = runtime_config_snapshot
_sniff_usage = sniff_usage
_apply_usage = apply_usage
_apply_responses_usage = apply_responses_usage
_apply_openai_chat_usage = apply_openai_chat_usage
_capture_rate_limits = capture_rate_limits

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


def _effective_provider_mode(settings: Settings, mode_override: str | None) -> str:
    if not mode_override or mode_override == "inherit":
        return settings.mode
    return mode_override


def _make_extra_anthropic_handler(app: FastAPI, settings: Settings, spec: ProviderSpec):
    async def endpoint(request: Request) -> Response:
        return await _handle_anthropic_messages(
            app,
            request,
            provider_tag=spec.id,
            effective_mode=_effective_provider_mode(settings, spec.mode_override),
            min_block_chars_override=spec.min_block_chars_override,
        )

    return endpoint


def _make_extra_chat_handler(app: FastAPI, settings: Settings, spec: ProviderSpec):
    async def endpoint(request: Request) -> Response:
        return await _handle_openai_chat_completions(
            app,
            request,
            provider_tag=spec.id,
            effective_mode=_effective_provider_mode(settings, spec.mode_override),
            min_block_chars_override=spec.min_block_chars_override,
        )

    return endpoint


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    settings.validate()
    registry = build_provider_registry(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        yield
        await app.state.client.aclose()
        await app.state.real_usage.aclose()
        app.state.store.close()

    app = FastAPI(title="smart-context", docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.settings = settings
    app.state.providers = registry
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

    register_control_routes(app, settings)

    # -------------------------------------------------------------- proxy

    @app.post("/v1/messages")
    async def messages(request: Request) -> Response:
        return await _handle_anthropic_messages(app, request)

    @app.post("/deepseek/v1/messages")
    @app.post("/deepseek/anthropic/v1/messages")
    async def deepseek_messages(request: Request) -> Response:
        return await _handle_anthropic_messages(
            app,
            request,
            provider_tag="deepseek",
            effective_mode=_effective_provider_mode(settings, settings.deepseek_mode),
            min_block_chars_override=settings.deepseek_min_block_chars,
        )

    @app.post("/deepseek/v1/chat/completions")
    @app.post("/deepseek/chat/completions")
    async def deepseek_chat_completions(request: Request) -> Response:
        return await _handle_openai_chat_completions(
            app,
            request,
            provider_tag="deepseek",
            effective_mode=_effective_provider_mode(settings, settings.deepseek_mode),
            min_block_chars_override=settings.deepseek_min_block_chars,
        )

    @app.post("/codex/responses")
    async def codex_responses(request: Request) -> Response:
        return await _handle_codex_responses(app, request)

    # Dynamic routes for any zero-code brands configured via SMARTCONTEXT_EXTRA_PROVIDERS.
    for spec in registry:
        if spec.builtin:
            continue
        prefix = spec.route_prefixes[0]
        if spec.wire_format == "anthropic":
            handler = _make_extra_anthropic_handler(app, settings, spec)
            app.add_api_route(f"{prefix}/v1/messages", handler, methods=["POST"])
        elif spec.wire_format == "openai_chat":
            handler = _make_extra_chat_handler(app, settings, spec)
            app.add_api_route(f"{prefix}/v1/chat/completions", handler, methods=["POST"])
            app.add_api_route(f"{prefix}/chat/completions", handler, methods=["POST"])

    @app.api_route(
        "/{path:path}",
        methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
    )
    async def passthrough(request: Request, path: str) -> Response:
        if path == "_smartcontext" or path.startswith("_smartcontext/"):
            return JSONResponse(status_code=404, content={"ok": False, "error": "unknown control endpoint"})
        raw = await request.body()
        if len(raw) > settings.max_request_bytes:
            return JSONResponse(
                status_code=413,
                content={"type": "error", "error": {"type": "invalid_request_error", "message": "request body too large"}},
            )
        return await _forward(app, request, raw, streaming=False, record=None)

    return app


async def _read_proxy_json(
    request: Request, *, max_bytes: int, check_encoding: bool = False
) -> tuple[bytes, dict[str, Any] | None, bool]:
    raw = await request.body()
    if len(raw) > max_bytes:
        return raw, None, True
    if check_encoding and request.headers.get("content-encoding"):
        return raw, None, False
    try:
        parsed = json.loads(raw)
        return raw, (parsed if isinstance(parsed, dict) else None), False
    except (json.JSONDecodeError, UnicodeDecodeError):
        return raw, None, False


def _init_record(
    *,
    session_key: str,
    model: Any,
    mode: str,
    streaming: bool,
    est_before: int,
    note: str,
    latest_text: str | None,
    latest_message_index: int | None,
    latest_text_block_index: int | None,
) -> dict[str, Any]:
    return {
        "ts": time.time(),
        "session_key": session_key,
        "model": model,
        "mode": mode,
        "streaming": int(streaming),
        "est_tokens_before": est_before,
        "est_tokens_after": None,
        "blocks_filtered": 0,
        "local_model_used": 0,
        "note": note,
        "latest_user_turn": latest_text,
        "latest_user_message_index": latest_message_index,
        "latest_user_text_block_index": latest_text_block_index,
        "tool_trim_tokens_saved_est": 0,
    }


def _too_large_response() -> JSONResponse:
    return JSONResponse(
        status_code=413,
        content={"type": "error", "error": {"type": "invalid_request_error", "message": "request body too large"}},
    )


async def _handle_anthropic_messages(
    app: FastAPI,
    request: Request,
    *,
    provider_tag: str | None = None,
    effective_mode: str | None = None,
    min_block_chars_override: int | None = None,
) -> Response:
    settings: Settings = app.state.settings
    started = time.perf_counter()
    raw, payload, too_large = await _read_proxy_json(request, max_bytes=settings.max_request_bytes)
    if too_large:
        return _too_large_response()
    if payload is None:
        return await _forward(app, request, raw, streaming=False, record=None)

    session_key = session_key_for(payload)
    if settings.capture:
        _capture_payload(settings, session_key, payload)
    streaming = bool(payload.get("stream"))
    mode_to_use = effective_mode or settings.mode
    latest_user_turn = _latest_user_turn_info(payload)
    record = _init_record(
        session_key=session_key,
        model=payload.get("model"),
        mode=mode_to_use,
        streaming=streaming,
        est_before=estimate_payload_tokens(payload),
        note=provider_tag or "",
        latest_text=latest_user_turn["text"] if latest_user_turn else None,
        latest_message_index=latest_user_turn["message_index"] if latest_user_turn else None,
        latest_text_block_index=latest_user_turn["text_block_index"] if latest_user_turn else None,
    )

    body = raw
    retry_original_body: bytes | None = None
    if mode_to_use == "prune":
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
                    record["note"] = f"{record.get('note', '')} | tools trimmed {before_tools}->{after_tools} ({trim_method})".strip(" |")

            result = await app.state.pruner.prune(
                working, session_key, min_block_chars_override=min_block_chars_override
            )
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
            record["note"] = f"{record.get('note', '')} | prune error, passed through: {type(exc).__name__}".strip(" |")
    else:
        record["est_tokens_after"] = record["est_tokens_before"]
        record["note"] = (
            f"{provider_tag} | shadow mode: measured only" if provider_tag else "shadow mode: measured only"
        )

    record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return await _forward(
        app,
        request,
        body,
        streaming=streaming,
        record=record,
        retry_original_body=retry_original_body,
    )


async def _handle_openai_chat_completions(
    app: FastAPI,
    request: Request,
    *,
    provider_tag: str,
    effective_mode: str,
    min_block_chars_override: int | None,
) -> Response:
    settings: Settings = app.state.settings
    started = time.perf_counter()
    raw, payload, too_large = await _read_proxy_json(
        request, max_bytes=settings.max_request_bytes, check_encoding=True
    )
    if too_large:
        return _too_large_response()
    if payload is None:
        return await _forward(app, request, raw, streaming=True, record=None, usage_kind="openai_chat")

    session_key = session_key_for_chat_completions(payload)
    if settings.capture:
        _capture_payload(settings, session_key, payload)
    streaming = bool(payload.get("stream"))
    latest_user_turn = _latest_user_turn_info(payload)
    record = _init_record(
        session_key=session_key,
        model=payload.get("model"),
        mode=effective_mode,
        streaming=streaming,
        est_before=estimate_chat_completions_tokens(payload),
        note=provider_tag,
        latest_text=latest_user_turn["text"] if latest_user_turn else None,
        latest_message_index=latest_user_turn["message_index"] if latest_user_turn else None,
        latest_text_block_index=latest_user_turn["text_block_index"] if latest_user_turn else None,
    )

    body = raw
    if effective_mode == "prune":
        try:
            result = await app.state.pruner.prune_chat_completions(
                payload,
                session_key,
                min_block_chars_override=min_block_chars_override,
            )
            record["est_tokens_after"] = result.est_after
            record["blocks_filtered"] = result.blocks_filtered
            record["local_model_used"] = int(result.local_model_used)
            record["prune_details"] = result.details
            if result.note:
                record["note"] = f"{provider_tag} | {result.note}"
            if result.modified:
                body = json.dumps(result.payload, separators=(",", ":")).encode("utf-8")
        except Exception as exc:  # noqa: BLE001 - never break the request
            log.exception("chat pruning failed; forwarding original request")
            record["note"] = f"{provider_tag} | prune error, passed through: {type(exc).__name__}"
    else:
        record["est_tokens_after"] = record["est_tokens_before"]
        record["note"] = f"{provider_tag} | shadow mode: measured only"

    record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return await _forward(app, request, body, streaming=streaming, record=record, usage_kind="openai_chat")


async def _handle_codex_responses(app: FastAPI, request: Request) -> Response:
    settings: Settings = app.state.settings
    started = time.perf_counter()
    raw, payload, too_large = await _read_proxy_json(
        request, max_bytes=settings.max_request_bytes, check_encoding=True
    )
    if too_large:
        return _too_large_response()
    if payload is None:
        return await _forward(app, request, raw, streaming=True, record=None, usage_kind="responses")

    session_key = session_key_for_responses(payload)
    if settings.capture:
        _capture_payload(settings, session_key, payload)
    streaming = bool(payload.get("stream"))
    latest = _latest_responses_user_text(payload)
    record = _init_record(
        session_key=session_key,
        model=payload.get("model"),
        mode=settings.mode,
        streaming=streaming,
        est_before=estimate_responses_tokens(payload),
        note="codex",
        latest_text=latest["text"] if latest else None,
        latest_message_index=latest["index"] if latest else None,
        latest_text_block_index=None,
    )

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
            record["note"] = f"codex | prune error, passed through: {type(exc).__name__}"
    else:
        record["est_tokens_after"] = record["est_tokens_before"]
        record["note"] = "codex | shadow mode: measured only"

    record["latency_local_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return await _forward(
        app, request, body, streaming=streaming, record=record, usage_kind="responses"
    )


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
    """Trim ``tools`` to a subset likely relevant to this turn."""
    tools = payload.get("tools")
    if not isinstance(tools, list):
        return payload, 0, 0, "none"
    if len(tools) <= max_tools:
        return payload, len(tools), len(tools), "none"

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
    """Write the raw, unredacted request to disk for offline sweep fixtures."""
    try:
        settings.captures_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(settings.captures_dir, 0o700)
        except OSError:
            pass
        name = f"{time.time_ns()}_{session_key}.json"
        dest = settings.captures_dir / name
        dest.write_text(json.dumps(payload), encoding="utf-8")
        try:
            os.chmod(dest, 0o600)
        except OSError:
            pass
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
    registry = getattr(app.state, "providers", None)

    try:
        url, _ = resolve_upstream_url(settings, request.url.path, request.url.query, registry)
    except ValueError as exc:
        log.warning("rejected unsafe upstream path %r: %s", request.url.path, exc)
        return JSONResponse(
            status_code=400,
            content={"type": "error", "error": {"type": "invalid_request_error", "message": str(exc)}},
        )

    headers = _outbound_headers(request)

    if streaming:
        return await _forward_streaming(client, store, request, url, headers, body, record, usage_kind)

    try:
        resp = await client.request(request.method, url, headers=headers, content=body)
    except httpx.HTTPError as exc:
        log.error("upstream request failed: %s", exc)
        if record is not None:
            record["status"] = 502
            record["note"] = f"{record.get('note', '')} | upstream error: {type(exc).__name__}".strip(" |")
            store.log_request(record)
        return JSONResponse(
            status_code=502,
            content={"type": "error", "error": {"type": "api_error", "message": "upstream unreachable"}},
        )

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
                record["note"] = f"{record.get('note', '')} | full-tools retry failed: {type(exc).__name__}".strip(" |")

    capture_rate_limits(store, resp.headers)
    if record is not None:
        record["status"] = resp.status_code
        record_usage_from_json(record, resp.content, usage_kind)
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
    """Relay the upstream response byte-for-byte, sniffing usage off a copy."""
    seen: dict[str, Any] = {}
    upstream_request = client.build_request(request.method, url, headers=headers, content=body)
    try:
        resp = await client.send(upstream_request, stream=True)
    except httpx.HTTPError as exc:
        log.error("upstream stream failed: %s", exc)
        if record is not None:
            record["status"] = 502
            record["note"] = f"{record.get('note', '')} | upstream error: {type(exc).__name__}".strip(" |")
            store.log_request(record)
        return JSONResponse(
            status_code=502,
            content={"type": "error", "error": {"type": "api_error", "message": "upstream unreachable"}},
        )

    capture_rate_limits(store, resp.headers)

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
                        sniff_usage(line[5:].strip().decode("utf-8", "replace"), seen)
        except httpx.HTTPError as exc:
            log.error("upstream stream failed mid-response: %s", exc)
            status = 502
            payload = json.dumps(
                {"type": "error", "error": {"type": "api_error", "message": "upstream stream interrupted"}}
            )
            yield f"event: error\ndata: {payload}\n\n".encode("utf-8")
        finally:
            await resp.aclose()
            if record is not None:
                record["status"] = status
                if usage_kind == "responses":
                    apply_responses_usage(record, seen)
                elif usage_kind == "openai_chat":
                    apply_openai_chat_usage(record, seen)
                else:
                    apply_usage(record, seen)
                store.log_request(record)

    return StreamingResponse(
        stream(),
        status_code=resp.status_code,
        headers=_inbound_headers(resp),
        media_type=resp.headers.get("content-type"),
    )
