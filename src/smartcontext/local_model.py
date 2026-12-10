"""Local model client (Ollama).

Design rule: the local model emits **decisions, not prose**. It returns the
indices of chunks worth keeping -- never rewritten text. That keeps its output
tiny (sub-second on a 5090), and makes hallucinated file contents structurally
impossible: every byte forwarded upstream is verbatim from the original request.

Every failure path returns ``None`` so the caller falls back to passthrough.
An unreachable local model must degrade to "no filtering", never to an error.
"""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass

import httpx

from .config import OLLAMA_PORTS

log = logging.getLogger("smartcontext.local")
FALLBACK_RECHECK_S = 30.0

# No literal example index list: gemma3:12b answered a 39-excerpt file read with
# the prompt's own "[0, 3, 4]" example, which keeps a file's imports and drops
# the code that was asked about. The answer shape is enforced by FORMAT instead.
PROMPT = """You decide which numbered excerpts of a tool's output an AI coding \
assistant still needs.

THE ASSISTANT'S CURRENT REQUEST:
{task}

THE EXCERPTS ARE THE OUTPUT OF:
{source}

Keep the excerpts that are relevant to the request: the ones that answer it, plus \
any the assistant would need to understand or change that part, such as the start \
of the function or block it sits in. Leave out excerpts about other things. \
Excerpts you leave out are not lost: the assistant can fetch them back if it turns \
out to need them. If the output is a tool catalog, keep only the tools the request \
could use.

EXCERPTS:
{chunks}

Answer with the indices of the excerpts to keep."""
# Benchmarked with tools/keepbench.py (2026-11-21, qwen3.8:27b, 15 real cases):
# this wording kept the answer 15/15 and cut 80% on average. The earlier
# "keep every excerpt the request could plausibly need" wording also kept 15/15
# but cut 47%, because it kept every chunk of every source-file read.

# Ollama structured output: the reply is grammar-constrained to this shape, so
# it always parses -- no fences, prose, or a list cut off half-way.
FORMAT = {
    "type": "object",
    "properties": {"keep": {"type": "array", "items": {"type": "integer"}}},
    "required": ["keep"],
}

# Rough characters-per-token for sizing the prompt against the context window.
_CHARS_PER_TOKEN = 3.5


@dataclass
class LocalDecision:
    keep: list[int]
    model: str


