"""Tests for the request-mutation invariants.

These are the tests that matter. A context proxy that saves tokens but
occasionally corrupts a request is worse than no proxy at all.
"""

from __future__ import annotations

import copy

import pytest

from smartcontext.config import Settings
from smartcontext.local_model import LocalDecision, _parse_indices
from smartcontext.pruner import Pruner, split_chunks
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


def payload_with_tool_result(text: str = BIG, **block_extra) -> dict:
    block = {"type": "tool_result", "tool_use_id": "toolu_abc123", "content": text}
    block.update(block_extra)
    return {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "Find the bug."}]},
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "toolu_abc123", "name": "read", "input": {}}
            ]},
            {"role": "user", "content": [block]},
        ],
    }


async def test_oversized_tool_result_is_shrunk(settings, store):
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload_with_tool_result(), "sess1")

    assert result.modified
    assert result.est_after < result.est_before
    assert result.handles


async def test_tool_result_block_is_never_removed(settings, store):
    """Dropping a tool_result whose tool_use survives is a hard 400 upstream."""
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload_with_tool_result(), "sess1")

    blocks = result.payload["messages"][-1]["content"]
    assert len(blocks) == 1
    assert blocks[0]["type"] == "tool_result"
    assert blocks[0]["tool_use_id"] == "toolu_abc123"


async def test_is_error_flag_survives(settings, store):
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload_with_tool_result(is_error=True), "sess1")

    assert result.payload["messages"][-1]["content"][0]["is_error"] is True


async def test_earlier_non_filterable_content_is_untouched(settings, store):
    """Nothing about the earlier messages qualifies (too small / wrong type) --
    they should come through byte-identical, not because of message position."""
    original = payload_with_tool_result()
    earlier = [m for m in original["messages"][:-1]]

    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(original, "sess1")

    assert result.payload["messages"][:-1] == earlier
    assert result.payload["system"] == original["system"]


async def test_earlier_oversized_tool_result_is_not_filtered(settings, store):
    """Only the newest user turn is eligible; historical turns stay untouched
    to preserve cacheable prefixes."""
    payload = payload_with_tool_result()
    # Push the big block into history and end on a plain user question.
    payload["messages"].append({"role": "assistant", "content": [{"type": "text", "text": "ok"}]})
    payload["messages"].append({"role": "user", "content": [{"type": "text", "text": "and now?"}]})

    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert not result.modified
    assert result.payload == payload


async def test_full_scope_filters_earlier_turns(settings, store):
    """scan_scope='full' restores whole-history filtering: the very block that
    tail mode leaves alone is trimmed here."""
    settings.scan_scope = "full"
    payload = payload_with_tool_result()
    payload["messages"].append({"role": "assistant", "content": [{"type": "text", "text": "ok"}]})
    payload["messages"].append({"role": "user", "content": [{"type": "text", "text": "and now?"}]})
    big_index = len(payload["messages"]) - 3

    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert result.modified
    assert result.blocks_filtered == 1
    # The historical block was rewritten; the original payload is untouched.
    assert result.payload["messages"][big_index] != payload["messages"][big_index]
    assert result.est_after < result.est_before


async def test_full_scope_still_skips_earlier_cache_control(settings, store):
    """Widening the scope must not override the cache_control guard on history."""
    settings.scan_scope = "full"
    payload = {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_old", "content": BIG, "cache_control": {"type": "ephemeral"}},
                ],
            },
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
            {"role": "user", "content": [{"type": "text", "text": "and now?"}]},
        ],
    }
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert result.payload["messages"][0]["content"][0]["content"] == BIG


def payload_with_recalled_block(tool_name: str, text: str = BIG) -> dict:
    """A turn where Claude asked for elided context and got it back."""
    return {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "What was in that file?"}]},
            {"role": "assistant", "content": [
                {"type": "tool_use", "id": "toolu_recall", "name": tool_name,
                 "input": {"handle": "sc_abc123"}},
            ]},
            {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_recall", "content": text},
            ]},
        ],
    }


@pytest.mark.parametrize(
    "tool_name",
    ["context_get", "context_recall", "context_recent", "mcp__smart-context__context_get"],
)
async def test_recalled_context_is_never_re_trimmed(settings, store, tool_name):
    """Claude asking for elided text must receive it. Trimming the recall result
    is a loop: it hands back another handle instead of the content."""
    pruner = Pruner(settings, store, FakeLocal())
    payload = payload_with_recalled_block(tool_name)

    result = await pruner.prune(payload, "sess1")

    assert not result.modified
    assert result.payload["messages"][-1]["content"][0]["content"] == BIG


