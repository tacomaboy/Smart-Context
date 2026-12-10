"""Tests for modular provider registry, zero-code brands, and security controls."""

from __future__ import annotations

import json

import httpx
import pytest
from fastapi.testclient import TestClient

from smartcontext.config import Settings
from smartcontext.local_model import LocalDecision
from smartcontext.providers.registry import (
    detect_provider,
    parse_extra_providers_json,
    resolve_upstream_url,
)
from smartcontext.pruner import Pruner
from smartcontext.proxy import create_app


class FakeLocal:
    def __init__(self, *, should_raise: bool = False) -> None:
        self.should_raise = should_raise
        self.calls = 0
        self._live_base = "http://localhost:4700"

    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.calls += 1
        if self.should_raise:
            raise RuntimeError("boom from ollama")
        return LocalDecision(keep=[0] if chunks else [], model="fake")

    async def available(self):
        return not self.should_raise


BIG_OUTPUT = "\n".join(f"line {i}: extra provider diagnostic output" for i in range(180))


def test_extra_providers_zero_code_openai_and_anthropic(tmp_path):
    extra_json = json.dumps(
        [
            {
                "id": "xai",
                "display_name": "xAI Grok",
                "wire_format": "openai_chat",
                "prefix": "/xai",
                "upstream": "https://api.x.ai",
                "model_prefixes": ["grok"],
                "mode": "prune",
                "min_block_chars": 100,
                "input_price_per_m": 3.0,
            },
            {
                "id": "customanth",
                "display_name": "Custom Anthropic",
                "wire_format": "anthropic",
                "prefix": "/customanth",
                "upstream": "https://anth.example",
                "model_prefixes": ["custom"],
                "mode": "shadow",
            },
        ]
    )
    settings = Settings(
        mode="prune",
        data_dir=tmp_path,
        min_block_chars=100,
        chunk_chars=500,
        keep_budget_chars=1200,
        extra_providers=parse_extra_providers_json(extra_json),
    )

    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append({"url": str(request.url), "body": json.loads(request.content)})
        if "api.x.ai" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "id": "chat_xai_1",
                    "usage": {"prompt_tokens": 120, "completion_tokens": 15},
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "msg_custom_1",
                "usage": {"input_tokens": 30, "output_tokens": 9},
            },
        )

    app = create_app(settings)
    fake = FakeLocal()
    app.state.local = fake
    app.state.pruner = Pruner(settings, app.state.store, fake)
    app.state.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    with TestClient(app) as client:
        plist = client.get("/_smartcontext/providers").json()["providers"]
        ids = [p["id"] for p in plist]
        assert {"xai", "customanth", "claude", "codex", "deepseek", "antigravity"} <= set(ids)
        assert detect_provider("grok-3", registry=app.state.providers) == "xai"

        # OpenAI chat route auto-registered for xAI
        r1 = client.post(
            "/xai/v1/chat/completions",
            json={
                "model": "grok-3",
                "messages": [
                    {"role": "user", "content": "check output"},
                    {"role": "assistant", "content": None, "tool_calls": [{"id": "c1", "function": {"name": "cat"}}]},
                    {"role": "tool", "tool_call_id": "c1", "content": BIG_OUTPUT},
                ],
            },
        )
        assert r1.status_code == 200
        assert seen[-1]["url"] == "https://api.x.ai/v1/chat/completions"
        assert "[smart-context:" in seen[-1]["body"]["messages"][2]["content"]
        assert fake.calls == 1

        # Anthropic messages route auto-registered for customanth (shadow mode)
        r2 = client.post(
            "/customanth/v1/messages",
            json={
                "model": "custom-1",
                "messages": [
                    {
                        "role": "user",
                        "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": BIG_OUTPUT}],
                    }
                ],
            },
        )
        assert r2.status_code == 200
        assert seen[-1]["url"] == "https://anth.example/v1/messages"
        assert fake.calls == 1  # shadow mode did not call local model


