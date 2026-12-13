"""Request filtering -- the only place a request is ever modified.

Three invariants, in priority order. Correctness beats savings every time:

1. **Structure preserved.** A ``tool_result`` block is never deleted, only
   shrunk. Dropping one whose ``tool_use`` still exists is a hard API error, so
   the block, its ``tool_use_id``, and its ``is_error`` flag always survive.
2. **Nothing is lost.** Elided text is written to the local store first and
   replaced by a handle Claude can recall on demand.
3. **Never touch what the API will reject or invalidate structurally.**
   ``thinking``/``redacted_thinking`` blocks carry a cryptographic signature
   over their exact bytes -- rewriting one is a hard 400 from the API, so
   they are excluded by construction (not in ``_FILTERABLE_TYPES``).

How much is scanned depends on ``scan_scope``:

* ``tail`` (default) -- only the newest user turn is newly judged. Earlier
  turns are *replayed*: a block trimmed back when it was the newest turn is
  trimmed again, identically, from its memoised decision. Without the replay
  the client's own full copy of that block goes out on the next request, the
  bytes no longer match what the upstream cached, and the whole remainder is
  re-written at 1.25x -- the block ends up billed in full one turn later.
* ``full`` -- every message, as the original release did. This reduces context
  far more aggressively, at the cost of rewriting the cached prefix: downstream
  reads (0.1x) become writes (1.25x). Whether that trade pays depends on how
  much of the history is genuinely filterable, so it is a measured choice --
  watch ``relative_input_cost`` in ``smart-context stats``.

Blocks carrying ``cache_control`` in older turns are still skipped outright --
those mark cache breakpoints the client placed, and rewriting one changes
bytes the client is relying on to stay put. The newest user turn is the only
turn this pruner ever rewrites, so cache_control-bearing blocks there can be
filtered safely and keep the marker intact.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

from .config import Settings
from .local_model import LocalModel
from .store import Store
from .tokens import estimate_tokens

log = logging.getLogger("smartcontext.pruner")


@dataclass
class TextPruneResult:
    text: str
    modified: bool
    est_before: int
    est_after: int
    handles: list[str] = field(default_factory=list)
    used_local: bool = False
    note: str = ""


@dataclass
class PruneResult:
    payload: dict[str, Any]
    est_before: int
    est_after: int
    blocks_filtered: int = 0
    # Earlier blocks re-trimmed from a stored decision to keep the prefix stable.
    blocks_replayed: int = 0
    local_model_used: bool = False
    handles: list[str] = field(default_factory=list)
    details: list[dict[str, Any]] = field(default_factory=list)
    note: str = ""

    @property
    def modified(self) -> bool:
        return self.blocks_filtered > 0 or self.blocks_replayed > 0


def _content_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:32]


def _decision_key(session_key: str, text: str) -> str:
    """Memo key: the same bytes in the same conversation.

    Per conversation, not global: replay only has to be identical within one
    conversation (that is where the prefix cache lives), while the same file
    read in another session is usually read for a different reason and
    deserves its own judgement. A content-only key let one session's "keep
    everything" stick to a file for every later session.
    """
    return _content_hash(f"{session_key}\x00{text}")


def split_chunks(text: str, chunk_chars: int) -> list[str]:
    """Split on line boundaries, packing up to ``chunk_chars`` per chunk.

    Line-aligned so that kept chunks re-join into readable text rather than
    slicing through the middle of a token or an identifier.
    """
    lines = text.splitlines(keepends=True)
    chunks: list[str] = []
    buf: list[str] = []
    size = 0
    for line in lines:
        # A single oversized line becomes its own chunk rather than being split.
        if size + len(line) > chunk_chars and buf:
            chunks.append("".join(buf))
            buf, size = [], 0
        buf.append(line)
        size += len(line)
    if buf:
        chunks.append("".join(buf))
    return chunks or ([text] if text else [])


def estimate_payload_tokens(payload: dict[str, Any]) -> int:
    """Rough size of the whole request. Threshold use only."""
    from .tokens import block_text

    total = 0
    system = payload.get("system")
    if isinstance(system, str):
        total += estimate_tokens(system)
    elif isinstance(system, list):
        total += sum(estimate_tokens(block_text(b)) for b in system)

    for message in payload.get("messages") or []:
        content = message.get("content")
        if isinstance(content, str):
            total += estimate_tokens(content)
        elif isinstance(content, list):
            total += sum(estimate_tokens(block_text(b)) for b in content)
    return total


# Client-injected context, not the request: Claude Code wraps CLAUDE.md, todo
# state and file notices in <system-reminder>; Codex sends its environment and
# AGENTS.md as user messages. Left in, they filled the whole relevance window
# -- a question about proxy.py was judged against CLAUDE.md's notes on Ollama.
_INJECTED = re.compile(r"<system-reminder>.*?</system-reminder>", re.DOTALL)
# Whole blocks the client adds that are not the request. Claude Code 2.1.330
# sends its environment ("# Environment ...") and tool notices as plain text
# blocks ahead of the prompt; Codex sends <environment_context> and AGENTS.md.
_INJECTED_MESSAGE = re.compile(
    r"^\s*(<(environment_context|user_instructions|permissions|command-name|command-message|"
    r"command-args|local-command-stdout|local-command-stderr|ide_opened_file|ide_selection)\b"
    r"|# Environment\b|# AGENTS\.md instructions|The following deferred tools|"
    r"As you answer the user's questions|Contents of [A-Za-z]:[\\/])",
    re.IGNORECASE,
)
# No single block may fill the window: an injected block this module does not
# recognise then costs at most this much of it, instead of all of it.
_PART_LIMIT = 600


def _clean_request_text(text: str) -> str:
    text = _INJECTED.sub("", text).strip()
    return "" if _INJECTED_MESSAGE.match(text) else text


def _recent_task_text(payload: dict[str, Any], limit: int = 2500) -> str:
    """What the assistant is currently doing -- the relevance yardstick.

    Newest first: the assistant's latest words (usually what it is about to
    look for) and the user's latest request, with injected reminders removed.
    The system prompt is generic client boilerplate and is used only when the
    conversation itself has no text at all.
    """
    from .tokens import block_text

    parts: list[str] = []
    for message in reversed(payload.get("messages") or []):
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        texts: list[str] = []
        if isinstance(content, str):
            texts = [content]
        elif isinstance(content, list):
            texts = [block_text(b) for b in content if isinstance(b, dict) and b.get("type") == "text"]
        # Newest block first: clients put injected context ahead of the prompt.
        for text in reversed(texts):
            cleaned = _clean_request_text(text)
            if cleaned:
                parts.append(cleaned[:_PART_LIMIT])
        if sum(len(p) for p in parts) > limit:
            break
    if not parts:
        system = payload.get("system")
        if isinstance(system, str):
            parts.append(system[-800:])
        elif isinstance(system, list):
            parts.append(" ".join(block_text(b) for b in system)[-800:])
    return " ".join(parts)[:limit]


class Pruner:
    def __init__(self, settings: Settings, store: Store, local: LocalModel) -> None:
        self.settings = settings
        self.store = store
        self.local = local

    # ------------------------------------------------------- Anthropic Messages

    async def prune(
        self,
        payload: dict[str, Any],
        session_key: str,
        *,
        min_block_chars_override: int | None = None,
    ) -> PruneResult:
        est_before = estimate_payload_tokens(payload)
        result = PruneResult(payload=payload, est_before=est_before, est_after=est_before)

        messages = payload.get("messages")
        if not isinstance(messages, list) or not messages:
            result.note = "no messages"
            return result

        allow_text = self.settings.filter_text_blocks
        min_chars = self.settings.min_block_chars if min_block_chars_override is None else min_block_chars_override

        # (message_index, block_index) for every oversized, filterable block in
        # scope. `scan_scope` decides how wide that is: "tail" limits new
        # judgements to the newest user turn, "full" scans the whole conversation.
        targets: list[tuple[int, int]] = []
        # Earlier blocks that may carry a stored decision to replay (tail only).
        replays: list[tuple[int, int]] = []
        recall_ids = _recall_tool_use_ids(messages)
        latest_user_index: int | None = None
        for m_index in range(len(messages) - 1, -1, -1):
            message = messages[m_index]
            if not isinstance(message, dict) or message.get("role") != "user":
                continue
            if isinstance(message.get("content"), list):
                latest_user_index = m_index
                break

        if self.settings.scan_scope == "full":
            # Earlier turns keep the cache_control guard: those markers are
            # placed by the client, and rewriting one changes bytes it is
            # relying on to stay put. The newest user turn is exempt, exactly
            # as in tail mode -- it is rewritten either way.
            for m_index, message in enumerate(messages):
                if not isinstance(message, dict):
                    continue
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                allow_cc = m_index == latest_user_index
                for b_index, block in enumerate(content):
                    if _is_recalled(block, recall_ids):
                        continue
                    if _is_filterable(block, min_chars, allow_cache_control=allow_cc, allow_text=allow_text):
                        targets.append((m_index, b_index))
        else:
            if latest_user_index is None:
                result.note = "no user content list"
                return result
            content = messages[latest_user_index].get("content")
            for b_index, block in enumerate(content):
                if _is_recalled(block, recall_ids):
                    continue
                if _is_filterable(block, min_chars, allow_cache_control=True, allow_text=allow_text):
                    targets.append((latest_user_index, b_index))
            # cache_control is allowed here: a replay reproduces the exact
            # bytes this block was sent as when it was the newest turn, and the
            # marker itself is carried over untouched.
            for m_index, message in enumerate(messages[:latest_user_index]):
                if not isinstance(message, dict) or message.get("role") != "user":
                    continue
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                for b_index, block in enumerate(content):
                    if _is_recalled(block, recall_ids):
                        continue
                    if _is_filterable(block, min_chars, allow_cache_control=True, allow_text=allow_text):
                        replays.append((m_index, b_index))

        if not targets and not replays:
            result.note = "no oversized filterable blocks"
            return result

        task = _recent_task_text(payload) if targets else ""
        sources = _tool_use_sources(messages) if targets else {}
        replacements: dict[tuple[int, int], dict[str, Any]] = {}

        for m_index, b_index in targets:
            block = messages[m_index]["content"][b_index]
            source = sources.get(block.get("tool_use_id"), "") if isinstance(block, dict) else ""
            replaced = await self._filter_block(block, task, session_key, source)
            if replaced is None:
                continue
            replacements[(m_index, b_index)] = replaced.block
            result.blocks_filtered += 1
            result.local_model_used = result.local_model_used or replaced.used_local
            result.handles.extend(replaced.handles)
            result.details.append(
                {
                    "message_index": m_index,
                    "block_index": b_index,
                    "tool_use_id": replaced.tool_use_id,
                    "before_text": replaced.before_text,
                    "after_text": replaced.after_text,
                    "handles": replaced.handles,
                    "before_tokens_est": replaced.before_tokens_est,
                    "after_tokens_est": replaced.after_tokens_est,
                }
            )

        for m_index, b_index in replays:
            replaced = self._replay_block(messages[m_index]["content"][b_index], session_key)
            if replaced is None:
                continue
            replacements[(m_index, b_index)] = replaced.block
            result.blocks_replayed += 1

        if not replacements:
            result.note = (
                "local model unavailable or kept everything" if targets else "nothing to replay"
            )
            return result

        # Copy-on-write: only the messages that change are copied, so a big
        # history is not deep-copied on every request.
        new_payload = dict(payload)
        new_messages = list(messages)
        for (m_index, b_index), new_block in replacements.items():
            if new_messages[m_index] is messages[m_index]:
                new_messages[m_index] = dict(messages[m_index])
                new_messages[m_index]["content"] = list(messages[m_index]["content"])
            new_messages[m_index]["content"][b_index] = new_block
        new_payload["messages"] = new_messages

        result.payload = new_payload
        result.est_after = estimate_payload_tokens(new_payload)
        result.note = _summary_note(result)
        return result

    async def _filter_block(
        self, block: dict[str, Any], task: str, session_key: str, source: str = ""
    ) -> "_Replaced | None":
        from .tokens import block_text

        text = block_text(block)
        decided = await self._decide(text, task, session_key, block.get("tool_use_id"), source)
        if decided is None:
            return None
        chunks, keep, handles, used_local = decided
        return _render_block(block, text, chunks, keep, handles, used_local)

    def _replay_block(self, block: dict[str, Any], session_key: str) -> "_Replaced | None":
        from .tokens import block_text

        text = block_text(block)
        found = self._lookup(text, session_key)
        if found is None:
            return None
        chunks, keep, handles = found
        return _render_block(block, text, chunks, keep, handles, used_local=False)

    # --------------------------------------------------------- shared deciding

    async def _decide(
        self, text: str, task: str, session_key: str, tool_use_id: str | None, source: str = ""
    ) -> tuple[list[str], list[int], list[str], bool] | None:
        """Chunks plus which to keep, from the memo or a fresh local-model call.

        ``None`` means leave the text alone: too small to split, local model
        unavailable (fail open), or nothing worth dropping.
        """
        if not text:
            return None
        chunks = split_chunks(text, self.settings.chunk_chars)
        if len(chunks) < 2:
            return None

        digest = _decision_key(session_key, text)
        cached = self.store.get_decision(digest)
        used_local = False

        if cached is not None:
            keep, handles = cached
        else:
            decision = await self.local.select_chunks(task, chunks, source=source)
            if decision is None:
                return None  # fail open: leave the block untouched
            used_local = True
            keep = _apply_budget(decision.keep, chunks, self.settings.keep_budget_chars)
            # Counts and fingerprints only -- never the text -- so a surprising
            # decision can be reproduced offline without logging anyone's prompts.
            log.info(
                "local model kept %d/%d chunks of %s (task %s, output %s)",
                len(keep), len(chunks), source[:120] or "unknown tool",
                _content_hash(task)[:8], _content_hash(text)[:8],
            )
            dropped = [i for i in range(len(chunks)) if i not in keep]
            if not dropped:
                # Nothing to gain; still memoise so we do not re-ask next turn.
                self.store.put_decision(digest, list(range(len(chunks))), [])
                return None
            preview = _render_text(chunks, keep, ["sc_000000000000"] * len(dropped))
            if len(preview) >= len(text):
                # Keeping almost every chunk plus the elision footer would grow
                # the block rather than shrink it; keep all and memoise.
                self.store.put_decision(digest, list(range(len(chunks))), [])
                return None
            handles = [
                self.store.put_chunk(
                    chunks[i],
                    session_key=session_key,
                    tool_use_id=tool_use_id,
                    origin="tool_result",
                    token_est=estimate_tokens(chunks[i]),
                )
                for i in dropped
            ]
            # Store the full block too, so recall can return the whole thing.
            self.store.put_chunk(
                text,
                session_key=session_key,
                tool_use_id=tool_use_id,
                origin="tool_result_full",
                token_est=estimate_tokens(text),
            )
            self.store.put_decision(digest, keep, handles)

        if (not keep and not handles) or len(chunks) - len(keep) <= 0:
            return None
        return chunks, keep, handles, used_local

    def _lookup(self, text: str, session_key: str) -> tuple[list[str], list[int], list[str]] | None:
        """A stored decision for exactly this text, without ever asking the model."""
        if not text:
            return None
        chunks = split_chunks(text, self.settings.chunk_chars)
        if len(chunks) < 2:
            return None
        cached = self.store.get_decision(_decision_key(session_key, text))
        if cached is None:
            return None
        keep, handles = cached
        if (not keep and not handles) or len(chunks) - len(keep) <= 0:
            return None
        return chunks, keep, handles

    # ------------------------------------------------ OpenAI Responses (Codex)

    async def prune_responses(self, payload: dict[str, Any], session_key: str) -> PruneResult:
        """Same invariants as :meth:`prune`, for a Responses API ``input`` list.

        Tool output items (``function_call_output`` / ``custom_tool_call_output``)
        are shrunk, never removed, and keep their ``call_id``. Only the run of
        outputs at the very end -- what the client appended since the model
        last spoke -- is newly judged; earlier outputs are replayed from stored
        decisions so the cached prefix keeps matching.
        """
        est_before = estimate_responses_tokens(payload)
        result = PruneResult(payload=payload, est_before=est_before, est_after=est_before)

        items = payload.get("input")
        if not isinstance(items, list) or not items:
            result.note = "no input items"
            return result

        recall_ids = _responses_recall_call_ids(items)
        tail_start = len(items)
        while tail_start > 0 and _item_type(items[tail_start - 1]) in _RESPONSES_OUTPUT_TYPES:
            tail_start -= 1

        task: str | None = None
        sources: dict[str, str] = {}
        replacements: dict[int, dict[str, Any]] = {}
        had_tail_targets = False
        for index, item in enumerate(items):
            text = responses_output_text(item)
            if text is None or len(text) < self.settings.min_block_chars:
                continue
            if item.get("call_id") in recall_ids:
                continue
            if index >= tail_start:
                had_tail_targets = True
                if task is None:
                    task = _responses_task_text(payload)
                    sources = _responses_call_sources(items)
                source = sources.get(item.get("call_id"), "")
                decided = await self._decide(text, task, session_key, item.get("call_id"), source)
                if decided is None:
                    continue
                chunks, keep, handles, used_local = decided
                new_item, after_text = _render_output_item(item, chunks, keep, handles)
                replacements[index] = new_item
                result.blocks_filtered += 1
                result.local_model_used = result.local_model_used or used_local
                result.handles.extend(handles)
                result.details.append(
                    {
                        "message_index": index,
                        "block_index": 0,
                        "tool_use_id": item.get("call_id"),
                        "before_text": text,
                        "after_text": after_text,
                        "handles": handles,
                        "before_tokens_est": estimate_tokens(text),
                        "after_tokens_est": estimate_tokens(after_text),
                    }
                )
            else:
                found = self._lookup(text, session_key)
                if found is None:
                    continue
                chunks, keep, handles = found
                replacements[index], _ = _render_output_item(item, chunks, keep, handles)
                result.blocks_replayed += 1

        if not replacements:
            result.note = "kept everything" if had_tail_targets else "no oversized tool outputs"
            return result

        new_items = list(items)
        for index, new_item in replacements.items():
            new_items[index] = new_item
        new_payload = dict(payload)
        new_payload["input"] = new_items

        result.payload = new_payload
        result.est_after = estimate_responses_tokens(new_payload)
        result.note = _summary_note(result)
        return result

    # ---------------------------------------- OpenAI Chat Completions (DeepSeek)

    async def prune_chat_completions(
        self,
        payload: dict[str, Any],
        session_key: str,
        *,
        min_block_chars_override: int | None = None,
    ) -> PruneResult:
        """Trim oversized ``role: 'tool'`` messages for Chat Completions requests."""
        est_before = estimate_chat_completions_tokens(payload)
        result = PruneResult(payload=payload, est_before=est_before, est_after=est_before)

        messages = payload.get("messages")
        if not isinstance(messages, list) or not messages:
            result.note = "no messages"
            return result

        min_chars = self.settings.min_block_chars if min_block_chars_override is None else min_block_chars_override
        recall_ids = _chat_recall_call_ids(messages)

        if self.settings.scan_scope == "full":
            tail_start = 0
        else:
            tail_start = len(messages)
            while (
                tail_start > 0
                and isinstance(messages[tail_start - 1], dict)
                and messages[tail_start - 1].get("role") == "tool"
            ):
                tail_start -= 1

        task: str | None = None
        sources: dict[str, str] = {}
        replacements: dict[int, dict[str, Any]] = {}
        had_tail_targets = False

        for index, msg in enumerate(messages):
            if not isinstance(msg, dict) or msg.get("role") != "tool":
                continue
            text = msg.get("content")
            if not isinstance(text, str) or len(text) < min_chars:
                continue
            tool_call_id = msg.get("tool_call_id")
            if isinstance(tool_call_id, str) and tool_call_id in recall_ids:
                continue

            if index >= tail_start:
                had_tail_targets = True
                if task is None:
                    task = _chat_task_text(messages)
                    sources = _chat_call_sources(messages)
                source = sources.get(tool_call_id, "") if isinstance(tool_call_id, str) else ""
                decided = await self._decide(
                    text,
                    task,
                    session_key,
                    tool_call_id if isinstance(tool_call_id, str) else None,
                    source,
                )
                if decided is None:
                    continue
                chunks, keep, handles, used_local = decided
                after_text = _render_text(chunks, keep, handles)
                new_msg = dict(msg)
                new_msg["content"] = after_text
                replacements[index] = new_msg
                result.blocks_filtered += 1
                result.local_model_used = result.local_model_used or used_local
                result.handles.extend(handles)
                result.details.append(
                    {
                        "message_index": index,
                        "block_index": 0,
                        "tool_use_id": tool_call_id,
                        "before_text": text,
                        "after_text": after_text,
                        "handles": handles,
                        "before_tokens_est": estimate_tokens(text),
                        "after_tokens_est": estimate_tokens(after_text),
                    }
                )
            else:
                found = self._lookup(text, session_key)
                if found is None:
                    continue
                chunks, keep, handles = found
                new_msg = dict(msg)
                new_msg["content"] = _render_text(chunks, keep, handles)
                replacements[index] = new_msg
                result.blocks_replayed += 1

        if not replacements:
            result.note = "kept everything" if had_tail_targets else "no oversized tool messages"
            return result

        new_messages = list(messages)
        for index, new_msg in replacements.items():
            new_messages[index] = new_msg
        new_payload = dict(payload)
        new_payload["messages"] = new_messages

        result.payload = new_payload
        result.est_after = estimate_chat_completions_tokens(new_payload)
        result.note = _summary_note(result)
        return result

    # ------------------------------------------------- standalone text (hooks)

    async def prune_text(
        self,
        text: str,
        *,
        task: str,
        session_key: str,
        tool_use_id: str | None = None,
        source: str = "",
    ) -> TextPruneResult:
        """Trim one raw tool output string (e.g. from an Antigravity PostToolUse hook).

        Uses the same chunker, local-model relevance judge, SQLite recall store,
        and fail-open rules as the proxy routes. Because hooks rewrite the output
        before it enters the client's trajectory, later turns keep those exact
        bytes automatically without replay.
        """
        est_before = estimate_tokens(text)
        if not text or len(text) < self.settings.min_block_chars:
            return TextPruneResult(
                text=text,
                modified=False,
                est_before=est_before,
                est_after=est_before,
                note="below min_block_chars",
            )

        decided = await self._decide(text, task, session_key, tool_use_id, source)
        if decided is None:
            return TextPruneResult(
                text=text,
                modified=False,
                est_before=est_before,
                est_after=est_before,
                note="local model unavailable or kept everything",
            )

        chunks, keep, handles, used_local = decided
        after_text = _render_text(chunks, keep, handles)
        if len(after_text) >= len(text):
            return TextPruneResult(
                text=text,
                modified=False,
                est_before=est_before,
                est_after=est_before,
                used_local=used_local,
                note="trimmed output not shorter",
            )

        est_after = estimate_tokens(after_text)
        return TextPruneResult(
            text=after_text,
            modified=True,
            est_before=est_before,
            est_after=est_after,
            handles=handles,
            used_local=used_local,
            note="filtered 1 block(s)",
        )


def _summary_note(result: PruneResult) -> str:
    parts = []
    if result.blocks_filtered:
        parts.append(f"filtered {result.blocks_filtered} block(s)")
    if result.blocks_replayed:
        parts.append(f"replayed {result.blocks_replayed} earlier")
    return ", ".join(parts)


def _render_text(chunks: list[str], keep: list[int], handles: list[str]) -> str:
    kept_text = "".join(chunks[i] for i in sorted(keep))
    dropped_count = len(chunks) - len(keep)
    footer = (
        f"\n\n[smart-context: {dropped_count} of {len(chunks)} sections elided to save context. "
        f"Full text is stored locally. Retrieve it with the context_recall tool using "
        f"handle {handles[0] if handles else 'n/a'}"
        + (f" (+{len(handles) - 1} more)" if len(handles) > 1 else "")
        + ".]"
    )
    return kept_text + footer


def _render_block(
    block: dict[str, Any],
    text: str,
    chunks: list[str],
    keep: list[int],
    handles: list[str],
    used_local: bool,
) -> "_Replaced":
    after_text = _render_text(chunks, keep, handles)
    new_block = dict(block)
    if block.get("type") == "text":
        # Plain text blocks carry their payload directly under "text",
        # not nested in a "content" list like tool_result does.
        new_block["text"] = after_text
    else:
        new_block["content"] = [{"type": "text", "text": after_text}]
    if block.get("cache_control"):
        new_block["cache_control"] = block["cache_control"]
    return _Replaced(
        block=new_block,
        handles=handles,
        used_local=used_local,
        tool_use_id=block.get("tool_use_id"),
        before_text=text,
        after_text=after_text,
        before_tokens_est=estimate_tokens(text),
        after_tokens_est=estimate_tokens(after_text),
    )


# Responses API item types. Outputs are what the client sends back after a
# tool call; calls are the model's own requests, used to name each output.
_RESPONSES_OUTPUT_TYPES = {"function_call_output", "custom_tool_call_output"}
_RESPONSES_CALL_TYPES = {"function_call", "custom_tool_call"}
_RESPONSES_TEXT_PART_TYPES = {"input_text", "output_text"}


def _item_type(item: Any) -> str | None:
    return item.get("type") if isinstance(item, dict) else None


def responses_output_text(item: Any) -> str | None:
    """Text of a tool output item, or ``None`` if it must not be touched.

    Outputs arrive as a plain string (``function_call_output``) or a list of
    content parts (``custom_tool_call_output``). A list holding anything but
    text -- a screenshot, say -- is left alone entirely.
    """
    if _item_type(item) not in _RESPONSES_OUTPUT_TYPES:
        return None
    output = item.get("output")
    if isinstance(output, str):
        return output
    if isinstance(output, list) and output and all(
        isinstance(part, dict)
        and part.get("type") in _RESPONSES_TEXT_PART_TYPES
        and isinstance(part.get("text"), str)
        for part in output
    ):
        return "\n".join(part["text"] for part in output)
    return None


def _render_output_item(
    item: dict[str, Any], chunks: list[str], keep: list[int], handles: list[str]
) -> tuple[dict[str, Any], str]:
    after_text = _render_text(chunks, keep, handles)
    new_item = dict(item)
    if isinstance(item.get("output"), str):
        new_item["output"] = after_text
    else:
        new_item["output"] = [{"type": "input_text", "text": after_text}]
    return new_item, after_text


def _describe_call(name: Any, arguments: Any) -> str:
    """``Read {"file_path": ...}`` -- what a tool call asked for, for relevance."""
    if not isinstance(arguments, str):
        try:
            arguments = json.dumps(arguments, ensure_ascii=False)
        except (TypeError, ValueError):
            arguments = str(arguments)
    return f"{name or 'tool'} {arguments}"[:600]


def _tool_use_sources(messages: list[Any]) -> dict[str, str]:
    """``tool_use`` id -> description of the call whose result it is."""
    sources: dict[str, str] = {}
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if (
                isinstance(block, dict)
                and block.get("type") in {"tool_use", "server_tool_use", "mcp_tool_use"}
                and isinstance(block.get("id"), str)
            ):
                sources[block["id"]] = _describe_call(block.get("name"), block.get("input"))
    return sources


def _responses_call_sources(items: list[Any]) -> dict[str, str]:
    """``call_id`` -> description of the Responses tool call that produced it."""
    sources: dict[str, str] = {}
    for item in items:
        if _item_type(item) in _RESPONSES_CALL_TYPES and isinstance(item.get("call_id"), str):
            args = item.get("arguments") if item.get("type") == "function_call" else item.get("input")
            sources[item["call_id"]] = _describe_call(item.get("name"), args)
    return sources


def _responses_recall_call_ids(items: list[Any]) -> set[str]:
    """``call_id``s of calls to the recall tools, whose outputs are off-limits."""
    ids: set[str] = set()
    for item in items:
        if _item_type(item) not in _RESPONSES_CALL_TYPES:
            continue
        name = str(item.get("name") or "")
        if name.endswith(_RECALL_TOOL_SUFFIXES) and isinstance(item.get("call_id"), str):
            ids.add(item["call_id"])
    return ids


def _message_text(item: dict[str, Any]) -> str:
    content = item.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            part.get("text", "") for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
    return ""


def estimate_responses_tokens(payload: dict[str, Any]) -> int:
    """Rough size of a Responses request. Encrypted reasoning is not counted."""
    total = 0
    if isinstance(payload.get("instructions"), str):
        total += estimate_tokens(payload["instructions"])
    for item in payload.get("input") or []:
        kind = _item_type(item)
        if kind == "message":
            total += estimate_tokens(_message_text(item))
        elif kind in _RESPONSES_OUTPUT_TYPES:
            text = responses_output_text(item)
            if text is not None:
                total += estimate_tokens(text)
        elif kind in _RESPONSES_CALL_TYPES:
            for key in ("arguments", "input"):
                if isinstance(item.get(key), str):
                    total += estimate_tokens(item[key])
    return total


def estimate_chat_completions_tokens(payload: dict[str, Any]) -> int:
    """Rough token count for an OpenAI / DeepSeek Chat Completions request."""
    total = 0
    for msg in payload.get("messages") or []:
        if not isinstance(msg, dict):
            continue
        total += estimate_tokens(_message_text(msg))
        for tc in msg.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function")
            if isinstance(fn, dict) and isinstance(fn.get("arguments"), str):
                total += estimate_tokens(fn["arguments"])
    return total


def _chat_task_text(messages: list[Any], limit: int = 2500) -> str:
    """Most recent user message text in a Chat Completions ``messages`` list."""
    for msg in reversed(messages):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        text = _message_text(msg).strip()
        if text:
            return text[:limit]
    return ""


def _chat_call_sources(messages: list[Any]) -> dict[str, str]:
    """``tool_call_id`` -> description of the assistant tool call that produced it."""
    sources: dict[str, str] = {}
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            tc_id = tc.get("id")
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
            name = fn.get("name") or tc.get("name") or ""
            args = fn.get("arguments") or ""
            if isinstance(tc_id, str) and tc_id and name:
                sources[tc_id] = _describe_call(name, args)
    return sources


def _chat_recall_call_ids(messages: list[Any]) -> set[str]:
    """``tool_call_id``s for Smart Context recall tool calls."""
    ids: set[str] = set()
    for msg in messages:
        if not isinstance(msg, dict) or msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
            name = str(fn.get("name") or tc.get("name") or "")
            tc_id = tc.get("id")
            if name.endswith(_RECALL_TOOL_SUFFIXES) and isinstance(tc_id, str):
                ids.add(tc_id)
    return ids


def _responses_task_text(payload: dict[str, Any], limit: int = 2500) -> str:
    """The relevance yardstick for Codex: newest assistant and user text first,
    without the environment / AGENTS.md messages Codex injects as user turns."""
    parts: list[str] = []
    for item in reversed(payload.get("input") or []):
        if _item_type(item) == "message" and item.get("role") in ("user", "assistant"):
            cleaned = _clean_request_text(_message_text(item))
            if cleaned:
                parts.append(cleaned[:_PART_LIMIT])
        if sum(len(p) for p in parts) > limit:
            break
    if not parts and isinstance(payload.get("instructions"), str):
        parts.append(payload["instructions"][-800:])
    return " ".join(parts)[:limit]


@dataclass
class _Replaced:
    block: dict[str, Any]
    handles: list[str]
    used_local: bool
    tool_use_id: str | None
    before_text: str
    after_text: str
    before_tokens_est: int
    after_tokens_est: int


# thinking/redacted_thinking are deliberately excluded: they carry a
# cryptographic signature over their exact bytes, and rewriting one is a hard
# 400 from the API. image/document/tool_use blocks are excluded because they
# either aren't text or would break tool call replay if shrunk.
_FILTERABLE_TYPES = {"tool_result", "text"}

# Results from these tools are context this pruner elided and Claude explicitly
# asked back. Trimming them again is a loop: Claude requests the full text and
# receives another handle. MCP clients namespace tool names
# (``mcp__smart-context__context_get``), so match on the suffix.
_RECALL_TOOL_SUFFIXES = ("context_recall", "context_get", "context_recent")


def _recall_tool_use_ids(messages: list[Any]) -> set[str]:
    """``tool_use`` ids whose results are recalled context, and so off-limits."""
    ids: set[str] = set()
    for message in messages:
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            name = str(block.get("name") or "")
            if name.endswith(_RECALL_TOOL_SUFFIXES):
                tool_id = block.get("id")
                if isinstance(tool_id, str):
                    ids.add(tool_id)
    return ids


def _is_recalled(block: Any, recall_ids: set[str]) -> bool:
    """True for a tool_result carrying context Claude asked to have restored."""
    if not recall_ids or not isinstance(block, dict):
        return False
    return block.get("tool_use_id") in recall_ids


def _is_filterable(
    block: Any, min_chars: int, allow_cache_control: bool = False, allow_text: bool = False
) -> bool:
    from .tokens import block_text

    if not isinstance(block, dict):
        return False
    kind = block.get("type")
    if kind not in _FILTERABLE_TYPES or (kind == "text" and not allow_text):
        return False
    # Never disturb a cache breakpoint the client placed.
    if block.get("cache_control") and not allow_cache_control:
        return False
    return len(block_text(block)) >= min_chars


def _apply_budget(keep: list[int], chunks: list[str], budget_chars: int) -> list[int]:
    """Cap the kept size only when the model actually ranked its answer.

    The prompt asks for indices most-relevant-first, but models often answer in
    plain ascending order (gemma3:12b does). Budgeting that list keeps whatever
    comes first in the document -- imports and docstrings -- and drops the part
    the request was about. An ascending list carries no ranking, so the model's
    whole selection is kept instead.
    """
    ranked = any(later < earlier for earlier, later in zip(keep, keep[1:]))
    if not ranked:
        return sorted(set(keep))
    return _trim_to_budget(keep, chunks, budget_chars)


def _trim_to_budget(keep: list[int], chunks: list[str], budget_chars: int) -> list[int]:
    """Honour the local model's ranking, but cap total kept size.

    ``keep`` arrives most-relevant-first; we take from the front until the
    budget is spent, then re-sort into document order for readability.
    """
    out: list[int] = []
    size = 0
    for index in keep:
        chunk_len = len(chunks[index])
        if out and size + chunk_len > budget_chars:
            continue
        out.append(index)
        size += chunk_len
    return sorted(out)
