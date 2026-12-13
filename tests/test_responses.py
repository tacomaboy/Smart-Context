from __future__ import annotations

import copy

import pytest

from smartcontext.config import Settings
from smartcontext.local_model import LocalDecision
from smartcontext.pruner import Pruner
from smartcontext.store import Store

BIG = "\n".join(f"line {i} some reasonably wordy filler content here" for i in range(400))

class FakeLocal:
    """Keeps only the first chunk, and counts calls so we can prove memoisation."""
    def __init__(self, decision: list[int] | None = None, fail: bool = False) -> None:
        self.decision = decision
        self.fail = fail
        self.calls = 0
    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.calls += 1
        if self.fail:
            return None
        keep = self.decision if self.decision is not None else [0]
        return LocalDecision(keep=[i for i in keep if i < len(chunks)], model="fake")
    async def available(self):
        return not self.fail

def responses_payload(extra_input: list | None = None) -> dict:
    return {"model": "gpt-test", "stream": True, "prompt_cache_key": "thread-1", "input": [
      {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Find the bug."}]},
      {"type": "function_call", "call_id": "call_1", "name": "shell", "arguments": "{}"},
      {"type": "function_call_output", "call_id": "call_1", "output": BIG},
    ] + (extra_input or [])}

@pytest.fixture
def settings(tmp_path):
    s = Settings(mode="prune", data_dir=tmp_path)
    s.min_block_chars = 1000
    s.keep_budget_chars = 1200
    s.chunk_chars = 500
    return s

@pytest.fixture
def store(settings):
    s = Store(settings.db_path)
    yield s
    s.close()

async def test_trailing_function_call_output_is_shrunk(settings, store):
    payload = responses_payload()
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    item = result.payload["input"][2]
    assert result.modified
    assert len(result.payload["input"]) == 3
    assert item["type"] == "function_call_output"
    assert item["call_id"] == "call_1"
    assert isinstance(item["output"], str)
    assert "smart-context:" in item["output"]
    assert result.est_after < result.est_before

async def test_trailing_custom_tool_output_list_is_shrunk(settings, store):
    payload = {"model": "gpt-test", "stream": True, "input": [
      {"type": "custom_tool_call", "call_id": "call_2", "name": "apply_patch", "input": "*** patch"},
      {"type": "custom_tool_call_output", "call_id": "call_2", "output": [{"type": "input_text", "text": BIG}]},
    ]}
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    assert result.modified
    out = result.payload["input"][1]["output"]
    assert isinstance(out, list)
    assert len(out) == 1
    assert out[0]["type"] == "input_text"
    assert "smart-context:" in out[0]["text"]

async def test_custom_output_with_image_is_never_touched(settings, store, tmp_path):
    payload = {"model": "gpt-test", "stream": True, "input": [
      {"type": "custom_tool_call", "call_id": "call_3", "name": "screenshot", "input": "{}"},
      {"type": "custom_tool_call_output", "call_id": "call_3", "output": [{"type": "input_text", "text": BIG}, {"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo="}]},
    ]}
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    assert not result.modified
    assert result.payload == payload
    assert local.calls == 0

async def test_item_count_never_changes(settings, store):
    payload = responses_payload()
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    assert len(result.payload["input"]) == len(payload["input"])
    
    payload2 = responses_payload(extra_input=[{"type":"message","role":"user","content":[{"type":"input_text","text":"and now?"}]}])
    result2 = await pruner.prune_responses(payload2, "sess1")
    assert len(result2.payload["input"]) == len(payload2["input"])

async def test_replayed_output_matches_its_first_trim(settings, store):
    payload1 = responses_payload()
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result1 = await pruner.prune_responses(payload1, "sess1")
    assert result1.modified
    
    payload2 = copy.deepcopy(payload1)
    payload2["input"].extend([
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "and now?"}]},
    ])
    
    result2 = await pruner.prune_responses(payload2, "sess1")
    assert result2.blocks_replayed == 1
    assert result2.blocks_filtered == 0
    assert result2.payload["input"][2] == result1.payload["input"][2]
    assert local.calls == 1

async def test_earlier_output_is_not_newly_judged(settings, store, tmp_path):
    payload2 = responses_payload()
    payload2["input"].extend([
        {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "and now?"}]},
    ])
    
    fresh = Store(tmp_path / "fresh.db")
    try:
        local = FakeLocal()
        result = await Pruner(settings, fresh, local).prune_responses(payload2, "sess1")
        assert not result.modified
        assert local.calls == 0
    finally:
        fresh.close()

async def test_recall_tool_output_is_not_trimmed(settings, store):
    payload = responses_payload()
    payload["input"][1]["name"] = "mcp__smart-context__context_recall"
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    assert not result.modified
    assert result.payload["input"][2]["output"] == BIG

async def test_fails_open_when_local_model_is_down(settings, store):
    payload = responses_payload()
    local = FakeLocal(fail=True)
    pruner = Pruner(settings, store, local)
    result = await pruner.prune_responses(payload, "sess1")
    assert not result.modified
    assert result.payload == payload


class RecordingLocal(FakeLocal):
    def __init__(self) -> None:
        super().__init__()
        self.sources: list[str] = []

    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.sources.append(source)
        return await super().select_chunks(task, chunks, keep_at_least)


async def test_codex_tool_call_is_given_to_the_model_as_source(settings, store):
    local = RecordingLocal()
    await Pruner(settings, store, local).prune_responses(responses_payload(), "sess1")

    assert local.sources == ["shell {}"]


def test_codex_task_text_skips_environment_and_agents_messages():
    from smartcontext.pruner import _responses_task_text

    payload = {"instructions": "base instructions " * 100, "input": [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions for C:/repo\n" + "rule " * 500}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context><cwd>C:/repo</cwd></environment_context>"}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix the failing build."}]},
    ]}
    task = _responses_task_text(payload)

    assert task == "Fix the failing build."


async def test_small_trailing_output_reports_no_oversized_tool_outputs(settings, store):
    payload = responses_payload()
    payload["input"][2]["output"] = "short output"
    local = FakeLocal()
    result = await Pruner(settings, store, local).prune_responses(payload, "sess-small")

    assert not result.modified
    assert local.calls == 0
    assert result.note == "no oversized tool outputs"