def test_ssrf_guards_and_extra_provider_validation(tmp_path):
    settings = Settings(data_dir=tmp_path, upstream="https://api.anthropic.com")

    for bad_path in (
        "/v1/messages/../../etc/passwd",
        "/v1/messages/%2e%2e/secret",
        "//evil.example/v1/messages",
        "/deepseek/@evil.example/v1/messages",
        "/deepseek\\evil",
    ):
        with pytest.raises(ValueError):
            resolve_upstream_url(settings, bad_path)

    with pytest.raises(ValueError, match="loop"):
        Settings(
            data_dir=tmp_path,
            port=4711,
            extra_providers=({"id": "bad", "prefix": "/bad", "upstream": "http://127.0.0.1:4711"},),
        ).validate()

    with pytest.raises(ValueError, match="http"):
        Settings(
            data_dir=tmp_path,
            extra_providers=({"id": "bad", "prefix": "/bad", "upstream": "file:///etc/passwd"},),
        ).validate()


def test_control_csrf_token_validation_and_limits(tmp_path):
    settings = Settings(data_dir=tmp_path, control_token="secret-tok-123", max_request_bytes=2048)
    app = create_app(settings)

    with TestClient(app) as client:
        # Missing / bad bearer token rejected
        assert client.get("/_smartcontext/config").status_code == 401
        assert client.get("/_smartcontext/config", headers={"Authorization": "Bearer wrong"}).status_code == 401

        auth = {"Authorization": "Bearer secret-tok-123"}
        assert client.get("/_smartcontext/config", headers=auth).status_code == 200

        # Non-localhost Origin rejected on mutating routes (CSRF protection)
        r_csrf = client.post(
            "/_smartcontext/reset",
            headers={**auth, "Origin": "https://evil.example"},
        )
        assert r_csrf.status_code == 403

        # Localhost Origin allowed
        r_ok = client.post(
            "/_smartcontext/config",
            headers={**auth, "Origin": "http://localhost:4700"},
            json={"mode": "shadow"},
        )
        assert r_ok.status_code == 200
        assert r_ok.json()["config"]["mode"] == "shadow"

        # Option-injection / path-traversal model names rejected
        for bad_model in ("-NoProfile", "foo/../bar", "model/"):
            bad = client.post(
                "/_smartcontext/config",
                headers=auth,
                json={"local_model": bad_model},
            )
            assert bad.status_code == 400

        # Request body size guard -> 413
        oversized = json.dumps({"model": "claude-sonnet-4", "messages": [{"role": "user", "content": "a" * 3000}]})
        assert client.post("/v1/messages", content=oversized).status_code == 413


def test_fail_open_on_pruner_error_and_truncated_stream(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/chat/completions"):
            # Truncated SSE stream without final usage or [DONE]
            return httpx.Response(
                200,
                text='data: {"id":"1","choices":[{"delta":{"content":"partial"}}]}\n\n',
                headers={"content-type": "text/event-stream"},
            )
        return httpx.Response(500, json={"error": {"message": "upstream internal error"}})

    settings = Settings(mode="prune", data_dir=tmp_path, min_block_chars=100, deepseek_min_block_chars=100)
    app = create_app(settings)
    fake = FakeLocal(should_raise=True)
    app.state.local = fake
    app.state.pruner = Pruner(settings, app.state.store, fake)
    app.state.client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    with TestClient(app) as client:
        # prune-text fails open if local model raises
        hook_resp = client.post(
            "/_smartcontext/prune-text",
            json={"text": BIG_OUTPUT, "task": "debug"},
        )
        assert hook_resp.status_code == 200
        assert hook_resp.json()["modified"] is False
        assert hook_resp.json()["text"] == BIG_OUTPUT

        # Truncated SSE relays and still logs a request row
        stream_resp = client.post(
            "/deepseek/v1/chat/completions",
            json={
                "model": "deepseek-chat",
                "stream": True,
                "messages": [{"role": "user", "content": "hi"}],
            },
        )
        assert stream_resp.status_code == 200
        assert "partial" in stream_resp.text
