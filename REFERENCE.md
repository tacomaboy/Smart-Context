# Smart Context: full reference

> New here? Start with [README.md](README.md), the short setup guide. This file has the details: how trimming works, every setting, benchmarks.

A localhost reverse proxy that speaks the Anthropic Messages API. A local model
(Ollama / default `gemma3:12b`) filters oversized tool results out of Claude
API requests before they're sent; everything removed is kept in a local SQLite
store that Claude can query back through MCP.

Point `ANTHROPIC_BASE_URL` at it and every Claude API client routes through it —
Claude Code, the SDKs, the `ant` CLI.

In practice: the Claude Code CLI (including headless subagents launched from a
desktop session with `tools/claude-sc.ps1`) and Codex through a provider entry.
Sessions in the Claude desktop app's Code tab pin their base URL to
`https://api.anthropic.com`, so they reach it through `smart-context intercept`,
a local HTTPS proxy (see "Claude desktop app sessions" under Setup).

## Who this is for

- People already using Anthropic API clients who want to trim tool-heavy
  requests.
- People with local compute to spare, including MacBooks with enough unified
  memory and machines with a solid GPU.
- People who want to keep pruned context recoverable instead of throwing it
  away.

It is not for GitHub Copilot. Copilot does not expose the Anthropic base-URL
hook this proxy depends on.

It is not for plain chat in the Claude desktop app or on claude.ai: those talk
to Claude's own backend, so there is nothing for this proxy to intercept.

## Open source and contributions

- This project is open source under the MIT License.
- Copyright is held by the smart-context contributors.
- Contributions are welcome. See CONTRIBUTING.md for workflow and expectations.

---

## The constraint that shapes everything

The obvious version of this idea — "have a local model prune the conversation
before each Claude call" — **costs more than doing nothing.**

Anthropic's prompt caching keys on an exact prefix match. Cached input bills at
**0.1×** the base rate; writing cache costs **1.25×** (5-minute TTL) or **2×**
(1-hour TTL). A long conversation is re-sent every turn, and almost all of it
reads back from cache. Rewriting an earlier message changes the prefix and
forces the whole remainder to be re-processed:

| Strategy on a 100k-token conversation | Relative input cost |
| --- | --- |
| Send it all, read from cache | **10,000 units** |
| Prune to 50k, but bust the cache | **62,500 units** |

Pruning half the context costs **six times more**. That comparison is pinned by
a test (`test_pruning_that_busts_the_cache_costs_more_than_not_pruning`).

So this tool never rewrites history. It works only at the **tail** of the
request, where content is new and appending is free.

## How it works

1. **Ingress filtering.** Only the newest turn is newly judged, and only
   `tool_result` blocks over a size threshold — file dumps, ripgrep output,
   build logs. These are new content that has never been cached, so filtering
   them invalidates nothing. Plain `text` blocks (the user's own prompt,
   pasted material, injected instructions such as CLAUDE.md) are left alone
   unless `SMARTCONTEXT_FILTER_TEXT_BLOCKS=true`.
2. **Decisions, not prose.** The local model returns *indices of chunks to
   keep*. Every byte forwarded upstream is verbatim from the original request,
   so it cannot hallucinate file contents. Its output is a handful of integers,
   which keeps it fast.
3. **Nothing is lost.** Elided text goes to SQLite and is replaced in-band by a
   handle. Claude retrieves it with the `context_recall` MCP tool. Pruning is a
   cache, not deletion.
4. **Decisions are memoised by content hash.** Your client keeps its own full
   copy of every tool result and re-sends it each turn. If the same bytes were
   judged differently from one turn to the next, the prefix would change and
   every request would miss the cache. Deciding once — and identically forever
   after — is what makes filtering cache-safe. So every earlier turn is
   *replayed*: a block trimmed when it was the newest turn is trimmed again
   from its stored decision on every later request. Before 2026-11-21 tail mode
   skipped this, so the client's untrimmed copy went out one turn later, missed
   the cache, and was written in full at 1.25x — a net loss on exactly the big
   blocks it had trimmed.

### Invariants

Enforced by the test suite, in priority order:

- **Tail only.** Only the newest turn is newly judged. Earlier messages are
  changed only by replaying a stored decision, which reproduces the exact
  bytes they were first sent as; the system prompt is never modified.