async def test_recall_guard_does_not_spare_ordinary_tool_results(settings, store):
    """The guard keys on the originating tool, not on size -- a normal oversized
    tool_result in the same shape must still be filtered."""
    pruner = Pruner(settings, store, FakeLocal())
    payload = payload_with_recalled_block("read_file")

    result = await pruner.prune(payload, "sess1")

    assert result.modified
    assert result.blocks_filtered == 1


async def test_fails_open_when_local_model_is_down(settings, store):
    """Ollama being unreachable must degrade to passthrough, never to an error."""
    pruner = Pruner(settings, store, FakeLocal(fail=True))
    payload = payload_with_tool_result()
    result = await pruner.prune(payload, "sess1")

    assert not result.modified
    assert result.payload == payload


async def test_cache_control_blocks_in_newest_turn_can_still_be_filtered(settings, store):
    """Newest-turn cache_control blocks can be trimmed and should keep the marker."""
    pruner = Pruner(settings, store, FakeLocal())
    payload = payload_with_tool_result(cache_control={"type": "ephemeral", "ttl": "1h"})
    result = await pruner.prune(payload, "sess1")

    assert result.modified
    block = result.payload["messages"][-1]["content"][0]
    assert block["cache_control"] == {"type": "ephemeral", "ttl": "1h"}


async def test_cache_control_blocks_in_earlier_turns_are_still_skipped(settings, store):
    """Older cache breakpoints remain off-limits."""
    payload = {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_old", "content": BIG, "cache_control": {"type": "ephemeral"}},
                ],
            },
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
            {"role": "user", "content": [{"type": "text", "text": "and now?"}]},
        ],
    }
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert not result.modified


async def test_small_blocks_are_left_alone(settings, store):
    local = FakeLocal()
    pruner = Pruner(settings, store, local)
    result = await pruner.prune(payload_with_tool_result("tiny output"), "sess1")

    assert not result.modified
    assert local.calls == 0


async def test_decision_is_memoised_so_the_prefix_stays_stable(settings, store):
    """The client re-sends the original bytes every turn. If we judged them
    differently each time, the prefix would change and the cache would miss."""
    local = FakeLocal()
    pruner = Pruner(settings, store, local)

    first = await pruner.prune(payload_with_tool_result(), "sess1")
    second = await pruner.prune(payload_with_tool_result(), "sess1")

    assert local.calls == 1, "second pass should reuse the stored decision"
    assert first.payload["messages"][-1] == second.payload["messages"][-1]


async def test_elided_text_is_recoverable(settings, store):
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload_with_tool_result(), "sess1")

    chunk = store.get_chunk(result.handles[0])
    assert chunk is not None
    assert chunk.content in BIG


async def test_elision_marker_names_a_handle(settings, store):
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload_with_tool_result(), "sess1")

    text = result.payload["messages"][-1]["content"][0]["content"][0]["text"]
    assert "smart-context" in text
    assert result.handles[0] in text


async def test_kept_text_is_verbatim_not_regenerated(settings, store):
    """The local model returns indices, never prose -- so nothing it says can
    end up in the request as if it were real file content."""
    pruner = Pruner(settings, store, FakeLocal(decision=[0, 1]))
    result = await pruner.prune(payload_with_tool_result(), "sess1")

    text = result.payload["messages"][-1]["content"][0]["content"][0]["text"]
    kept = text.split("\n\n[smart-context:")[0]
    assert kept in BIG


async def test_assistant_tail_does_not_block_filtering_elsewhere(settings, store):
    """If the latest message is assistant-only, we still scan backward to the
    newest user turn and filter there when needed."""
    payload = payload_with_tool_result()
    payload["messages"].append({"role": "assistant", "content": [{"type": "text", "text": "hi"}]})

    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")
    assert result.modified


async def test_text_blocks_are_left_alone_by_default(settings, store):
    """A user turn's text is the prompt itself (plus injected instructions);
    trimming it can cut the task being asked, so it is opt-in."""
    payload = {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [{"role": "user", "content": [{"type": "text", "text": BIG}]}],
    }
    local = FakeLocal()
    result = await Pruner(settings, store, local).prune(payload, "sess1")

    assert not result.modified
    assert local.calls == 0


async def test_oversized_text_block_is_shrunk(settings, store):
    settings.filter_text_blocks = True
    payload = {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": BIG}]},
        ],
    }
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert result.modified
    text = result.payload["messages"][-1]["content"][0]["text"]
    assert "smart-context" in text
    assert result.handles[0] in text


