"""Offline benchmark for the chunk-selection model. No API calls, no judge.

Each case is a real tool output split into the same chunks the pruner uses,
plus a request whose answer lives in one known chunk. A model either kept that
chunk or it did not, and how much it cut is simple arithmetic -- so models can
be compared on exactly the decision the proxy asks them to make.

Cases come from real material on this machine:

* source files rendered the way Claude Code's Read tool returns them (numbered
  lines), asking about a function defined well past the first chunk -- the
  shape that broke gemma3:12b, which kept the file's imports;
* real Codex tool outputs from ~/.codex/sessions, asking about a distinctive
  token that appears in exactly one chunk.

Tool outputs are read at run time and never written anywhere; the results file
holds only metrics.

Usage:
  uv run --no-sync python tools/keepbench.py --models gemma3:12b,qwen3-coder:latest
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import statistics
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from smartcontext import local_model as _local_model  # noqa: E402
from smartcontext.local_model import LocalModel  # noqa: E402

# The previous production prompt, kept for comparison with --prompt. It asked to
# keep anything "plausibly needed", and qwen3.8:27b answered by keeping every
# chunk of every source-file read (47% average cut vs 80% for the current one).
CONSERVATIVE_PROMPT = """You decide which numbered excerpts of a tool's output an AI coding assistant still needs.

THE ASSISTANT'S CURRENT REQUEST:
{task}

THE EXCERPTS ARE THE OUTPUT OF:
{source}

Excerpts you do not keep are hidden from the assistant. It can fetch them back, but only at extra cost, so keep every excerpt the request could plausibly need: anything it would read, cite, edit, run, or depend on, including the definitions around it. Drop only what is clearly unrelated to the request: boilerplate, repetition, and sections about other things. If the output is a tool catalog, keep only the tools the request could use.

EXCERPTS:
{chunks}

Answer with the indices of the excerpts to keep."""

PROMPTS = {"production": _local_model.PROMPT, "conservative": CONSERVATIVE_PROMPT}
from smartcontext.pruner import _apply_budget, responses_output_text, split_chunks  # noqa: E402

CHUNK_CHARS = 900
KEEP_BUDGET = 1500

DEFAULT_FILES = [
    ROOT / "src/smartcontext/pruner.py",
    ROOT / "src/smartcontext/proxy.py",
    ROOT / "src/smartcontext/store.py",
    ROOT / "src/smartcontext/cli.py",
    ROOT / "src/smartcontext/bakeoff.py",
    ROOT / "src/smartcontext/local_model.py",
    ROOT.parent / "ollama-dashboard/server/src/services/codexWatcher.js",
    ROOT.parent / "ollama-dashboard/server/src/services/claudeCodeWatcher.js",
    ROOT.parent / "ollama-dashboard/client/src/components/BurndownPanel.jsx",
    ROOT.parent / "ollama-dashboard/client/src/lib/burndown.js",
]

_DEF = re.compile(
    r"^\s*(?:async\s+)?def\s+([A-Za-z_]\w+)\s*\("                       # python
    r"|^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w+)\s*\("   # js function
    r"|^\s*(?:export\s+)?const\s+([A-Za-z_]\w+)\s*=\s*(?:async\s*)?\("  # js arrow
)
_TOKEN = re.compile(r"[A-Za-z_][A-Za-z0-9_.]{9,}")


@dataclass
class Case:
    name: str
    kind: str
    task: str
    source: str
    chunks: list[str]
    needle: int  # index of the chunk that holds the answer


@dataclass
class Run:
    model: str
    case: str
    kind: str
    chunks: int
    seconds: float
    answered: bool
    kept_answer: bool | None = None
    cut: float | None = None  # share of characters dropped
    kept: int | None = None
    echo: bool = False  # answered with the old prompt's [0, 3, 4] example


def read_style(text: str) -> str:
    """Claude Code's Read result: right-aligned line numbers and a tab."""
    return "\n".join(f"{n:>6}\t{line}" for n, line in enumerate(text.splitlines(), 1))


def file_cases(files: list[Path]) -> list[Case]:
    cases = []
    for path in files:
        if not path.exists():
            continue
        text = read_style(path.read_text(encoding="utf-8"))
        chunks = split_chunks(text, CHUNK_CHARS)
        if len(chunks) < 8:
            continue
        defs = []
        for index, chunk in enumerate(chunks):
            for line in chunk.splitlines():
                match = _DEF.match(line.split("\t", 1)[-1])
                if match:
                    defs.append((index, next(g for g in match.groups() if g)))
        # A definition around 60% of the way in: past the head of the file,
        # which is exactly what a model that keeps "the first bit" loses.
        late = [d for d in defs if 3 <= d[0] < len(chunks) - 1]
        if not late:
            continue
        target = len(chunks) * 0.6
        index, name = min(late, key=lambda d: abs(d[0] - target))
        cases.append(Case(
            name=f"{path.name}:{name}",
            kind="read",
            task=f"I need to change how `{name}` works in {path.name}. Explain what it does and where its logic is.",
            source=f'Read {json.dumps({"file_path": str(path)})}',
            chunks=chunks,
            needle=index,
        ))
    return cases


