# LLM Usage Dash

Local webapp that monitors usage, rate limits, context pruning, and local GPU/model performance across **Claude Code**, **Codex (ChatGPT)**, **Antigravity**, **DeepSeek**, **Smart Context**, and **Ollama / llama-server**.

## Modular layout

Panels are organized into four tabs by default — **Usage**, **Limits**, **SmartContext**, and **LocalModels** — each backed by a configurable drag-and-drop grid:

- **Ultrawide canvas & grid density** -- switch between **Standard** (`1440px`), **Wide** (`2000px`), **Ultrawide** (`2800px`), and **Full** (`100%` viewport) from the header or **Customize** drawer (with a custom pixel width slider from `1000px` to `3840px`), and choose **12**, **16**, or **24** grid columns for finer panel sizing.
- **Reorder** panels within a tab by dragging any panel's title bar (`⋮⋮`).
- **Move between tabs** by dragging a panel onto a tab pill in the tab bar, using the tab selector in the panel header, or opening **Customize**.
- **Resize** any panel horizontally from the right edge, vertically from the bottom edge, or both at once from the bottom-right corner (double-click a height handle or click `Auto H` to snap back to auto-fit height).
- **Hide / restore** modules or reset a tab (or all tabs) from the **Customize** drawer.
- **Persistence** — layout changes (tabs, panel order, column spans, heights, canvas width, and grid columns) save automatically to `server/data/layout.json` via `GET`/`PUT /dashboard-api/layout` (with a `localStorage` cache for instant initial paint), so your layout sticks across browsers and ports.

## What it monitors