class LocalModel:
    def __init__(
        self,
        model: str = "gemma4:12b",
        base: str | None = None,
        timeout_s: float = 20.0,
        num_ctx: int = 32768,
    ) -> None:
        self.model = model
        self.timeout_s = timeout_s
        # Fixed on purpose: a request asking for a different num_ctx than the
        # loaded model has makes Ollama reload it, which would happen on every
        # differently-sized tool result if this tracked the prompt length.
        self.num_ctx = num_ctx
        self._bases = [base] if base else list(OLLAMA_PORTS)
        self._live_base: str | None = None
        self._fallback_checked_at: float = 0.0

    async def _resolve_base(self, client: httpx.AsyncClient) -> str | None:
        """Find a reachable endpoint, preferring the dashboard so calls get logged."""
        if self._live_base:
            if len(self._bases) > 1 and self._live_base != self._bases[0]:
                now = time.monotonic()
                if now - self._fallback_checked_at >= FALLBACK_RECHECK_S:
                    self._fallback_checked_at = now
                    try:
                        resp = await client.get(f"{self._bases[0]}/api/tags", timeout=1.0)
                        if resp.status_code == 200:
                            self._live_base = self._bases[0]
                            log.info("reconnected to preferred Ollama endpoint %s", self._bases[0])
                    except Exception:
                        pass
            return self._live_base
        for idx, base in enumerate(self._bases):
            try:
                resp = await client.get(f"{base}/api/tags", timeout=3.0)
                if resp.status_code == 200:
                    self._live_base = base
                    if idx > 0:
                        self._fallback_checked_at = time.monotonic()
                    return base
            except Exception:
                continue
        return None

    async def preflight(self) -> str | None:
        """Why the local model can't be used, or ``None`` if it can.

        ``_resolve_base`` only proves *something* answered ``/api/tags`` -- the
        dashboard proxy answers even when the Ollama behind it is gone. This
        also confirms the configured model is actually pulled, which is the
        difference between "filtering is off" and "filtering silently did
        nothing to every block".
        """
        async with httpx.AsyncClient() as client:
            base = await self._resolve_base(client)
            if base is None:
                endpoints = ", ".join(self._bases)
                return f"no Ollama endpoint answered on {endpoints} -- start it with: ollama serve"
            try:
                resp = await client.get(f"{base}/api/tags", timeout=5.0)
                names = [m.get("name", "") for m in resp.json().get("models", [])]
            except Exception as exc:  # noqa: BLE001 - any failure here is a hard stop
                return f"{base} did not return a usable model list: {exc}"

        if not names:
            return (
                f"{base} answered but reported no models -- if that is the dashboard "
                "proxy, the Ollama behind it is down"
            )
        # Ollama treats a bare name as the ``:latest`` tag, so `gemma3:12b` and
        # `nemotron-3.5-lightning` are both valid ways to name a pulled model.
        wanted = {self.model, self.model if ":" in self.model else f"{self.model}:latest"}
        if not wanted & set(names):
            available = ", ".join(sorted(n for n in names if n))
            return (
                f"model {self.model!r} is not pulled on {base} (available: {available}) "
                f"-- pull it with: ollama pull {self.model}"
            )
        return None

    async def available(self) -> bool:
        return await self.preflight() is None

    async def select_chunks(
        self, task: str, chunks: list[str], keep_at_least: int = 1, source: str = ""
    ) -> LocalDecision | None:
        """Return the indices worth keeping, or ``None`` if the local model is unusable.

        ``source`` names the tool call that produced the chunks (``Read
        src/app.py``, a shell command): what the assistant was looking for is
        the strongest relevance signal there is, and without it the model
        judges a file read against nothing but the conversation's opening text.
        """
        if not chunks:
            return LocalDecision(keep=[], model=self.model)

        numbered = "\n\n".join(f"[{i}] {c[:1200]}" for i, c in enumerate(chunks))
        prompt = PROMPT.format(
            task=task[:3000], source=(source or "(not known)")[:600], chunks=numbered
        )
        num_predict = max(128, 8 * len(chunks) + 32)
        # Past the context window Ollama silently drops the *start* of the
        # prompt -- the instructions. Better to leave the block untouched.
        if len(prompt) / _CHARS_PER_TOKEN + num_predict > self.num_ctx:
            log.info("tool output too large for the local model's context; passing it through")
            return None

        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as client:
                base = await self._resolve_base(client)
                if base is None:
                    log.info("local model unreachable; passing context through unfiltered")
                    return None
                resp = await client.post(
                    f"{base}/api/generate",
                    json={
                        "model": self.model,
                        "prompt": prompt,
                        "stream": False,
                        # Reasoning models (e.g. qwen3) default to thinking mode in
                        # Ollama and will burn the whole num_predict budget on hidden
                        # reasoning tokens, leaving "response" empty. This is a
                        # decision task, not a reasoning task -- we want the answer,
                        # not the thinking.
                        "think": False,
                        "format": FORMAT,
                        # The answer is one index per chunk it keeps, each a few
                        # tokens. A flat 128 cut a 50-chunk file read off
                        # mid-list, which fails to parse, so big tool results
                        # -- the ones worth trimming -- were never trimmed.
                        "options": {
                            "temperature": 0,
                            "num_predict": num_predict,
                            "num_ctx": self.num_ctx,
                        },
                    },
                )
                resp.raise_for_status()
                raw = resp.json().get("response", "")
        except Exception as exc:  # noqa: BLE001 - any failure means passthrough
            self._live_base = None
            log.warning("local model call failed (%s); passing context through", exc)
            return None

        keep = _parse_indices(raw, upper=len(chunks))
        if keep is None:
            log.warning("could not parse local model output; passing context through")
            return None

        # Never let the filter return nothing at all -- an empty keep set on a
        # parse quirk would silently blank a tool result.
        if not keep and keep_at_least:
            keep = list(range(min(keep_at_least, len(chunks))))
        return LocalDecision(keep=keep, model=self.model)


def _parse_indices(raw: str, upper: int) -> list[int] | None:
    """Pull a JSON array of indices out of whatever the model produced."""
    if not raw:
        return None

    candidates: list[object] = []
    stripped = raw.strip()
    with_context = [stripped]
    fence = re.search(r"```(?:json)?\s*(.*?)\s*```", raw, re.DOTALL | re.IGNORECASE)
    if fence:
        with_context.append(fence.group(1).strip())
    for text in with_context:
        try:
            candidates.append(json.loads(text))
        except json.JSONDecodeError:
            pass

    decoder = json.JSONDecoder()
    for i, ch in enumerate(raw):
        if ch not in "[{":
            continue
        try:
            parsed, _ = decoder.raw_decode(raw[i:])
        except json.JSONDecodeError:
            continue
        candidates.append(parsed)

    if re.fullmatch(r"\s*\d+(?:\s*,\s*\d+)*\s*", raw):
        candidates.append([int(part.strip()) for part in raw.split(",")])

    for candidate in candidates:
        parsed = _coerce_index_list(candidate)
        if parsed is not None:
            out: list[int] = []
            for item in parsed:
                if isinstance(item, bool):
                    continue
                if isinstance(item, int) and 0 <= item < upper and item not in out:
                    out.append(item)
            return out

    return None


def _coerce_index_list(parsed: object) -> list[object] | None:
    if isinstance(parsed, list):
        return parsed
    if isinstance(parsed, int) and not isinstance(parsed, bool):
        return [parsed]
    if isinstance(parsed, dict):
        for key in ("keep", "indices", "selected", "chunks"):
            value = parsed.get(key)
            if isinstance(value, list):
                return value
            if isinstance(value, int) and not isinstance(value, bool):
                return [value]
    return None
