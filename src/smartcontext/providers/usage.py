"""Rate-limit header parsing and upstream token-usage extraction."""

from __future__ import annotations

import json
import logging
import re
from typing import Any

import httpx

from ..store import Store
from ..tokens import openai_chat_usage_summary, relative_input_cost, usage_summary

log = logging.getLogger("smartcontext.proxy")

_UNIFIED_WINDOW = re.compile(r"^anthropic-ratelimit-unified-([a-z0-9_]+)-(utilization|reset|status)$")


def parse_unified_windows(headers: dict[str, str]) -> dict[str, dict[str, Any]]:
    """Group ``anthropic-ratelimit-unified-<window>-<field>`` headers by window."""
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


def capture_rate_limits(store: Store, headers: httpx.Headers) -> None:
    """Keep upstream rate-limit headers. Diagnostic: never load-bearing."""
    try:
        found = {
            k.lower(): v for k, v in headers.items() if k.lower().startswith("anthropic-ratelimit-")
        }
        if found:
            store.log_rate_limit("anthropic", found)
    except Exception:  # noqa: BLE001
        log.exception("failed to record rate-limit headers")


def sniff_usage(data: str, seen: dict[str, Any]) -> None:
    """Accumulate usage fields from SSE events."""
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
    if usage is None and isinstance(event.get("response"), dict):
        usage = event["response"].get("usage")
    if isinstance(usage, dict):
        for key, value in usage.items():
            if isinstance(value, int) and not isinstance(value, bool) and value:
                seen[key] = value
            elif isinstance(value, dict):
                for inner, inner_value in value.items():
                    if isinstance(inner_value, int) and not isinstance(inner_value, bool) and inner_value:
                        seen[f"{key}.{inner}"] = inner_value


def record_usage_from_json(record: dict[str, Any], content: bytes, usage_kind: str = "anthropic") -> None:
    try:
        parsed = json.loads(content)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return
    if isinstance(parsed, dict):
        if usage_kind == "responses":
            apply_responses_usage(record, parsed.get("usage") or {})
        elif usage_kind == "openai_chat":
            apply_openai_chat_usage(record, parsed.get("usage") or {})
        else:
            apply_usage(record, parsed.get("usage") or {})


def _usage_detail(usage: dict[str, Any], outer: str, inner: str) -> int:
    flat = usage.get(f"{outer}.{inner}")
    if isinstance(flat, int):
        return flat
    nested = usage.get(outer)
    if isinstance(nested, dict) and isinstance(nested.get(inner), int):
        return nested[inner]
    return 0


def apply_responses_usage(record: dict[str, Any], usage: dict[str, Any]) -> None:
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


def apply_usage(record: dict[str, Any], usage: dict[str, Any]) -> None:
    summary = usage_summary(usage)
    record["input_tokens"] = summary["input_tokens"]
    record["cache_read_tokens"] = summary["cache_read_input_tokens"]
    record["cache_write_tokens"] = summary["cache_creation_input_tokens"]
    record["output_tokens"] = summary["output_tokens"]
    record["relative_input_cost"] = round(relative_input_cost(summary), 2)


def apply_openai_chat_usage(record: dict[str, Any], usage: dict[str, Any]) -> None:
    summary = openai_chat_usage_summary(usage)
    record["input_tokens"] = summary["input_tokens"]
    record["cache_read_tokens"] = summary["cache_read_input_tokens"]
    record["cache_write_tokens"] = 0
    record["output_tokens"] = summary["output_tokens"]
    record["relative_input_cost"] = round(relative_input_cost(summary), 2)