### Usage
- **Usage burn rate** -- Claude Code, Codex, Antigravity, and Ollama turns per hour (24h view) or per day (7d view), with a **share / count** toggle and plain "ran on local Ollama" percentage.
- **Model & agent usage** -- stacked bar chart of turn counts per 30-minute window over the last 8 hours, broken out by Fable / Opus / Sonnet / Haiku / Codex / Antigravity / Ollama, scrolling forward with real time. All Codex models collapse into one "Codex" tier and all Antigravity models collapse into one "Antigravity" tier so the combined charts stay focused on vendor/tool share.
- **Antigravity session usage** -- input, cache-read, and output token counts parsed from local Antigravity conversation transcripts (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`), plus cache hit ratio, session/turn counts, and a per-model breakdown table. Input and cache-read counts in Antigravity transcripts are disjoint, so the stack sums to total tokens processed. The watcher sweeps conversation folders by file size every `ANTIGRAVITY_SWEEP_INTERVAL_MS` (default 5s), streams with byte-exact offsets persisted in `server/data/antigravity-watch-state.json`, and dedupes by `<conversationId>:<step_index>`.
- **Claude Code session usage** -- input/output/cache token counts parsed from local Claude Code transcripts (`~/.claude/projects/**/*.jsonl`), across all projects (including Claude desktop Code sessions and sub-agent files under `<session>/subagents/`).
- **Codex (ChatGPT) session usage** -- token counts parsed from Codex desktop rollout files (`~/.codex/sessions/**/*.jsonl`). Codex nests its token counts (`cached_input` inside `input`, `reasoning_output` inside `output`), so the chart splits each pair into disjoint halves. Streams with byte-exact offsets persisted in `server/data/codex-watch-state.json` and sweeps known files by size every `CODEX_SWEEP_INTERVAL_MS` (default 5s) because Codex appends without moving mtime.
- **DeepSeek session usage** -- uncached input, cache-hit, and output token counts + rough cost estimates collected from Smart Context `/deepseek/*` routes and deduplicated against DeepSeek turns in Claude Code transcripts. Note: `Usage Burn Rate` and `Model & Agent Usage` persist your selected `share` / `count` and `24h` / `7d` toggles across reloads.

### Limits
- **Rate limit burndown (3 separate panels: Claude, Codex, Antigravity)** -- each provider has its own independent modular card so you can resize, reorder, or arrange them side-by-side:
  - **Claude Rate Limit Burndown**: 5-hour / weekly remaining % against the even-pace diagonal and optional **w/o SmartContext** counterfactual curve, using Anthropic's exact `anthropic-ratelimit-unified-*` headers when available or past 429 `quotaLimits` lockouts on the current plan tier (`server/data/claude-plan.jsonl`).
  - **Codex Rate Limit Burndown**: exact 5-hour / weekly remaining % straight from Codex transcripts, plus the optional **w/o SmartContext** counterfactual curve.
  - **Antigravity Rate Limit Burndown**: always renders a `100% → 0%` remaining burndown against the even-pace diagonal (with optional **w/o SmartContext** counterfactual curve), using empirical ceilings from any transcript/manual rate-limit hits (`server/data/antigravity-rate-limits.jsonl`), server-persisted **Calibrate** ceilings (`server/data/antigravity-limits.json`), or an estimated baseline (`25M` 5h / `150M` 7d weighted tokens).
- **Claude plan limits** -- 5-hour and weekly utilization meters + 7-day history from Smart Context's `/_smartcontext/rate-limits` endpoint, with your plan tier badge read from `~/.claude.json`. Expired windows display as reset rather than stale percentages.
- **ChatGPT plan limits (Codex)** -- actual rate-limit buckets keyed by `limit_id` (`codex` plus any per-model buckets), each labelled dynamically from its own `window_minutes`.
- **Antigravity plan limits** -- estimated 5-hour and weekly utilization meters + 7-day history computed from Antigravity's transcript weighted burn, sharing the same server-persisted **Calibrate** settings (`planLabel`, `5h`, `7d`) and `Mark 5h limit hit` action with the Antigravity burndown panel.
- **DeepSeek prepaid balance** -- live prepaid USD balance (paid + granted), 24h & 7d spend, estimated runway days, and UTC peak / off-peak (50% off) pricing badge polled from `GET https://api.deepseek.com/user/balance` when `DEEPSEEK_API_KEY` is configured in `server/.env`.

### SmartContext
- **Smart Context** -- mode (`prune` / `shadow`) and local model health, request split (Claude / Codex / Gemini), blocks trimmed and replayed, estimated tokens & weighted usage saved, cache-read share, added local-model latency, and offline savings projections from Smart Context (`http://127.0.0.1:4711`).
- **Context size by model** -- horizontal stacked bar chart and summary table comparing sent vs. trimmed context sizes (`avg`, `peak`, or `total`) for each active model over `5h`, `24h`, or `7d`.
- **Context size per request** -- chronological stacked bar chart showing sent vs. trimmed context per request (with model filter, `trimmed only` toggle, and automatic slice aggregation on dense windows).

### LocalModels
- **Local models live** -- polls Ollama `/api/ps` (1s active while a dashboard tab is open, 20s idle) plus an optional dedicated CPU `llama-server` when `CODER_SERVER_URL` is configured, showing GPU vs. CPU residency, last-call tok/s, installed-model selectors (`GET /dashboard-api/local-models/installed`), and **Load/Switch/Unload** (which syncs Smart Context's active model live via `POST /_smartcontext/config`) and **Start/Switch/Stop** controls (when `CODER_SERVER_URL` and `CODER_START_SCRIPT` are set). Fallback model name defaults to `gemma4:12b` (`SMARTCONTEXT_LOCAL_MODEL`).
- **GPU usage** -- Task-Manager-style `nvidia-smi` compute %, VRAM, temperature, and power draw sampled while Ollama has a model loaded.
- **GPU memory** -- dedicated live VRAM allocation chart (`GB` / `%` persisted toggle), peak window allocation, free VRAM, and memory controller %.
- **Ollama request throughput** -- tokens/sec and prompt/eval counts for requests proxied through this server (`/api/*`, `/v1/*`, and `/coder/*`).
- **GPU energy use** -- kWh over the past hour / day / week / month integrated continuously from `nvidia-smi` power draw (`GPU_POWER_SAMPLE_INTERVAL_MS`, default 15s), with measured coverage % (gaps > `GPU_POWER_MAX_GAP_MS` are skipped rather than extrapolated) and optional cost via `ELECTRICITY_RATE_PER_KWH`.

The browser client never polls backend data sources itself -- it fetches history once on load (passing explicit `?limit=` query params) and listens over WebSocket (`/ws`) for live pushes.

## What the apps do and don't expose

By default, everything here is read from local files or local proxies on this machine -- nothing logs into a vendor account, reads credentials, or calls a vendor API. The only optional exception is **DeepSeek prepaid balance**, which makes an opt-in call to `GET https://api.deepseek.com/user/balance` only when you set `DEEPSEEK_API_KEY` in `server/.env`.

| Source | Tracked? | Where it comes from |
| --- | --- | --- |
| Antigravity (App / CLI / IDE) | yes | `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` |
| Antigravity plan quota | **no** | server-side only (no local quota file on disk) |
| Claude Code (CLI & Desktop Code tab) | yes | `~/.claude/projects/**/*.jsonl` |
| Codex desktop app | yes | `~/.codex/sessions/**/*.jsonl` |
| DeepSeek via Smart Context / Claude Code | yes | Smart Context `/deepseek/*` telemetry + `~/.claude/projects` (deduplicated) |
| DeepSeek prepaid balance (opt-in) | opt-in | `GET https://api.deepseek.com/user/balance` when `DEEPSEEK_API_KEY` is set |
| Ollama & local coder server | yes | proxied through this server (`/api/*`, `/v1/*`, `/coder/*`) |
| Claude plan utilization | yes, via proxy | response headers captured by Smart Context |
| Smart Context activity | yes | local request log (`/_smartcontext/requests`), numbers only |
| Claude desktop app -- regular chat | **no** | server-side only |
| ChatGPT chat (web or app) | **no** | server-side only |

## Project structure

```text
dashboard/
  client/src/
    components/
      layout/        TabBar, DashboardGrid, PanelCard, CustomizeDrawer
      panels/
        usage/       UsageBurnRate, ModelUsage, AntigravityUsage, ClaudeCodeUsage, CodexUsage, DeepSeekUsage
        limits/      ClaudeBurndown, CodexBurndown, AntigravityBurndown, BurndownChart,
                     ClaudePlanLimits, CodexRateLimit, AntigravityPlanLimits, DeepSeekBalance
        smartcontext/ SmartContext, SmartContextModels, SmartContextTimeline
        local/       OllamaPerf, OllamaRequests, GpuUsage, GpuMemory, GpuEnergy
      shared/        ChartBox, Meter
    hooks/           useLiveSeries, useDashboardLayout, useAntigravityLimits, usePersistedState
    lib/             providers, panelMeta, panelRegistry, layoutDefaults, modelTiers, burndown, smartContext, format, wsClient

  server/src/
    middleware/      security.js (security headers, localhost Origin CSRF & WS guards)
    providers/       registry.js (canonical server provider catalog)
    routes/          api.js (history, providers, refresh, layout, local-models control)
    services/        antigravityWatcher, claudeCodeWatcher, codexWatcher, deepseekUsageStore,
                     deepseekBalancePoller, claudePlanWatcher, claudePlanLimitsPoller, smartContextPoller,
                     ollamaPoller, ollamaProxy, coderProxy, localModelControl, gpuMonitor, gpuEnergyMonitor, refreshRegistry
    store/           jsonlStore.js (chunked backward tail reader + atomic JSON state files)
```

## Setup

```bash
cd dashboard/server && npm install
cd ../client && npm install
```

Copy `dashboard/server/.env.example` to `dashboard/server/.env` and adjust if needed.

## Running

**Development** (hot reload, two processes):

```bash
# terminal 1
cd dashboard/server && npm run dev

# terminal 2
cd dashboard/client && npm run dev
```

Open the URL Vite prints (typically http://localhost:5173).

**Production** (single process, serves the built frontend too):

```bash
cd dashboard/client && npm run build
cd ../server && npm start
```

Open http://localhost:4700 -- no separate frontend server needed.

## Starting automatically with Windows

From the repository root, `tools\watchdog.ps1` automatically launches and monitors `dashboard\start-hidden.vbs` on port `4700` alongside Smart Context (`4711`/`4712`) whenever `dashboard\server\node_modules` and `dashboard\client\dist` exist (pass `-NoDashboard` to opt out). `dashboard\start-server.bat` runs the production server and logs to `dashboard\server\data\server.log`.

- **Stop it manually:** find and kill the `node.exe` process serving port 4700 (`Get-Process -Id (Get-NetTCPConnection -LocalPort 4700 -State Listen).OwningProcess | Stop-Process` in PowerShell).
- **Check logs:** tail `dashboard\server\data\server.log`.

## Tracking real Ollama request usage

Point Ollama clients at this server instead of `localhost:11434`:

```powershell
$env:OLLAMA_HOST = "http://localhost:4700"
ollama run qwen3-coder:latest
```

Traffic on `/api/*` and `/v1/*` is forwarded unmodified to `OLLAMA_HOST`, and `/coder/*` is forwarded to `CODER_SERVER_URL`.

## Data storage

All history and state live under `server/data/` (gitignored):

- `*.jsonl` -- append-only time series (`antigravity-usage`, `claude-code-usage`, `codex-usage`, `deepseek-usage`, `deepseek-balance`, `codex-rate-limits`, `claude-rate-limits`, `claude-plan`, `claude-plan-limits`, `smartcontext-requests`, `ollama-perf`, `ollama-requests`, `gpu-usage`). `jsonlStore.readLast()` tail-reads backward from EOF in 64KB chunks with bounded limits so large history files don't need to be loaded into memory.
- `layout.json` -- your customized tab assignments, panel ordering, column spans, and custom panel heights.
- `gpu-energy.json` -- pre-aggregated hourly GPU energy buckets plus rolling raw power samples.

## Security & Tests

- Server binds to `127.0.0.1` by default (`HOST=127.0.0.1`), checks `Origin` on WebSocket upgrades and mutating `/dashboard-api/*` requests, validates store names against path traversal, and validates local model names against CLI option injection.
- Server unit tests: `cd dashboard/server && npm test`
- Client unit tests, lint & build: `cd dashboard/client && npm test && npm run lint && npm run build`
- `antigravity-watch-state.json` & `codex-watch-state.json` -- persisted per-file byte offsets so restarts skip already-ingested history. Deleting either is safe and triggers a clean deduped rescan.