- **Structure preserved.** A `tool_result` is shrunk, never removed — dropping
  one whose `tool_use` still exists is a hard 400. `tool_use_id` and `is_error`
  always survive.
- **Cache breakpoints respected.** A `cache_control` block in an earlier turn
  is never newly judged; a replay reproduces its first-sent bytes and keeps the
  marker.
- **Fail open.** Ollama down, a malformed body, or a bug in the pruner all fall
  back to forwarding the original bytes. A context optimiser that can take your
  Claude access down with it is a bad trade at any savings.
- **Requests only.** Responses are never touched, so streaming relays
  byte-for-byte, with the upstream's own status code and headers (a 429 stays
  a 429, and rate-limit headers reach the client).

### Codex (OpenAI Responses API)

Codex signed in with a ChatGPT account can route through the proxy too. Add a
provider to `~/.codex/config.toml` (shared by the Codex desktop app and CLI)
and make it the default:

```toml
model_provider = "smartcontext"   # top level, before any [table]

[model_providers.smartcontext]
name = "OpenAI via Smart Context"
base_url = "http://127.0.0.1:4711/codex"
wire_api = "responses"
requires_openai_auth = true   # sends Codex's own ChatGPT sign-in
supports_websockets = false   # the proxy relays HTTP/SSE

[mcp_servers.smart-context]
command = "uv"
args = ["run", "--no-sync", "--directory", 'C:\path\to\Smart Context', "smart-context", "mcp"]
```

`/codex/*` requests forward to `https://chatgpt.com/backend-api/codex/*`
(`SMARTCONTEXT_CODEX_UPSTREAM`). The same invariants apply to the `input`
list: only the run of `function_call_output` / `custom_tool_call_output`
items at the end is newly judged, earlier ones are replayed, outputs are
shrunk but never removed and keep their `call_id`, and an output holding an
image is never touched. Delete the `model_provider` line to bypass the proxy.

### Rate limits

Every upstream response's `anthropic-ratelimit-*` headers are recorded (on
change, plus a 5-minute heartbeat). For Claude subscription traffic these
include the plan's utilization per window, which Anthropic otherwise only
shows inside its apps. `GET /_smartcontext/rate-limits?provider=anthropic`
returns them with the `unified-<window>-utilization/-reset` headers parsed
into `windows`.

## Setup

### Prerequisites

- Python 3.11+
- `uv` installed: https://docs.astral.sh/uv/
- Ollama installed and runnable
- Disk: at least 10 GB free (the default `gemma3:12b` pull is about 8.1 GB)
- Enough RAM/VRAM for your chosen model

### 1) Install and run Ollama (headless first)

You need Ollama running locally before the proxy can prune anything.

Windows:

```powershell
winget install Ollama.Ollama
ollama serve
```

macOS:

```bash
brew install --cask ollama
ollama serve
```

GUI launch also works, but `ollama serve` is the deterministic path for scripts
and coding agents.

Verification:

```bash
ollama --version
```

### 2) Pull the default model

The default model is `gemma3:12b`.

```bash
ollama pull gemma3:12b
```

Verification:

```bash
ollama list
```

Expected: `gemma3:12b` appears in the list.

### 3) Set up the Python app

```bash
uv venv
uv pip install -e ".[dev,mcp]"
```

Verification:

```bash
uv run smart-context doctor
```

Expected: `local LLM: reachable (gemma3:12b)`.

### 4) Authentication note (important)

The proxy does not require credentials of its own. It forwards whatever auth
headers your client already sends (`x-api-key`, `authorization`, and friends).

Only set `ANTHROPIC_API_KEY` if you were already using API-key auth in your
client/session.

### 5) Start the proxy (prune mode by default)

`smart-context serve` starts in `prune` mode by default.

```bash
uv run smart-context serve
```

Verification:

```bash
curl http://127.0.0.1:4711/_smartcontext/health
```

Expected JSON includes `"ok": true` and `"mode": "prune"`.

If you want measurement-only behavior, start in shadow mode explicitly:

```bash
uv run smart-context serve --mode shadow
```

Tripwire (recommended): after a day of normal usage, run:

```bash
uv run smart-context stats
```

