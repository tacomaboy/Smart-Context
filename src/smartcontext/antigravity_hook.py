"""Antigravity PostToolUse hook for Smart Context.

Reads an Antigravity ``PostToolUse`` JSON payload from stdin, asks the local
Smart Context daemon (``POST /_smartcontext/prune-text``) to filter oversized
tool output with the local model, and emits ``{"overwriteResult": "..."}`` on
stdout when trimmed.

Designed to be run directly with Python (stdlib-only imports for fast startup)
or via ``smart-context hook antigravity``. Always fails open: any error,
unreachable daemon, timeout, or non-matching tool prints ``{}`` and exits 0.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

# Recall tools must never be pruned (would loop when the agent fetches elided text).
_RECALL_TOOL_SUFFIXES = ("context_recall", "context_get", "context_recent")

# Control / write / coordination tools whose short responses are never worth sending.
_SKIP_TOOLS = frozenset(
    {
        "write_file",
        "edit_file",
        "update_steps",
        "ask_question",
        "send_message",
        "manage_subagents",
        "manage_task",
        "schedule",
        "define_subagent",
        "invoke_subagent",
        "swarm",
    }
)

_METADATA_BLOCK_RE = re.compile(
    r"<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>.*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>",
    re.DOTALL,
)
_USER_REQUEST_TAG_RE = re.compile(r"</?USER_REQUEST>")
_TRANSCRIPT_TAIL_BYTES = 65_536
_PART_LIMIT = 800
_TASK_LIMIT = 2500
_ALREADY_TRIMMED_MARKER = "[smart-context:"


def _clean_user_text(text: str) -> str:
    if not text:
        return ""
    cleaned = _METADATA_BLOCK_RE.sub("", text)
    cleaned = _USER_REQUEST_TAG_RE.sub("", cleaned)
    return cleaned.strip()


def _is_recall_tool(tool_name: str) -> bool:
    low = tool_name.strip().lower()
    return any(low.endswith(suffix) for suffix in _RECALL_TOOL_SUFFIXES)


def _describe_call(tool_name: str, args: Any) -> str:
    if isinstance(args, str):
        arg_text = args
    else:
        try:
            arg_text = json.dumps(args if args is not None else {}, ensure_ascii=False)
        except (TypeError, ValueError):
            arg_text = str(args)
    return f"{tool_name or 'tool'} {arg_text}"[:600]


def _read_transcript_context(transcript_path: str | None) -> list[str]:
    """Read recent planner thinking and user/system prompts from the tail of transcript JSONL."""
    if not transcript_path:
        return []
    path = Path(transcript_path)
    if not path.is_file():
        return []
    try:
        size = path.stat().st_size
        with path.open("rb") as fh:
            if size > _TRANSCRIPT_TAIL_BYTES:
                fh.seek(size - _TRANSCRIPT_TAIL_BYTES)
                # Drop partial first line after seeking into the middle of the file.
                fh.readline()
            raw = fh.read().decode("utf-8", errors="replace")
    except OSError:
        return []

    parts: list[str] = []
    for line in reversed(raw.splitlines()):
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict):
            continue
        step_type = str(entry.get("type") or "")
        if step_type == "PLANNER_RESPONSE":
            for field in ("content", "thinking"):
                val = entry.get(field)
                if isinstance(val, str) and val.strip():
                    parts.append(val.strip()[:_PART_LIMIT])
        elif step_type in ("USER_INPUT", "SYSTEM_MESSAGE"):
            val = entry.get("content")
            if isinstance(val, str):
                cleaned = _clean_user_text(val)
                if cleaned:
                    parts.append(cleaned[:_PART_LIMIT])
        if sum(len(p) for p in parts) >= _TASK_LIMIT:
            break
    return parts


def extract_task(payload: dict[str, Any]) -> str:
    """Build the relevance yardstick from lastUserInput and recent transcript context."""
    parts: list[str] = []
    last_user = payload.get("lastUserInput")
    if isinstance(last_user, str):
        cleaned = _clean_user_text(last_user)
        if cleaned:
            parts.append(cleaned[:_PART_LIMIT])

    for snippet in _read_transcript_context(payload.get("transcriptPath")):
        if snippet not in parts:
            parts.append(snippet)
        if sum(len(p) for p in parts) >= _TASK_LIMIT:
            break

    return "\n\n".join(parts)[:_TASK_LIMIT]


def _default_daemon_url() -> str:
    explicit = os.environ.get("SMARTCONTEXT_URL", "").strip().rstrip("/")
    if explicit:
        return explicit
    host = os.environ.get("SMARTCONTEXT_HOST", "127.0.0.1").strip() or "127.0.0.1"
    port = os.environ.get("SMARTCONTEXT_PORT", "4711").strip() or "4711"
    return f"http://{host}:{port}"


def _post_prune_text(url: str, body: dict[str, Any], timeout_s: float) -> dict[str, Any] | None:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/_smartcontext/prune-text",
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    # Bypass system HTTPS_PROXY / HTTP_PROXY for localhost daemon calls.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            if resp.status != 200:
                return None
            parsed = json.loads(resp.read().decode("utf-8"))
            return parsed if isinstance(parsed, dict) else None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None


def handle_payload(
    payload: dict[str, Any],
    *,
    daemon_url: str | None = None,
    timeout_s: float | None = None,
    quick_min_chars: int | None = None,
) -> dict[str, Any]:
    """Process one Antigravity PostToolUse payload and return the hook stdout object."""
    event = payload.get("hookEventName")
    if event and event != "PostToolUse":
        return {}

    result = payload.get("result")
    if not isinstance(result, str) or not result:
        return {}

    if _ALREADY_TRIMMED_MARKER in result:
        return {}

    if quick_min_chars is None:
        try:
            quick_min_chars = int(os.environ.get("SMARTCONTEXT_HOOK_MIN_CHARS", "200"))
        except ValueError:
            quick_min_chars = 200
    if len(result) < quick_min_chars:
        return {}

    tool_call = payload.get("toolCall")
    if not isinstance(tool_call, dict):
        tool_call = {}
    tool_name = str(tool_call.get("name") or "")
    if tool_name in _SKIP_TOOLS or _is_recall_tool(tool_name):
        return {}

    url = (daemon_url or _default_daemon_url()).rstrip("/")
    if timeout_s is None:
        try:
            timeout_s = float(os.environ.get("SMARTCONTEXT_HOOK_TIMEOUT_S", "85"))
        except ValueError:
            timeout_s = 85.0

    req_body = {
        "text": result,
        "task": extract_task(payload),
        "source": _describe_call(tool_name, tool_call.get("args")),
        "session_key": str(payload.get("conversationId") or "antigravity"),
        "tool_use_id": tool_call.get("id"),
        "model": str(payload.get("modelName") or "antigravity"),
        "client": "antigravity",
    }

    resp = _post_prune_text(url, req_body, timeout_s=timeout_s)
    if resp and resp.get("modified") is True and isinstance(resp.get("text"), str):
        return {"overwriteResult": resp["text"]}
    return {}


def build_antigravity_configs(
    *,
    python_exe: str | None = None,
    hook_script: Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Build ready-to-merge ``hooks.json`` and ``mcp_config.json`` snippets."""
    py = python_exe or sys.executable
    script = str((hook_script or Path(__file__).resolve()))
    hooks_cfg = {
        "smart-context": {
            "PostToolUse": [
                {
                    "matcher": "*",
                    "hooks": [
                        {
                            "type": "command",
                            "command": f'"{py}" "{script}"',
                            "timeout": 95,
                        }
                    ],
                }
            ]
        }
    }
    mcp_cfg = {
        "mcpServers": {
            "smart-context": {
                "command": py,
                "args": ["-m", "smartcontext.mcp_server"],
            }
        }
    }
    return hooks_cfg, mcp_cfg


def main() -> int:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw) if raw.strip() else {}
        if not isinstance(payload, dict):
            payload = {}
        out = handle_payload(payload)
    except Exception:  # noqa: BLE001 - hook must always fail open
        out = {}
    sys.stdout.write(json.dumps(out))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