async def test_thinking_blocks_are_never_touched(settings, store):
    """A thinking block's signature covers its exact bytes; rewriting it is a
    hard 400 upstream, so it must never be considered filterable."""
    payload = {
        "model": "claude-opus-5",
        "system": "You are a helpful assistant.",
        "messages": [
            {"role": "assistant", "content": [
                {"type": "thinking", "thinking": BIG, "signature": "sig123"}
            ]},
            {"role": "user", "content": [{"type": "text", "text": "and now?"}]},
        ],
    }
    pruner = Pruner(settings, store, FakeLocal())
    result = await pruner.prune(payload, "sess1")

    assert not result.modified
    assert result.payload == payload


def test_split_chunks_preserves_all_content():
    chunks = split_chunks(BIG, 500)
    assert len(chunks) > 1
    assert "".join(chunks) == BIG


def test_split_chunks_handles_one_oversized_line():
    line = "x" * 5000
    assert "".join(split_chunks(line, 500)) == line


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("[0, 2]", [0, 2]),
        ("Sure! [1]", [1]),
        ("```json\n[0,1,2]\n```", [0, 1, 2]),
        ("{\"keep\": [0, 2]}", [0, 2]),
        ("```json\n{\"indices\": [1, 3]}\n```", [1, 3]),
        ("0, 2", [0, 2]),
        ("2", [2]),
        ("[0, 0, 1]", [0, 1]),          # de-duplicated
        ("[99]", []),                    # out of range dropped
        ("[true, 1]", [1]),              # booleans are not indices
        ("no array here", None),
        ("", None),
    ],
)
def test_parse_indices(raw, expected):
    assert _parse_indices(raw, upper=5) == expected


def _next_turn(original: dict) -> dict:
    """What the client re-sends next turn: the unpruned history plus a new exchange."""
    payload = copy.deepcopy(original)
    payload["messages"].append({"role": "assistant", "content": [{"type": "text", "text": "ok"}]})
    payload["messages"].append({"role": "user", "content": [{"type": "text", "text": "and now?"}]})
    return payload


async def test_trimmed_block_is_replayed_identically_next_turn(settings, store):
    """A block trimmed on turn 1 must come out byte-identical on turn 2, from the
    stored decision, without asking the local model again."""
    local = FakeLocal()
    pruner = Pruner(settings, store, local)

    original = payload_with_tool_result()
    result1 = await pruner.prune(original, "sess1")
    assert result1.modified

    result2 = await pruner.prune(_next_turn(original), "sess1")

    assert result2.modified
    assert result2.blocks_replayed == 1
    assert result2.blocks_filtered == 0
    assert result2.payload["messages"][2] == result1.payload["messages"][2]
    assert local.calls == 1, "the replay must never ask the model"


async def test_unjudged_earlier_block_is_not_newly_trimmed(settings, tmp_path):
    """With no stored decision, an old oversized block is replayed as nothing:
    tail mode never judges history for the first time."""
    fresh = Store(tmp_path / "fresh.db")
    try:
        local = FakeLocal()
        result = await Pruner(settings, fresh, local).prune(_next_turn(payload_with_tool_result()), "sess1")

        assert not result.modified
        assert local.calls == 0
    finally:
        fresh.close()


async def test_replay_keeps_cache_control_marker(settings, store):
    """The replayed block keeps the client's cache_control marker and its
    trimmed text still names a handle."""
    marker = {"type": "ephemeral"}
    local = FakeLocal()
    pruner = Pruner(settings, store, local)

    original = payload_with_tool_result(cache_control=marker)
    result1 = await pruner.prune(original, "sess1")
    assert result1.modified

    result2 = await pruner.prune(_next_turn(original), "sess1")

    assert result2.blocks_replayed == 1
    replayed = result2.payload["messages"][2]["content"][0]
    assert replayed["cache_control"] == marker
    assert "smart-context:" in replayed["content"][0]["text"]


async def test_unranked_keep_list_is_not_cut_to_the_budget(settings, store):
    """An ascending answer is not a ranking: budgeting it would keep only the
    top of the document. The model's whole selection survives instead."""
    local = FakeLocal(decision=[0, 2, 4, 6])
    result = await Pruner(settings, store, local).prune(payload_with_tool_result(), "sess1")

    chunks = split_chunks(BIG, settings.chunk_chars)
    text = result.payload["messages"][-1]["content"][0]["content"][0]["text"]
    for i in (0, 2, 4, 6):
        assert chunks[i] in text
    assert chunks[1] not in text