def codex_cases(limit: int) -> list[Case]:
    sessions = Path.home() / ".codex" / "sessions"
    files = sorted(sessions.rglob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
    seen: set[str] = set()
    cases: list[Case] = []
    for path in files:
        calls: dict[str, str] = {}
        with path.open(encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if len(line) > 2_000_000 or '"response_item"' not in line[:200]:
                    continue
                try:
                    item = json.loads(line)["payload"]
                except (json.JSONDecodeError, KeyError):
                    continue
                kind = item.get("type")
                if kind in ("function_call", "custom_tool_call"):
                    args = item.get("arguments") if kind == "function_call" else item.get("input")
                    calls[item.get("call_id")] = f"{item.get('name')} {args}"[:600]
                    continue
                text = responses_output_text(item)
                if not text or len(text) < 6000 or text[:500] in seen:
                    continue
                chunks = split_chunks(text, CHUNK_CHARS)
                if len(chunks) < 7:
                    continue
                needle = _pick_token(chunks)
                if needle is None:
                    continue
                seen.add(text[:500])
                index, token = needle
                cases.append(Case(
                    name=f"codex:{item.get('call_id', '?')[-8:]}",
                    kind="codex",
                    task=f"Where does `{token}` appear in this output, and what does that part say?",
                    source=calls.get(item.get("call_id"), "(unknown tool call)"),
                    chunks=chunks,
                    needle=index,
                ))
                if len(cases) >= limit:
                    return cases
    return cases


def _pick_token(chunks: list[str]) -> tuple[int, str] | None:
    """A distinctive token found in exactly one chunk, ~70% of the way in."""
    where: dict[str, set[int]] = {}
    for index, chunk in enumerate(chunks):
        for token in set(_TOKEN.findall(chunk)):
            where.setdefault(token, set()).add(index)
    unique = [(next(iter(s)), t) for t, s in where.items() if len(s) == 1 and next(iter(s)) >= 2]
    if not unique:
        return None
    target = len(chunks) * 0.7
    return min(sorted(unique), key=lambda u: abs(u[0] - target))


async def run_model(model: str, cases: list[Case], timeout: float, num_ctx: int) -> list[Run]:
    local = LocalModel(model=model, base="http://localhost:11434", timeout_s=timeout, num_ctx=num_ctx)
    # Load the model before timing anything, so load time is not charged to case 1.
    await local.select_chunks("warm up", ["a\n" * 10, "b\n" * 10], source="warm up")
    runs = []
    for case in cases:
        started = time.perf_counter()
        decision = await local.select_chunks(case.task, case.chunks, source=case.source)
        seconds = round(time.perf_counter() - started, 1)
        run = Run(model=model, case=case.name, kind=case.kind, chunks=len(case.chunks),
                  seconds=seconds, answered=decision is not None)
        if decision is not None:
            keep = _apply_budget(decision.keep, case.chunks, KEEP_BUDGET)
            total = sum(len(c) for c in case.chunks)
            run.kept = len(keep)
            run.kept_answer = case.needle in keep
            run.cut = round(1 - sum(len(case.chunks[i]) for i in keep) / total, 3)
            run.echo = list(decision.keep) == [0, 3, 4]
        runs.append(run)
        print(f"  {case.name:<40} {seconds:>6}s  "
              + ("no answer" if not run.answered else
                 f"kept {run.kept}/{run.chunks}  answer {'KEPT' if run.kept_answer else 'LOST'}  cut {run.cut:.0%}"),
              flush=True)
    return runs


def summarize(runs: list[Run]) -> list[dict]:
    rows = []
    for model in dict.fromkeys(r.model for r in runs):
        mine = [r for r in runs if r.model == model]
        answered = [r for r in mine if r.answered]
        safe = [r for r in answered if r.kept_answer]
        rows.append({
            "model": model,
            "cases": len(mine),
            "answered": len(answered),
            "kept_answer": len(safe),
            "lost_answer": len(answered) - len(safe),
            # Savings that did not cost the answer; a lost answer saves nothing
            # (the assistant recalls it) and a non-answer is a pass-through.
            "avg_safe_cut": round(sum(r.cut for r in safe) / len(mine), 3) if mine else 0,
            "median_s": statistics.median(r.seconds for r in mine) if mine else None,
            "max_s": max(r.seconds for r in mine) if mine else None,
            "echoes": sum(r.echo for r in mine),
        })
    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--models", required=True, help="comma-separated Ollama model names")
    parser.add_argument("--codex-cases", type=int, default=6)
    parser.add_argument("--timeout", type=float, default=240.0, help="per-case seconds")
    parser.add_argument("--num-ctx", type=int, default=32768)
    parser.add_argument("--prompt", choices=sorted(PROMPTS), default="production")
    parser.add_argument("--out", type=Path, default=Path.home() / ".smartcontext" / "results" / "keepbench.json")
    args = parser.parse_args()
    _local_model.PROMPT = PROMPTS[args.prompt]
    print(f"prompt: {args.prompt}", flush=True)

    cases = file_cases(DEFAULT_FILES) + codex_cases(args.codex_cases)
    print(f"{len(cases)} cases: " + ", ".join(f"{c.name} ({len(c.chunks)} chunks)" for c in cases), flush=True)

    runs: list[Run] = []
    for model in [m.strip() for m in args.models.split(",") if m.strip()]:
        print(f"\n== {model}", flush=True)
        for run in asyncio.run(run_model(model, cases, args.timeout, args.num_ctx)):
            run.model = f"{model} [{args.prompt}]"
            runs.append(run)
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps({"runs": [asdict(r) for r in runs], "summary": summarize(runs)}, indent=1))

    print("\nmodel                          answered  kept-answer  lost  avg safe cut  median s  max s  echoes")
    for row in summarize(runs):
        print(f"{row['model']:<30} {row['answered']:>4}/{row['cases']:<4} {row['kept_answer']:>8}  {row['lost_answer']:>6}"
              f"  {row['avg_safe_cut']:>10.0%}  {row['median_s']:>8}  {row['max_s']:>5}  {row['echoes']:>5}")
    print(f"\nresults: {args.out}")


if __name__ == "__main__":
    main()
