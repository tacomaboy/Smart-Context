"""Small coding benchmark for local Ollama models: correctness by unit test, plus speed.

Eight self-contained Python tasks of the kind routinely handed to the local
coding tier (parsing, data structures, a bug fix, game-style maths). Each
answer is run against hidden asserts in a subprocess, so a model passes or it
does not -- no judge. Speed comes from Ollama's own counters: generation
tokens/second and prompt tokens/second.

Usage:
  uv run --no-sync python tools/codebench.py --models qwen3-coder:latest,qwen3-coder-next:latest
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx

TASKS = [
    ("duration", "Write `parse_duration(s: str) -> int` returning seconds for strings like '1h30m15s', '45m', '2h', '90s' (any subset of h/m/s in that order). Raise ValueError for empty or malformed input such as '', 'h', '5x', '1m2h'.",
     "assert parse_duration('1h30m15s')==5415\nassert parse_duration('45m')==2700\nassert parse_duration('2h')==7200\nassert parse_duration('90s')==90\nfor bad in ['', 'h', '5x', '1m2h']:\n    try:\n        parse_duration(bad)\n        raise SystemExit('no error for '+repr(bad))\n    except ValueError:\n        pass"),
    ("intervals", "Write `merge_intervals(items: list[tuple[int,int]]) -> list[tuple[int,int]]` that merges overlapping or touching closed intervals and returns them sorted by start. The input may be unsorted and empty.",
     "assert merge_intervals([])==[]\nassert merge_intervals([(5,7),(1,3),(2,4)])==[(1,4),(5,7)]\nassert merge_intervals([(1,2),(2,3)])==[(1,3)]\nassert merge_intervals([(1,10),(2,3)])==[(1,10)]"),
    ("lru", "Write a class `LRUCache` with `__init__(self, capacity: int)`, `get(self, key) -> value or -1`, and `put(self, key, value)`. When full, `put` of a new key evicts the least recently used key; `get` and `put` both count as use.",
     "c=LRUCache(2)\nc.put(1,1);c.put(2,2)\nassert c.get(1)==1\nc.put(3,3)\nassert c.get(2)==-1\nc.put(4,4)\nassert c.get(1)==-1 and c.get(3)==3 and c.get(4)==4\nc.put(3,30)\nassert c.get(3)==30"),
    ("toposort", "Write `topo_sort(deps: dict[str, list[str]]) -> list[str]` where deps maps a node to the nodes it depends on (which must come before it). Include nodes that appear only as dependencies. Break ties alphabetically. Raise ValueError on a cycle.",
     "assert topo_sort({'b':['a'],'c':['b','a']})==['a','b','c']\nassert topo_sort({'x':[], 'y':[]})==['x','y']\ntry:\n    topo_sort({'a':['b'],'b':['a']})\n    raise SystemExit('no cycle error')\nexcept ValueError:\n    pass"),
    ("roman", "Write `to_roman(n: int) -> str` and `from_roman(s: str) -> int` for 1..3999 using standard subtractive notation. Raise ValueError outside the range.",
     "assert to_roman(1994)=='MCMXCIV' and to_roman(3999)=='MMMCMXCIX' and to_roman(4)=='IV'\nassert all(from_roman(to_roman(i))==i for i in range(1,4000))\ntry:\n    to_roman(0)\n    raise SystemExit('no range error')\nexcept ValueError:\n    pass"),
    ("bugfix", "This function should return the index of `target` in the sorted list `xs`, or -1, but it is buggy. Return a corrected version with the same name and signature:\n\ndef find(xs, target):\n    lo, hi = 0, len(xs)\n    while lo < hi:\n        mid = (lo + hi) // 2\n        if xs[mid] < target:\n            lo = mid\n        elif xs[mid] > target:\n            hi = mid - 1\n        else:\n            return mid\n    return -1",
     "xs=[1,3,5,7,9,11]\nassert all(find(xs,v)==i for i,v in enumerate(xs))\nassert find(xs,4)==-1 and find(xs,0)==-1 and find(xs,12)==-1 and find([],1)==-1"),
    ("angles", "For a 2D space game: write `wrap_angle(a: float) -> float` mapping any angle in radians to [-pi, pi), and `turn_towards(current: float, target: float, max_step: float) -> float` that rotates `current` toward `target` by at most `max_step` along the shorter way round, returning a wrapped angle.",
     "import math\nassert abs(wrap_angle(3*math.pi)-(-math.pi))<1e-9\nassert abs(wrap_angle(-3*math.pi/2)-math.pi/2)<1e-9\nassert -math.pi<=wrap_angle(1e6)<math.pi\nr=turn_towards(math.radians(170), math.radians(-170), math.radians(5))\nassert abs(wrap_angle(r-math.radians(175)))<1e-9\nassert abs(turn_towards(0.0,0.1,1.0)-0.1)<1e-9"),
    ("bucket", "Write a class `TokenBucket(rate: float, capacity: float, clock)` where `clock()` returns the current time in seconds. It starts full. `allow(cost=1.0) -> bool` refills at `rate` tokens/second up to `capacity`, then takes `cost` tokens and returns True if enough are available, otherwise returns False and takes nothing.",
     "t=[0.0]\nb=TokenBucket(2.0,4.0,lambda: t[0])\nassert all(b.allow() for _ in range(4)) and not b.allow()\nt[0]=0.5\nassert b.allow() and not b.allow()\nt[0]=10\nassert b.allow(4.0) and not b.allow(0.5)"),
]

PROMPT = "{spec}\n\nReturn only the Python code in a single ```python block. No explanation."


def extract_code(text: str) -> str:
    blocks = re.findall(r"```(?:python|py)?\s*\n(.*?)```", text, re.DOTALL)
    return max(blocks, key=len) if blocks else text


def run_tests(code: str, tests: str) -> tuple[bool, str]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "answer.py"
        path.write_text(code + "\n\n" + tests + "\n", encoding="utf-8")
        try:
            proc = subprocess.run([sys.executable, "-I", str(path)], capture_output=True, text=True, timeout=20)
        except subprocess.TimeoutExpired:
            return False, "timed out"
        return proc.returncode == 0, (proc.stderr or proc.stdout).strip().splitlines()[-1:] and (proc.stderr or proc.stdout).strip().splitlines()[-1] or ""


def bench(model: str, base: str, num_ctx: int) -> dict:
    client = httpx.Client(timeout=900)
    client.post(f"{base}/api/generate", json={"model": model, "prompt": "hi", "stream": False, "think": False,
                                              "options": {"num_predict": 1, "num_ctx": num_ctx}})  # load first
    rows = []
    for name, spec, tests in TASKS:
        started = time.time()
        r = client.post(f"{base}/api/generate", json={
            "model": model, "prompt": PROMPT.format(spec=spec), "stream": False, "think": False,
            "options": {"temperature": 0, "num_ctx": num_ctx, "num_predict": 2048}}).json()
        ok, why = run_tests(extract_code(r.get("response", "")), tests)
        gen = r.get("eval_count", 0) / max(r.get("eval_duration", 1) / 1e9, 1e-9)
        rows.append({"task": name, "pass": ok, "why": "" if ok else why[:120], "seconds": round(time.time() - started, 1),
                     "gen_tps": round(gen, 1)})
        print(f"  {name:<10} {'PASS' if ok else 'FAIL'}  {rows[-1]['seconds']:>6}s  {gen:6.1f} tok/s  {'' if ok else why[:80]}", flush=True)
    # Prompt-reading speed on a long input, which is what editing real files costs.
    filler = (Path(__file__).read_text(encoding="utf-8") + "\n") * 6
    r = client.post(f"{base}/api/generate", json={"model": model, "prompt": filler + "\nSummarize this file in one sentence.",
                                                  "stream": False, "think": False,
                                                  "options": {"temperature": 0, "num_ctx": num_ctx, "num_predict": 64}}).json()
    prompt_tps = r.get("prompt_eval_count", 0) / max(r.get("prompt_eval_duration", 1) / 1e9, 1e-9)
    ps = client.get(f"{base}/api/ps").json().get("models", [])
    loaded = next((m for m in ps if m.get("name") == model or m.get("model") == model), {})
    gpu_share = loaded.get("size_vram", 0) / loaded["size"] if loaded.get("size") else None
    return {"model": model, "passed": sum(r["pass"] for r in rows), "tasks": len(rows),
            "median_gen_tps": sorted(r["gen_tps"] for r in rows)[len(rows) // 2],
            "prompt_tps": round(prompt_tps, 1), "prompt_tokens": r.get("prompt_eval_count"),
            "gpu_share": round(gpu_share, 2) if gpu_share is not None else None, "rows": rows}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--models", required=True)
    parser.add_argument("--base", default="http://localhost:11434")
    parser.add_argument("--num-ctx", type=int, default=32768)
    parser.add_argument("--out", type=Path, default=Path.home() / ".smartcontext" / "results" / "codebench.json")
    args = parser.parse_args()
    results = []
    for model in [m.strip() for m in args.models.split(",") if m.strip()]:
        print(f"\n== {model}", flush=True)
        results.append(bench(model, args.base, args.num_ctx))
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(results, indent=1))
    print("\nmodel                          passed  gen tok/s  prompt tok/s  on GPU")
    for r in results:
        share = f"{r['gpu_share']:.0%}" if r["gpu_share"] is not None else "?"
        print(f"{r['model']:<30} {r['passed']}/{r['tasks']}   {r['median_gen_tps']:>8}  {r['prompt_tps']:>12}  {share:>6}")


if __name__ == "__main__":
    main()
