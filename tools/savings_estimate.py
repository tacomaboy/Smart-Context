"""What would trimming have saved? Replays real session history to estimate it.

Codex rollouts (~/.codex/sessions) and Claude Code transcripts
(~/.claude/projects) record every tool output and the real token usage of
every API request. This walks each session in order and asks: if every tool
output big enough to trim had been cut by a fraction ``c``, what would the
requests that carried it have cost?

Caching decides the answer, so each trimmed output is credited on every
request that carried it:

* the first request after it arrives pays it as fresh input -- a 1.25x cache
  write for Claude, uncached input (1x) for Codex;
* every later request in the session re-reads it from cache at 0.1x.

Each request's credit is capped at what that request actually paid for fresh
input and cache reads, so context compaction, Claude Code's own clearing of
old tool results, and anything else that shrank the real context are
respected. A trimmed block also gains a ~60-token recall footer, which is
subtracted.

Costs are API-price weighted (input = 1, cache read = 0.1, Claude cache write
= 1.25, output = 5x for Claude / 8x for Codex; Claude models weighted Opus and
Fable 5, Sonnet 1, Haiku 0.25). On a flat-rate plan this is a share of usage
headroom, not dollars billed; the $ column prices it at API rates.

Usage:
  uv run --no-sync python tools/savings_estimate.py [--days 14] [--cuts 0.09,0.3,0.5]
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from smartcontext.pruner import responses_output_text, split_chunks  # noqa: E402
from smartcontext.tokens import block_text, estimate_tokens  # noqa: E402

CHUNK_CHARS = 900
FOOTER_TOKENS = 60
DEFAULT_CUTS = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]

# $ per million "unit" tokens: Claude units are Sonnet input ($3/M); Codex
# units are GPT-5-class input ($1.25/M). Only used for the API-equivalent $.
UNIT_PRICE = {"claude": 3.0 / 1e6, "codex": 1.25 / 1e6}


@dataclass
class Totals:
    sessions: int = 0
    requests: int = 0
    prompt_tokens: int = 0
    cost_units: float = 0.0
    outputs_seen: int = 0
    outputs_trimmable: int = 0
    # per cut rate: weighted units saved, and prompt tokens not sent
    saved_units: dict[float, float] = field(default_factory=dict)
    saved_tokens: dict[float, float] = field(default_factory=dict)


def trimmable_tokens(text: str) -> int:
    """Tokens of an output the proxy would consider (it must split into 2+ chunks)."""
    if not text or len(split_chunks(text, CHUNK_CHARS)) < 2:
        return 0
    return estimate_tokens(text)


class Session:
    """Tool outputs in context, and the credit they earn per request."""

    def __init__(self, totals: Totals, cuts: list[float], fresh_mult: float) -> None:
        self.totals = totals
        self.cuts = cuts
        self.fresh_mult = fresh_mult
        self.fresh: list[int] = []  # arrived since the last request
        self.live: list[int] = []   # already sent once, now cached

    def add_output(self, text: str) -> None:
        self.totals.outputs_seen += 1
        tokens = trimmable_tokens(text)
        if tokens:
            self.totals.outputs_trimmable += 1
            self.fresh.append(tokens)

    def request(self, fresh_paid: int, cached_paid: int, weight: float) -> None:
        for cut in self.cuts:
            fresh = min(sum(max(0.0, cut * t - FOOTER_TOKENS) for t in self.fresh), fresh_paid)
            reads = min(sum(max(0.0, cut * t - FOOTER_TOKENS) for t in self.live), cached_paid)
            t = self.totals
            t.saved_units[cut] = t.saved_units.get(cut, 0.0) + weight * (fresh * self.fresh_mult + reads * 0.1)
            t.saved_tokens[cut] = t.saved_tokens.get(cut, 0.0) + fresh + reads
        self.live.extend(self.fresh)
        self.fresh = []

    def reset(self) -> None:
        self.fresh, self.live = [], []


def claude_weight(model: str) -> float:
    m = (model or "").lower()
    if "opus" in m or "fable" in m:
        return 5.0
    if "haiku" in m:
        return 0.25
    return 1.0


def scan_claude(days: float, cuts: list[float]) -> Totals:
    totals = Totals()
    since = time.time() - days * 86400
    root = Path.home() / ".claude" / "projects"
    for path in root.rglob("*.jsonl"):
        if path.stat().st_mtime < since:
            continue
        session = Session(totals, cuts, fresh_mult=1.25)
        seen_ids: set[str] = set()
        counted = False
        with path.open(encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if entry.get("isCompactSummary"):
                    session.reset()
                message = entry.get("message") if isinstance(entry.get("message"), dict) else None
                if not message:
                    continue
                if entry.get("type") == "user" and isinstance(message.get("content"), list):
                    for block in message["content"]:
                        if isinstance(block, dict) and block.get("type") == "tool_result":
                            session.add_output(block_text(block))
                elif entry.get("type") == "assistant" and isinstance(message.get("usage"), dict):
                    mid = message.get("id") or entry.get("requestId")
                    if not mid or mid in seen_ids:
                        continue  # one API response is split over several lines
                    seen_ids.add(mid)
                    u = message["usage"]
                    inp = int(u.get("input_tokens") or 0)
                    write = int(u.get("cache_creation_input_tokens") or 0)
                    read = int(u.get("cache_read_input_tokens") or 0)
                    out = int(u.get("output_tokens") or 0)
                    w = claude_weight(message.get("model"))
                    totals.requests += 1
                    totals.prompt_tokens += inp + write + read
                    totals.cost_units += w * (inp + 1.25 * write + 0.1 * read + 5 * out)
                    session.request(fresh_paid=inp + write, cached_paid=read, weight=w)
                    counted = True
        totals.sessions += counted
    return totals


def scan_codex(days: float, cuts: list[float]) -> Totals:
    totals = Totals()
    since = time.time() - days * 86400
    root = Path.home() / ".codex" / "sessions"
    for path in root.rglob("*.jsonl"):
        if path.stat().st_mtime < since:
            continue
        session = Session(totals, cuts, fresh_mult=1.0)
        counted = False
        with path.open(encoding="utf-8", errors="replace") as handle:
            for line in handle:
                head = line[:120]
                if '"compacted"' in head:
                    session.reset()
                    continue
                if '"token_usage_record"' not in head and '"response_item"' not in head:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                payload = entry.get("payload") or {}
                if entry.get("type") == "response_item":
                    text = responses_output_text(payload)
                    if text is not None:
                        session.add_output(text)
                elif entry.get("type") == "token_usage_record":
                    u = payload.get("usage") or payload.get("turn_token_usage") or {}
                    inp = int(u.get("input_tokens") or 0)
                    cached = int(u.get("cached_input_tokens") or 0)
                    out = int(u.get("output_tokens") or 0)
                    totals.requests += 1
                    totals.prompt_tokens += inp
                    totals.cost_units += (inp - cached) + 0.1 * cached + 8 * out
                    session.request(fresh_paid=max(0, inp - cached), cached_paid=cached, weight=1.0)
                    counted = True
        totals.sessions += counted
    return totals


def report(name: str, t: Totals, cuts: list[float], days: float) -> dict:
    dollars = t.cost_units * UNIT_PRICE[name]
    rows = []
    for cut in cuts:
        units = t.saved_units.get(cut, 0.0)
        rows.append({
            "cut": cut,
            "pct_cost_saved": round(units / t.cost_units, 4) if t.cost_units else 0.0,
            "pct_prompt_tokens_saved": round(t.saved_tokens.get(cut, 0.0) / t.prompt_tokens, 4) if t.prompt_tokens else 0.0,
            "api_dollars_saved": round(units * UNIT_PRICE[name], 2),
        })
    print(f"\n{name}: {t.sessions} sessions, {t.requests:,} requests over {days:g} days, "
          f"{t.prompt_tokens / 1e6:,.1f}M prompt tokens, ~${dollars:,.0f} at API prices; "
          f"{t.outputs_trimmable:,} of {t.outputs_seen:,} tool outputs big enough to trim")
    print("   cut   % of cost saved   % of prompt tokens saved   API-equivalent $ saved")
    for r in rows:
        print(f"  {r['cut']:>4.0%}   {r['pct_cost_saved']:>14.1%}   {r['pct_prompt_tokens_saved']:>22.1%}   {r['api_dollars_saved']:>20,.2f}")
    return {"provider": name, "days": days, "sessions": t.sessions, "requests": t.requests,
            "prompt_tokens": t.prompt_tokens, "api_dollars": round(dollars, 2),
            "outputs_seen": t.outputs_seen, "outputs_trimmable": t.outputs_trimmable, "by_cut": rows}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--days", type=float, default=14)
    parser.add_argument("--cuts", default=",".join(str(c) for c in DEFAULT_CUTS))
    parser.add_argument("--out", type=Path, default=Path.home() / ".smartcontext" / "results" / "savings.json")
    args = parser.parse_args()
    cuts = sorted({float(c) for c in args.cuts.split(",") if c.strip()})

    results = [report("codex", scan_codex(args.days, cuts), cuts, args.days),
               report("claude", scan_claude(args.days, cuts), cuts, args.days)]
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({"generated": time.time(), "results": results}, indent=1))
    print(f"\nresults: {args.out}")


if __name__ == "__main__":
    main()