async def test_ranked_keep_list_is_cut_to_the_budget(settings, store):
    """A genuinely ranked answer is honoured most-relevant-first up to the budget."""
    local = FakeLocal(decision=[6, 0, 2, 4])
    result = await Pruner(settings, store, local).prune(payload_with_tool_result(), "sess1")

    chunks = split_chunks(BIG, settings.chunk_chars)
    text = result.payload["messages"][-1]["content"][0]["content"][0]["text"]
    assert chunks[6] in text  # the top-ranked chunk always survives
    assert sum(len(c) for c in chunks if c in text) <= settings.keep_budget_chars + len(chunks[6])


class RecordingLocal(FakeLocal):
    """Records the `source` each call was given."""

    def __init__(self) -> None:
        super().__init__()
        self.sources: list[str] = []

    async def select_chunks(self, task, chunks, keep_at_least=1, source=""):
        self.sources.append(source)
        return await super().select_chunks(task, chunks, keep_at_least)


async def test_tool_call_is_given_to_the_model_as_source(settings, store):
    """What the assistant asked the tool for is the strongest relevance signal."""
    local = RecordingLocal()
    await Pruner(settings, store, local).prune(payload_with_tool_result(), "sess1")

    assert local.sources == ["read {}"]


def test_task_text_skips_injected_reminders_and_prefers_the_newest_request():
    """CLAUDE.md arrives inside <system-reminder>; it must not crowd out the ask."""
    from smartcontext.pruner import _recent_task_text

    payload = {
        "system": "You are Claude Code. " * 50,
        "messages": [
            {"role": "user", "content": [
                {"type": "text", "text": "<system-reminder>" + "Ollama tiering notes. " * 300 + "</system-reminder>"},
                {"type": "text", "text": "Explain parse_unified_windows in proxy.py."},
            ]},
            {"role": "assistant", "content": [{"type": "text", "text": "Let me read proxy.py."}]},
        ],
    }
    task = _recent_task_text(payload)

    assert "Ollama tiering" not in task
    assert "You are Claude Code" not in task
    assert task.startswith("Let me read proxy.py.")
    assert "parse_unified_windows" in task


async def test_each_conversation_gets_its_own_judgement(settings, store):
    """Replay must be identical within a conversation, but another session
    reading the same bytes for another reason is judged afresh."""
    local = FakeLocal()
    pruner = Pruner(settings, store, local)

    await pruner.prune(payload_with_tool_result(), "sessA")
    await pruner.prune(payload_with_tool_result(), "sessA")
    assert local.calls == 1  # memoised within the conversation

    await pruner.prune(payload_with_tool_result(), "sessB")
    assert local.calls == 2


def test_task_text_skips_claude_codes_plain_text_environment_block():
    """Claude Code 2.1.330 sends its environment as an untagged text block
    ahead of the prompt; it must not stand in for the request."""
    from smartcontext.pruner import _recent_task_text

    payload = {"messages": [{"role": "user", "content": [
        {"type": "text", "text": "# Environment\nYou have been invoked in the following environment:\n" + "- detail\n" * 400},
        {"type": "text", "text": "The following deferred tools are now available via ToolSearch:\n" + "mcp__x\n" * 300},
        {"type": "text", "text": "How does parse_unified_windows convert the reset header?"},
    ]}]}

    assert _recent_task_text(payload) == "How does parse_unified_windows convert the reset header?"


def test_an_unrecognised_injected_block_cannot_fill_the_window():
    from smartcontext.pruner import _recent_task_text

    payload = {"messages": [{"role": "user", "content": [
        {"type": "text", "text": "Fix the flaky login test."},
        {"type": "text", "text": "Some new client notice. " * 500},
    ]}]}
    task = _recent_task_text(payload)

    assert "Fix the flaky login test." in task


async def test_skips_trim_when_elision_footer_would_grow_block(settings, store):
    """Keeping almost all chunks + adding the elision footer must not lengthen the text."""
    text = ("line of output with modest length\n" * 16) + ("last line\n" * 2)
    # Force two chunks so the local model runs, and keep chunk 0 (most of the text)
    # while dropping only the tiny trailing chunk 1 (< footer size).
    settings.min_block_chars = 100
    settings.chunk_chars = len(text) - 25
    local = FakeLocal(decision=[0])
    pruner = Pruner(settings, store, local)

    payload = payload_with_tool_result(text)
    first = await pruner.prune(payload, "sess-grow")
    assert not first.modified
    assert first.blocks_filtered == 0

    second = await pruner.prune(payload, "sess-grow")
    assert not second.modified
    assert local.calls == 1  # memoised as keep-all despite skipping the grow trim