If pruning looks active but cache hit ratio falls materially, you can pay more,
not less. Switch to shadow mode and investigate before continuing.

Tools-catalog trimming (`SMARTCONTEXT_TRIM_TOOLS`, with `SMARTCONTEXT_MAX_TOOLS`)
is **off** by default since 2026-11-29. It cut the `tools` list to a per-turn
subset, which caused two problems:

- Claude desktop sessions carry hundreds of tools and refer to deferred ones by
  `tool_reference`. A cut list made Anthropic reject those requests with
  `Tool reference '...' not found in available tools` (400). The retry with the
  full list only covers non-streaming requests, and Claude Code always streams.
- The tools list is the first thing in the cached prompt. A different subset each
  turn forfeits the cache for everything after it.

Leave it off unless a client sends a large, static tools list with no deferred
tools and does not stream.

### 6) Point your Claude client at the proxy

```powershell
$env:ANTHROPIC_BASE_URL = "http://127.0.0.1:4711"
```

For Claude Code, prefer the `env` block in `~/.claude/settings.json` because
the app sets `ANTHROPIC_BASE_URL` at launch:

```json
{
  "model": "sonnet",
  "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711" }
}
```

After changing env vars or `settings.json`, restart already-running Claude
sessions/processes so they pick up the new values.

`ANTHROPIC_BASE_URL` does not move Claude desktop app Code sessions onto the
proxy: the app starts them with `ANTHROPIC_BASE_URL=https://api.anthropic.com`,
overriding the environment, `settings.json` and managed settings alike (all
tested 2026-11-29), and their in-process subagents inherit it.

### Claude desktop app sessions

Desktop sessions do honour a standard HTTPS proxy, so `smart-context intercept`
(127.0.0.1:4712) catches them there:

- For `CONNECT api.anthropic.com:443` it answers with a certificate from a CA
  made on this machine (`%USERPROFILE%\.smartcontext\intercept\ca.pem`; its key
  never leaves that folder, and a name constraint limits it to
  `api.anthropic.com`). The decrypted bytes are piped unparsed to the proxy on
  4711, so streaming and keep-alive behave exactly as before. If 4711 is not
  listening, they go straight to the real API instead.
- Every other host is tunnelled without decryption.

Wire it up in `~/.claude/settings.json` (desktop sessions read these even though
they ignore the base URL; CLI sessions keep going to 4711 directly via
`NO_PROXY`):

```json
"env": {
  "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711",
  "HTTPS_PROXY": "http://127.0.0.1:4712",
  "NO_PROXY": "localhost,127.0.0.1,::1",
  "NODE_EXTRA_CA_CERTS": "C:/Users/<you>/.smartcontext/intercept/ca.pem"
}
```

Only Claude Code is told to trust the CA. Nothing is added to the Windows
certificate store. `smart-context intercept --init` creates the certificates
and prints the CA path. `tools/watchdog.ps1` starts the intercept proxy
(`start-intercept-hidden.vbs`) and restarts it whenever port 4712 is not listening.
While it is down, new desktop requests fail until the watchdog brings it back
(30 seconds at most). To undo, remove the three keys. The proxy upstream never
uses an `HTTPS_PROXY` (`trust_env=False`), so the two can't loop.

