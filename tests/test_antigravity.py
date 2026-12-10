"""Tests for Antigravity hook integration and /_smartcontext/prune-text."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from smartcontext.antigravity_hook import (
    build_antigravity_configs,
    extract_task,
    handle_payload,
)
from smartcontext.config import Settings
from smartcontext.local_model import LocalDecision
from smartcontext.pruner import Pruner
from smartcontext.proxy import create_app
from smartcontext.store import Store

BIG_OUTPUT = "\n".join(f"line {i}: verbose build output and filler text here" for i in range(180))


class FakeLocal:
    def __init__(self, decision: list[int] | None = None, fail: bool = False) -> None:
        self.decision = decision
        self.fail = fail
        self.calls = 0
        self.last_task = ""
        self.last_source = ""

    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.calls += 1
        self.last_task = task
        self.last_source = source
        if self.fail:
            return None
        keep = self.decision if self.decision is not None else [0]
        return LocalDecision(keep=[i for i in keep if i < len(chunks)], model="fake")

    async def available(self):
        return not self.fail


@pytest.fixture
def prune_app(tmp_path):
    settings = Settings(
        mode="prune",
        data_dir=tmp_path,
        min_block_chars=1000,
        keep_budget_chars=1200,
        chunk_chars=500,
    )
    app = create_app(settings)
    fake = FakeLocal()
    app.state.local = fake
    app.state.pruner = Pruner(settings, app.state.store, fake)
    with TestClient(app) as client:
        yield client, app, fake


# ------------------------------------------------------ /_smartcontext/prune-text


def test_prune_text_endpoint_trims_and_stores_for_recall(prune_app):
    client, app, fake = prune_app
    resp = client.post(
        "/_smartcontext/prune-text",
        json={
            "text": BIG_OUTPUT,
            "task": "Find why the build failed",
            "source": 'run_command {"CommandLine": "pytest"}',
            "session_key": "conv-123",
            "tool_use_id": "call_1",
            "model": "gemini-4-neon-high",
            "client": "antigravity",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["modified"] is True
    assert body["est_tokens_after"] < body["est_tokens_before"]
    assert body["handles"]
    assert "[smart-context:" in body["text"]
    assert fake.calls == 1
    assert "build failed" in fake.last_task
    assert "run_command" in fake.last_source

    # Dropped content is retrievable from the local store via handle.
    chunk = app.state.store.get_chunk(body["handles"][0])
    assert chunk is not None
    assert "verbose build output" in chunk.content

    # Logged to requests + request_prunes for dashboard/stats visibility.
    stats = app.state.store.stats()
    assert stats["requests"] == 1
    assert stats["blocks_filtered"] == 1
    assert stats["tokens_saved"] > 0
    reqs = list(app.state.store.iter_requests(5))
    assert reqs[0]["model"] == "gemini-4-neon-high"
    assert "antigravity" in (reqs[0]["note"] or "")


def test_prune_text_endpoint_skips_below_min_block_chars(prune_app):
    client, app, fake = prune_app
    resp = client.post("/_smartcontext/prune-text", json={"text": "short output"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["modified"] is False
    assert body["text"] == "short output"
    assert fake.calls == 0
    assert app.state.store.stats().get("requests", 0) == 0


def test_prune_text_endpoint_respects_shadow_mode(tmp_path):
    settings = Settings(mode="shadow", data_dir=tmp_path, min_block_chars=100, chunk_chars=500)
    app = create_app(settings)
    fake = FakeLocal()
    app.state.local = fake
    app.state.pruner = Pruner(settings, app.state.store, fake)

    with TestClient(app) as client:
        resp = client.post("/_smartcontext/prune-text", json={"text": BIG_OUTPUT, "model": "gemini"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["modified"] is False
        assert body["text"] == BIG_OUTPUT
        assert fake.calls == 0
        assert app.state.store.stats()["requests"] == 1


def test_prune_text_endpoint_fails_open_when_local_model_unavailable(prune_app):
    client, _, fake = prune_app
    fake.fail = True
    resp = client.post("/_smartcontext/prune-text", json={"text": BIG_OUTPUT})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["modified"] is False
    assert body["text"] == BIG_OUTPUT


def test_unknown_smartcontext_endpoint_is_never_forwarded(prune_app):
    client, _, _ = prune_app
    resp = client.post("/_smartcontext/does-not-exist", json={"x": 1})
    assert resp.status_code == 404
    assert resp.json()["ok"] is False


# ----------------------------------------------------------- antigravity_hook


def test_extract_task_strips_antigravity_metadata_and_reads_transcript(tmp_path):
    transcript = tmp_path / "transcript_full.jsonl"
    transcript.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "step_index": 0,
                        "type": "USER_INPUT",
                        "content": "<USER_REQUEST>\nFix proxy timeout\n</USER_REQUEST>\n"
                        "<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
                    }
                ),
                json.dumps(
                    {
                        "step_index": 1,
                        "type": "PLANNER_RESPONSE",
                        "thinking": "Checking proxy.py timeout settings.",
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    payload = {
        "lastUserInput": "<USER_REQUEST>\nFix proxy timeout\n</USER_REQUEST>"
        "<USER_SETTINGS_CHANGE>model changed</USER_SETTINGS_CHANGE>",
        "transcriptPath": str(transcript),
    }
    task = extract_task(payload)
    assert "Fix proxy timeout" in task
    assert "Checking proxy.py timeout settings." in task
    assert "ADDITIONAL_METADATA" not in task
    assert "USER_SETTINGS_CHANGE" not in task


def test_hook_skips_recall_tools_and_control_tools():
    for name in (
        "context_recall",
        "context_get",
        "context_recent",
        "mcp_smart-context_context_get",
        "smart-context__context_recall",
        "write_file",
        "edit_file",
    ):
        payload = {
            "hookEventName": "PostToolUse",
            "toolCall": {"id": "c1", "name": name, "args": {}},
            "result": BIG_OUTPUT,
        }
        with patch("smartcontext.antigravity_hook._post_prune_text") as mocked:
            assert handle_payload(payload, quick_min_chars=10) == {}
            mocked.assert_not_called()


def test_hook_skips_already_trimmed_or_short_results():
    with patch("smartcontext.antigravity_hook._post_prune_text") as mocked:
        assert (
            handle_payload(
                {
                    "hookEventName": "PostToolUse",
                    "toolCall": {"name": "read_file"},
                    "result": "tiny",
                },
                quick_min_chars=200,
            )
            == {}
        )
        assert (
            handle_payload(
                {
                    "hookEventName": "PostToolUse",
                    "toolCall": {"name": "read_file"},
                    "result": BIG_OUTPUT + "\n[smart-context: 3 of 4 sections elided]",
                },
                quick_min_chars=10,
            )
            == {}
        )
        mocked.assert_not_called()


def test_hook_returns_overwrite_result_when_daemon_modifies():
    payload = {
        "hookEventName": "PostToolUse",
        "conversationId": "conv-abc",
        "modelName": "gemini-4-neon-high",
        "lastUserInput": "Check tests",
        "toolCall": {"id": "call_9", "name": "run_command", "args": {"CommandLine": "pytest"}},
        "result": BIG_OUTPUT,
    }
    with patch(
        "smartcontext.antigravity_hook._post_prune_text",
        return_value={"ok": True, "modified": True, "text": "TRIMMED"},
    ) as mocked:
        out = handle_payload(payload, daemon_url="http://127.0.0.1:4711", quick_min_chars=10)
    assert out == {"overwriteResult": "TRIMMED"}
    sent_body = mocked.call_args[0][1]
    assert sent_body["session_key"] == "conv-abc"
    assert sent_body["tool_use_id"] == "call_9"
    assert sent_body["model"] == "gemini-4-neon-high"
    assert sent_body["client"] == "antigravity"
    assert "pytest" in sent_body["source"]


def test_hook_fails_open_when_daemon_unreachable():
    payload = {
        "hookEventName": "PostToolUse",
        "toolCall": {"id": "call_9", "name": "run_command", "args": {"CommandLine": "pytest"}},
        "result": BIG_OUTPUT,
    }
    # Port 1 is closed; must return {} without raising.
    assert handle_payload(payload, daemon_url="http://127.0.0.1:1", timeout_s=0.5, quick_min_chars=10) == {}


def test_hook_script_runs_standalone_on_stdin():
    script = Path(__file__).resolve().parents[1] / "src" / "smartcontext" / "antigravity_hook.py"
    proc = subprocess.run(
        [sys.executable, str(script)],
        input=json.dumps({"hookEventName": "PostToolUse", "toolCall": {"name": "read_file"}, "result": "ok"}),
        text=True,
        capture_output=True,
        timeout=10,
        check=True,
    )
    assert json.loads(proc.stdout) == {}


def test_build_antigravity_configs_shape():
    hooks_cfg, mcp_cfg = build_antigravity_configs(
        python_exe=r"C:\venv\python.exe",
        hook_script=Path(r"C:\repo\antigravity_hook.py"),
    )
    entry = hooks_cfg["smart-context"]["PostToolUse"][0]["hooks"][0]
    assert entry["type"] == "command"
    assert "antigravity_hook.py" in entry["command"]
    assert mcp_cfg["mcpServers"]["smart-context"]["args"] == ["-m", "smartcontext.mcp_server"]
