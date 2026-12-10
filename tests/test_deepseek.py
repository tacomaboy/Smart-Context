"""Tests for DeepSeek proxy routing, Chat Completions pruning, and Ollama failback."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from smartcontext import local_model as local_model_mod
from smartcontext.config import Settings
from smartcontext.local_model import LocalDecision, LocalModel
from smartcontext.pruner import Pruner
from smartcontext.proxy import create_app

BIG_TOOL_OUTPUT = "\n".join(
    f"line {i}: verbose compiler diagnostic and filler text for testing deepseek pruning"
    for i in range(180)
)


class FakeLocal:
    def __init__(self, decision: list[int] | None = None) -> None:
        self.decision = decision
        self.calls = 0
        self._live_base = "http://localhost:4700"

    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.calls += 1
        keep = self.decision if self.decision is not None else [0]
        return LocalDecision(keep=[i for i in keep if i < len(chunks)], model="fake")

    async def available(self):
        return True


def test_local_model_reconnects_to_preferred_base_after_fallback(monkeypatch):
    primary_up = False

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.port == 4700:
            if not primary_up:
                raise httpx.ConnectError("connection refused", request=request)
            return httpx.Response(200, json={"models": []})
        return httpx.Response(200, json={"models": []})

    fake_clock = [100.0]
    monkeypatch.setattr(local_model_mod.time, "monotonic", lambda: fake_clock[0])

    async def run():
        lm = LocalModel(model="gemma4:12b")
        lm._bases = ["http://localhost:4700", "http://localhost:11434"]
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            first = await lm._resolve_base(client)
            assert first == "http://localhost:11434"

            # Still falls back immediately while primary is down and interval hasn't passed.
            assert await lm._resolve_base(client) == "http://localhost:11434"

            # Recover primary, advance clock past FALLBACK_RECHECK_S -> switches back to 4700.
            nonlocal primary_up
            primary_up = True
            fake_clock[0] += local_model_mod.FALLBACK_RECHECK_S + 1.0
            recovered = await lm._resolve_base(client)
            assert recovered == "http://localhost:4700"

    asyncio.run(run())


@pytest.fixture
def deepseek_harness(tmp_path):
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        raw = request.content.decode("utf-8", "replace")
        try:
            body = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            body = {}
        seen.append({"url": str(request.url), "method": request.method, "body": body})

        if request.url.path.endswith("/v1/messages"):
            return httpx.Response(
                200,
                json={
                    "id": "msg_ds_1",
                    "type": "message",
                    "role": "assistant",
                    "model": body.get("model", "deepseek-chat"),
                    "content": [{"type": "text", "text": "ok"}],
                    "usage": {
                        "input_tokens": 50,
                        "cache_read_input_tokens": 200,
                        "cache_creation_input_tokens": 0,
                        "output_tokens": 12,
                    },
                },
            )

        if request.url.path.endswith("/chat/completions"):
            if body.get("stream"):
                sse = (
                    'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hi"}}]}\n\n'
                    'data: {"id":"chatcmpl-1","choices":[],"usage":{"prompt_tokens":320,"completion_tokens":18,'
                    '"prompt_cache_hit_tokens":240,"prompt_cache_miss_tokens":80}}\n\n'
                    "data: [DONE]\n\n"
                )
                return httpx.Response(200, text=sse, headers={"content-type": "text/event-stream"})
            return httpx.Response(
                200,
                json={
                    "id": "chatcmpl-1",
                    "choices": [{"message": {"role": "assistant", "content": "done"}}],
                    "usage": {
                        "prompt_tokens": 500,
                        "completion_tokens": 30,
                        "prompt_cache_hit_tokens": 400,
                        "prompt_cache_miss_tokens": 100,
                    },
                },
            )

        return httpx.Response(200, json={"ok": True})

    settings = Settings(
        mode="prune",
        data_dir=tmp_path,
        min_block_chars=100,
        deepseek_mode="prune",
        deepseek_min_block_chars=4000,
        keep_budget_chars=1200,
        chunk_chars=500,
        deepseek_upstream="https://ds.test",
        deepseek_anthropic_upstream="https://ds-anthropic.test",
    )
    app = create_app(settings)
    fake = FakeLocal()
    app.state.local = fake
    app.state.pruner = Pruner(settings, app.state.store, fake)
    app.state.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    with TestClient(app) as client:
        yield client, seen, fake, app


def test_deepseek_anthropic_routes_and_shadow_override(deepseek_harness):
    client, seen, fake, app = deepseek_harness
    medium_output = "x" * 1500  # above min_block_chars (100), below deepseek_min_block_chars (4000)

    resp = client.post(
        "/deepseek/v1/messages",
        json={
            "model": "deepseek-chat",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu_1", "content": medium_output},
                    ],
                }
            ],
        },
    )
    assert resp.status_code == 200
    assert seen[-1]["url"] == "https://ds-anthropic.test/v1/messages"
    # Respects deepseek_min_block_chars (4000) even though global min_block_chars is 100.
    assert fake.calls == 0

    # /deepseek/anthropic/v1/messages with shadow mode
    cfg_resp = client.post(
        "/_smartcontext/config",
        json={"deepseek_mode": "shadow", "deepseek_min_block_chars": 500},
    )
    assert cfg_resp.status_code == 200
    assert cfg_resp.json()["config"]["deepseek_mode"] == "shadow"
    assert cfg_resp.json()["config"]["deepseek_min_block_chars"] == 500

    resp2 = client.post(
        "/deepseek/anthropic/v1/messages",
        json={
            "model": "deepseek-reasoner",
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "tool_result", "tool_use_id": "tu_2", "content": BIG_TOOL_OUTPUT},
                    ],
                }
            ],
        },
    )
    assert resp2.status_code == 200
    assert seen[-1]["url"] == "https://ds-anthropic.test/v1/messages"
    assert fake.calls == 0

    rows = list(app.state.store.iter_requests(10))
    assert any("deepseek" in (r.get("note") or "") and r.get("input_tokens") == 50 for r in rows)
    assert any(r.get("mode") == "shadow" and "shadow mode" in (r.get("note") or "") for r in rows)


def test_deepseek_chat_completions_prune_replay_and_usage(deepseek_harness):
    client, seen, fake, app = deepseek_harness

    # Turn 1: oversized role='tool' gets trimmed, preserves tool_call_id, records usage.
    turn1 = {
        "model": "deepseek-chat",
        "messages": [
            {"role": "user", "content": "Inspect build failure"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "read_log", "arguments": '{"path":"build.log"}'},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": "call_1", "content": BIG_TOOL_OUTPUT},
        ],
    }
    resp1 = client.post("/deepseek/v1/chat/completions", json=turn1)
    assert resp1.status_code == 200
    assert seen[-1]["url"] == "https://ds.test/v1/chat/completions"
    forwarded_msg = seen[-1]["body"]["messages"][2]
    assert forwarded_msg["tool_call_id"] == "call_1"
    assert "[smart-context:" in forwarded_msg["content"]
    assert fake.calls == 1

    # Turn 2: earlier tool output is replayed (0 extra local-model calls) while streaming SSE usage is captured.
    turn2 = {
        "model": "deepseek-chat",
        "stream": True,
        "messages": [
            *turn1["messages"],
            {"role": "assistant", "content": "Checking next file"},
            {"role": "user", "content": "Continue"},
        ],
    }
    resp2 = client.post("/deepseek/chat/completions", json=turn2)
    assert resp2.status_code == 200
    assert seen[-1]["url"] == "https://ds.test/chat/completions"
    assert "[smart-context:" in seen[-1]["body"]["messages"][2]["content"]
    assert fake.calls == 1  # replayed from decision cache!

    rows = list(app.state.store.iter_requests(5))
    # Newest first: rows[0] is turn2 streaming, rows[1] is turn1 non-streaming.
    assert rows[0]["input_tokens"] == 80
    assert rows[0]["cache_read_tokens"] == 240
    assert rows[0]["output_tokens"] == 18
    assert rows[1]["input_tokens"] == 100
    assert rows[1]["cache_read_tokens"] == 400
    assert rows[1]["output_tokens"] == 30
    assert rows[1]["blocks_filtered"] == 1


def test_config_validation_and_health_ollama_base(deepseek_harness):
    client, _, _, _ = deepseek_harness

    bad = client.post("/_smartcontext/config", json={"deepseek_mode": "invalid"})
    assert bad.status_code == 400

    bad_chars = client.post("/_smartcontext/config", json={"deepseek_min_block_chars": -1})
    assert bad_chars.status_code == 400

    health = client.get("/_smartcontext/health").json()
    assert health["ok"] is True
    assert health["ollama_base"] == "http://localhost:4700"