To run delegated work from a desktop session through the proxy, run it as a
separate CLI process with `tools/claude-sc.ps1`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\claude-sc.ps1 -Tier sonnet -PromptFile brief.md -WorkDir C:\repo
```

It points `claude -p` at the proxy, strips the desktop session's inherited
`CLAUDE_CODE_*` variables, loads the recall MCP server for that run only, and
adds the tier's instructions from `~/.claude/agents/*.md`. It runs headless in
`auto` permission mode. Exit codes `3` (proxy down) and `4` (CLI missing or
not signed in) tell the caller to fall back to an in-process subagent.

Launching the desktop app's bundled `claude.exe` directly works too, but the
child inherits the desktop session's `CLAUDE_CODE_*` variables: its transcript
claims `entrypoint: claude-desktop`, it receives the desktop's progress nudges,
and it has no recall tool unless one is registered (step 7). Every CLI process
whose results the proxy trims needs `context_recall`, or a trimmed result can
only be recovered by re-reading it.

### 7) Add MCP recall

```bash
claude mcp add --scope user smart-context -- uv run --no-sync --directory /path/to/Smart\ Context smart-context mcp
```

Use your real checkout path for `/path/to/Smart Context`. `--scope user` makes
it available to every Claude Code CLI process, however it was launched.
`tools/claude-sc.ps1` also passes it per run.

### 8) Optional autostart recipes

macOS (launchd), `~/Library/LaunchAgents/com.smartcontext.proxy.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.smartcontext.proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-lc</string>
    <string>ollama serve &amp; cd /path/to/Smart Context &amp;&amp; uv run smart-context serve</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

Linux (systemd user), `~/.config/systemd/user/smart-context.service`:

```ini
[Unit]
Description=smart-context proxy
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/path/to/Smart Context
ExecStart=/usr/bin/env uv run smart-context serve
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

Windows, Startup folder (what this checkout uses): `start-hidden.vbs` runs
`start-server.bat` with no console window, logging to
`%USERPROFILE%\.smartcontext\server.log`. It uses `uv run --no-sync`, so a
login with no network yet still brings the proxy up. Put a shortcut to it in
the Startup folder:

```powershell
$s = New-Object -ComObject WScript.Shell; $l = $s.CreateShortcut("$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\SmartContext.lnk"); $l.TargetPath = "wscript.exe"; $l.Arguments = '"C:\path\to\Smart Context\start-hidden.vbs"'; $l.Save()
```

Windows Task Scheduler (PowerShell, user context):

```powershell
schtasks /Create /TN "smart-context" /SC ONLOGON /RL LIMITED /TR "powershell -NoProfile -ExecutionPolicy Bypass -Command \"Set-Location 'C:\\path\\to\\Smart Context'; ollama serve; uv run smart-context serve\""
```

### 9) Rollback / uninstall

- Stop the proxy process.
- Remove or unset `ANTHROPIC_BASE_URL` in your shell/profile.
- Remove the `env` override in `~/.claude/settings.json` if you added it.
- Restart Claude sessions so they stop routing through the proxy.
- Optional: remove local data at `SMARTCONTEXT_DATA_DIR` (default
  `~/.smartcontext`) if you no longer need recall history.

## Use

If you already have Ollama and `uv` installed, you can jump straight to step 2.

## Hardware notes

This is fastest when the local model is small enough to stay comfortably in
memory. A MacBook with Apple Silicon can work well for smaller models; so can a
desktop with a real GPU and plenty of VRAM. Bigger models often save more
context, but they can also be slower and less reliable.

The default model is `gemma3:12b` because it gave the best balance in testing.
If you want to override it, set `SMARTCONTEXT_LOCAL_MODEL`.

## Benchmarks

### Selection benchmark (`tools/keepbench.py`)

Free, offline, and run on real material: source files formatted the way
Claude Code's Read tool returns them, plus real Codex tool outputs from
`~/.codex/sessions`, each with a request whose answer lives in one known
chunk. A model either keeps that chunk or loses it, and its cut is arithmetic
— no judge, no API calls.

```bash
uv run --no-sync python tools/keepbench.py --models qwen3.8:27b,qwen2.5:14b [--prompt conservative]
```

2026-11-21, 15 cases, 16GB RTX 5080:

| Model | Prompt | Answer kept | Avg cut | Median s |
| --- | --- | --- | --- | --- |
| `qwen3.8:27b` | current | **15/15** | **80%** | 8.0 |
| `qwen3.8:27b` | conservative | 15/15 | 47% | 8.9 |
| `qwen2.5:14b` | conservative | 14/15 | 41% | 2.3 |
| `qwen3.6:latest` | conservative | 12/15 | 36% | 5.3 |
| `nemotron-3.5-lightning` | conservative | 12/15 | 12% | 4.1 |
| `qwen3-coder:latest` | conservative | 10/15 | 10% | 113 |
| `gemma3:12b` | conservative | 14/15 | 9% | 2.8 |

Current production choice: **`qwen3.8:27b`** with the GPU to itself (15/15
kept, 80% cut). On this 16GB card it cannot share the GPU with another large
model (trims slowed to 150s+ beside the coding model), so the local coding
model runs CPU-only on its own llama-server. `qwen2.5:14b` (57% cut, 2.2s, fully
on the GPU) is the fallback if the GPU must be shared; in live use it dropped
the answer-bearing chunk at least once.
`tools/codebench.py` is the companion benchmark for coding models.

The "conservative" prompt asked to keep anything "plausibly needed";
`qwen3.8:27b` answered by keeping every chunk of every source-file read. Under
the old prompt (a literal `[0, 3, 4]` example and a 128-token answer cap)
`gemma3:12b` copied the example back and long answers were cut off mid-list —
which is why the proxy had been trimming almost nothing.

### What trimming saves (`tools/savings_estimate.py`)

Replays real session history: every tool output big enough to trim is cut by
`c`, and each request that carried it is re-priced — fresh input (1.25x cache
write for Claude, 1x for Codex) on the first request, 0.1x cache reads after,
capped at what each request actually paid. Over 14 days here, at the 80% cut
`qwen3.8:27b` achieves:

| | Share of cost saved | Share of prompt tokens |
| --- | --- | --- |
| Codex | 31% | 39% |
| Claude Code | 9% | 11% |

Claude Code saves less because its cost is dominated by cache reads of large
contexts and by output. On a flat-rate plan the saving is limit headroom, not
dollars. The dashboard reads both results from `/_smartcontext/savings-estimate`.

### Earlier judge-based bake-off

These are live bakeoff results from recent capture sets. Higher judge score is
better; higher reduction is better; lower trim time is better.

### Broad sweep

This was the wider model sweep used to pick the current default.

| Model | Runs | Errs | Avg score | Pass% | Reduction | Trim ms |
| --- | --- | --- | --- | --- | --- | --- |
| `gemma3:12b` | 5 | 1 | 4.50 | 100% | 35.5% | 15845 |
| `llama3.2:3b` | 5 | 0 | 3.40 | 60% | 42.3% | 5140 |
| `qwen2.5:14b` | 5 | 0 | 3.00 | 60% | 35.9% | 8504 |
| `qwen3.6:27b` | 5 | 0 | 2.00 | 20% | 37.4% | 18333 |
| `qwen3.6:latest` | 5 | 0 | 3.60 | 80% | 35.3% | 10323 |
| `qwen3:32b` | 5 | 0 | 2.80 | 60% | 33.7% | 17222 |
| `qwen3:4b` | 5 | 0 | 2.40 | 40% | 1.4% | 9657 |
| `qwen3-coder:latest` | 5 | 0 | 2.20 | 40% | 33.8% | 7322 |

### Latest head-to-head

This was the direct comparison on the newer capture set.

| Model | Runs | Errs | Avg score | Pass% | Reduction | Trim ms |
| --- | --- | --- | --- | --- | --- | --- |
| `gemma3:12b` | 5 | 0 | 2.20 | 40% | 33.0% | 25308 |
| `muse-glimmer` | 5 | 0 | 3.20 | 60% | 1.6% | 35701 |

In short: `gemma3:12b` stays the practical default because it trims far more
context and finishes faster, while `muse-glimmer` scored higher on the judge
but barely reduced the request.

### Dashboard

    http://127.0.0.1:4711/dashboard

Local context held versus context actually sent, refreshing every 5s:

- **Hero figure** — effective context multiplier: how much more the store holds
  than was sent upstream.
- **Stat tiles** — sent (exact), held locally (estimated), cache hit ratio,
  request count.
- **Prompt token composition** — stacked columns per request of cache read /
  cache write / fresh input. Cache read dominating is the healthy shape.
- **Held locally → sent upstream** — a dumbbell per comparable request showing
  estimated before vs sent upstream (including zero-savings rows).

Watch the **cache hit ratio** as closely as the savings. If pruning is working
but that number falls, you are paying more, not less — that is the failure mode
this whole design is built to avoid. Every chart has a table view, and the page
follows the OS theme or an explicit `data-theme` stamp.

### Other commands

```bash
uv run smart-context doctor          # check config, Ollama, store
uv run smart-context recall "query"  # search elided context
uv run smart-context stats           # cache hit ratio and token totals
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SMARTCONTEXT_MODE` | `prune` | `prune` (default) or `shadow` (measure only) |
| `SMARTCONTEXT_PORT` | `4711` | Listen port |
| `SMARTCONTEXT_UPSTREAM` | `https://api.anthropic.com` | Real API endpoint |
| `SMARTCONTEXT_MIN_BLOCK_CHARS` | `0` | Minimum block size to consider; `0` means no floor |
| `SMARTCONTEXT_KEEP_BUDGET_CHARS` | `1500` | Target size of the kept portion |
| `SMARTCONTEXT_LOCAL_MODEL` | `gemma3:12b` | Ollama model |
| `SMARTCONTEXT_OLLAMA_BASE` | auto | Tries `:4700` (dashboard) then `:11434` |
| `SMARTCONTEXT_DATA_DIR` | `~/.smartcontext` | SQLite location |
| `SMARTCONTEXT_TRIM_TOOLS` | `true` | If true, trim oversized `tools` catalogs before forwarding |
| `SMARTCONTEXT_MAX_TOOLS` | `64` | Max tools kept when tool-catalog trimming is enabled |
| `SMARTCONTEXT_TRIM_TOOLS_RETRY_MISSING` | `true` | Retry once with full tools if a trimmed call fails with missing-tool error |

## Endpoints

| Path | Purpose |
| --- | --- |
| `/v1/messages` | Filtered and forwarded |
| `/*` | Passthrough |
| `/dashboard` | Effectiveness dashboard |
| `/_smartcontext/health` | Config + whether the local model is reachable |
| `/_smartcontext/stats` | Cache hit ratio, token totals, relative cost |
| `/_smartcontext/dashboard-data` | Everything the dashboard renders |
| `/_smartcontext/requests` | Recent request log |
| `/_smartcontext/recall` | Search the store over HTTP |

## What this does and doesn't buy you

The Anthropic API already ships server-side **context editing**
(`clear_tool_uses_20250919`) and **compaction** (`compact_20260112`) as betas.
If all you want is old tool results cleared, turn those on — no proxy needed,
and no local model to keep running.

What this adds over them:

- **Recall.** The API's context editing clears content permanently. Here it
  stays retrievable, across sessions.
- **Local relevance judgement.** A model that sees your whole history decides
  what matters, rather than a fixed age-based rule.
- **Measurement.** Per-request cache hit ratios and relative input cost, which
  is the only way to know whether any of this is helping.

## Privacy

- The proxy relays auth headers but does not inspect or persist credentials.
- Pruned content is stored locally in SQLite for recall.
- By default this is an unencrypted at-rest file at `~/.smartcontext/context.db`.
- Treat the data directory as sensitive if your prompts contain sensitive
  material.
- If you need a clean slate, use the dashboard Reset button. Shift-click reset
  to wipe stored/recallable chunks as well.


## Cost estimates
- They use Anthropic's input list price for the model family logged on each request.
- All dashboard cost numbers are estimates, not invoice totals.
- Prompt cache effects can make real billed savings higher or lower than the
  list-price estimate.

## Notes

- Token counts in `stats` are exact — taken from each response's `usage` object,
  which is free. The internal size threshold uses a labelled char-based
  estimate. `tiktoken` is deliberately not used anywhere; it is OpenAI's
  tokenizer and undercounts Claude badly, worse on code than prose.
- `input_tokens` alone is only the *uncached remainder*. Total prompt size is
  `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
- The proxy never inspects or stores credentials — auth headers are relayed
  untouched.
- Plain chat in the Claude desktop app talks to claude.ai's backend and is
  never routed here. Code-tab sessions are, through `smart-context intercept`.
- What the local model judges relevance against matters as much as the model.
  It is the conversation's newest assistant and user text, with client-injected
  blocks removed (`<system-reminder>`, Claude Code's plain-text `# Environment`
  block, Codex's `<environment_context>` and AGENTS.md) and each block capped at
  600 characters. Before that, Claude Code requests were judged against
  CLAUDE.md and environment boilerplate, and the model kept everything.
- Decisions are memoised per conversation, not globally: replay only has to be
  identical within one conversation, and the same file read in another session
  is usually read for a different reason.

## Tests

```bash
uv run pytest -q
```

## Contributing

See CONTRIBUTING.md for setup, testing expectations, and PR checklist.

## License

MIT. See LICENSE.
