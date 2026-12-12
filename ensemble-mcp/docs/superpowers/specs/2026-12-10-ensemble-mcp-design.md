# Ensemble MCP: design

Date: 2026-12-10. Status: approved by Jason 2026-12-10, with the swappable-orchestrator addition.
Lives in this folder only until approved; it moves into the new project's repo
(`docs/superpowers/specs/`) when that is created.

## Intent

A local MCP server that lets Claude (in Claude Code) act as an orchestrator over
five model sources: Anthropic, OpenAI, Google (Antigravity), DeepSeek, and the
local CPU-bound coding model. Claude decides who does what; the server runs the
work and records how it went.

Why (Jason's words, paraphrased):
1. **Save money.** Push work to whichever source is cheapest for it: the local
   model (free), subscriptions already paid for (ChatGPT via Codex, Google via
   Antigravity, Claude plan), and DeepSeek's cheap API.
2. **Diversify judgement.** Get several models to weigh in on decisions and
   reviews instead of one model checking its own work.
3. **Learn the models.** See, over time, what each is good and bad at.
4. **Play to strengths.** Example from Jason: on Razzmatazz, Codex builds
   models, Antigravity generates images, the local model writes code.

## Goals

- One MCP server, registered user-scope in Claude Code, giving Claude tools to:
  - hand a task to an agent that can edit files and run commands in a folder;
  - ask several models the same question and get their answers side by side;
  - run a multi-model review of code or a decision;
  - check on, collect and cancel long-running work;
  - record whether a result was accepted, and see per-model stats.
- Effectively free to run: no paid router, no per-call fees beyond the
  providers' own (only DeepSeek is pay-per-token, and it is cheap).
- Use Smart Context wherever the provider already routes through it.
- Every call logged (agent, model, task kind, duration, tokens, cost when
  known, outcome, verdict) so Jason can learn from it.

## Non-goals (v1)

- A dashboard panel. The log is written so ollama-dashboard can read it later;
  the panel is a follow-up.
- Automatic per-call routing. The orchestrator chooses the agent per call,
  guided by `routing.md`; the server does not pick models itself.
- Replacing the existing tier ladder or `~/.claude/agents/*`. Those keep working.

## Anti-goals (failure even if it works)

- **Changing Smart Context.** Antigravity is refactoring it. Ensemble only
  uses the routes Smart Context already offers. If a change to Smart Context
  ever looks necessary, stop and tell Jason; do not make it.
- **Evicting Smart Context's trimmer from the GPU.** Never load a model into
  Ollama. The local coding model is only reached via its llama-server on
  `127.0.0.1:11436` (through the dashboard proxy when up).
- **Silent spend.** Every paid call is logged with its cost or token counts;
  nothing loops or retries paid calls on its own.
- **Tool calls that hang Claude Code.** No tool may block for minutes.

## Constraints (from the machine as it is today)

| Source | How it is reached | Smart Context | Can edit files? |
|---|---|---|---|
| Claude Sonnet/Opus/Fable | `Smart Context\tools\claude-sc.ps1 -Tier ... -PromptFile ... -WorkDir ...` (exit 3 = SC down, 4 = CLI missing/not signed in, 5 = run failed) | yes (wrapper sets base URL) | yes (`auto` permission mode) |
| OpenAI (Codex) | `%USERPROFILE%\.codex\.sandbox-bin\codex.exe exec ...`, ChatGPT sign-in, default model from `~/.codex/config.toml` | yes (`model_provider = "smartcontext"` in config) | yes |
| Local qwen3-coder-next as an agent | same codex.exe with `--profile local` (`~/.codex/local.config.toml` → `127.0.0.1:11436/v1`). `Razzmatazz\tools\codex-local.ps1` shows the health check and server start | no (local, free) | yes |
| Local qwen3-coder-next as chat | OpenAI-style `POST /v1/chat/completions`: `http://localhost:4700/coder/v1/...` (dashboard, logs it) else `http://127.0.0.1:11436/v1/...`; start with `Razzmatazz\tools\start_coder_server.ps1` if down | no | no (advisory) |
| Antigravity | `%LOCALAPPDATA%\agy\bin\agy.exe -p "<prompt>" --output-format json --model <id> --effort <lvl> --mode auto\|accept-edits\|plan`; `agy models` lists Gemini 4 Neon/Carbon/Hydrogen and also Claude Opus/Sonnet 5.5 | yes (Antigravity's own PostToolUse hook) | yes |
| DeepSeek | HTTPS API, OpenAI-compatible, key in `DEEPSEEK_API_KEY` (user environment variable) | no (single-shot, nothing to trim) | no (advisory) |

Other facts:
- The local model is CPU-only: ~5-7 tok/s, minutes per call. Only one local
  call at a time.
- Node 24 and `gh` (signed in) are installed. ollama-dashboard is plain-JS ESM
  Node; Smart Context is Python.
- `DEEPSEEK_API_KEY` is set at user level; processes started before it was set
  won't see it, so the server reads the user-level value if the process env
  lacks it.
- **Unverified:** whether `agy -p` can generate images headlessly and where it
  writes them; the exact JSON shapes `codex exec --json` and `agy
  --output-format json` return (tokens, final text). The builder confirms both
  before writing parsers. Antigravity tests wait until Antigravity has finished
  its current Smart Context work.

## Approaches considered

1. **Wrapper scripts + a "council" script, rules in CLAUDE.md.** Least work,
   but Claude calls PowerShell through Bash for everything; clumsy for
   parallel jobs and consensus. Jason preferred an MCP server as cleaner.
2. **Adopt PAL MCP (BeehiveInnovations, formerly Zen).** Free, has consensus,
   review and a CLI bridge. Gaps: no Antigravity client without code, only one
   custom OpenAI-compatible endpoint (DeepSeek *or* local, not both; DeepSeek
   otherwise only through OpenRouter, which adds fees), local model only as
   chat, no per-call outcome log, unclear behaviour for minute-long calls.
3. **Fork PAL.** Keeps consensus code but we'd still write all of the gaps on
   top of a large Python codebase we'd then maintain.
4. **Build our own (chosen by Jason).** Small Node server shaped around these
   five sources, with job-style long calls and an outcome log from day one.
   Borrows PAL's good ideas: role prompts, a consensus round where models see
   each other's answers.

## The design

### Project

- Name: **`ensemble-mcp`** (my call; easy to rename).
- Folder: `C:\Users\jason\Desktop\LLM Projects\ensemble-mcp`.
- GitHub: new **private** repo under `tacomaboy`, created with `gh` (my call:
  private by default; Jason can make it public).
- Plain JavaScript ESM on Node 24, official MCP SDK, stdio transport (my call:
  matches ollama-dashboard; stdio means Claude Code starts and stops it).
- Registered user-scope: `claude mcp add --scope user ensemble -- node <path>/src/index.js`.

### Agents (the server's vocabulary)

Each agent has an id, a kind (`agent` = edits files, `chat` = advisory only),
a concurrency limit, and an adapter.

| id | kind | adapter | default model | concurrency |
|---|---|---|---|---|
| `claude` | agent | claude-sc.ps1, `model` = sonnet/opus/fable (default sonnet) | sonnet | 2 |
| `codex` | agent | codex.exe exec | config default | 2 |
| `local-agent` | agent | codex.exe exec --profile local | qwen3-coder-next | 1 (shared with local-chat) |
| `antigravity` | agent | agy.exe -p | a Gemini 4 model (builder picks after `agy models`) | 2 |
| `deepseek` | chat | HTTPS API | DeepSeek's current general chat model; reasoning model selectable | 4 |
| `local-chat` | chat | chat completions via :4700/coder or :11436 | qwen3-coder-next | 1 (shared) |

Agent definitions live in one config file in the repo (`agents.json` or a JS
module), so adding a model or changing a default is a one-line edit.

### Modes for file-editing agents

- `edit`: may change files and run commands in `cwd`. Codex: workspace-write
  sandbox (`--full-auto` style), not the bypass-everything flag. Claude: `auto`
  (as Jason chose for claude-sc). Antigravity: `--mode auto`.
- `readonly`: may read but not change. Codex: read-only sandbox. Claude:
  `plan`. Antigravity: `--mode plan`.
- Reviews and consults always use `readonly`.

### Tools

1. **`delegate`** `{agent, task, cwd, mode=edit|readonly, model?, effort?, role?, files?, wait_seconds=45}`
   Starts a job. If it finishes within `wait_seconds` (capped below Claude
   Code's MCP timeout), returns the result; otherwise returns `{job_id,
   status:"running"}`. `role` picks a role prompt (`implementer`,
   `reviewer`, `planner`, `image-maker`...) prepended to the task. For chat
   agents, `files` are read and inlined as context.
2. **`job`** `{job_id, action=status|result|cancel, wait_seconds?}`
   Status/progress, final result, or kill the process tree.
3. **`jobs`** `{}` Lists running and recent jobs.
4. **`consult`** `{question, agents[], files?, cwd?}`
   Same question to each listed agent in parallel, all `readonly`/chat.
   Returns each answer labelled by agent and model. Job-style like `delegate`.
5. **`council`** `{question, agents[], files?, cwd?, rounds=2}`
   Round 1 = consult. Round 2: each agent sees the others' anonymised answers
   and gives a final position (agree/disagree + why). Returns all positions
   plus a short tally; Claude writes the synthesis. Job-style.
6. **`review`** `{target, agents[], cwd, focus?}` where target is a git diff
   spec (`working`, `staged`, `<base>..HEAD`) or a list of paths. Builds the
   diff/content once, sends it to each reviewer with the reviewer role,
   returns findings per agent. Job-style.
7. **`verdict`** `{job_id, accepted: true|false|"partial", note?}`
   Records Claude's (or Jason's) judgement of a result, for learning.
8. **`stats`** `{since?, agent?}` Per agent/model: calls, success rate,
   acceptance rate, median duration, tokens, cost.

### Jobs and long calls

- Jobs run as child processes (agents) or async HTTP calls (chat) managed by
  the server, with per-agent queues enforcing the concurrency limits.
- No tool call blocks longer than its `wait_seconds` (default 45s, hard cap
  ~100s). Claude polls with `job`, or carries on with other work.
- Each job has a hard timeout per agent (e.g. 30 min local, 20 min others),
  then it is killed and marked `timed_out`.
- Jobs are in memory and also appended to the log; a server restart marks
  unfinished jobs `lost`.

### Smart Context

Ensemble does not touch it. Claude goes through claude-sc.ps1; Codex and
Antigravity already route through it by their own config/hook; local and
DeepSeek bypass it (nothing to trim). If claude-sc exits 3 (Smart Context
down), the `claude` job fails with that reason; Claude can retry it on another
agent. No silent fallback to direct API.

### Logging

- Append-only JSONL, one line per job event (start, finish, verdict) at
  `%USERPROFILE%\.ensemble\calls.jsonl` (my call: outside the repo, like
  Smart Context's data).
- Fields: ts, job_id, tool, agent, model, mode, role, cwd, task (first 500
  chars), status, duration_ms, tokens_in/out (when the adapter can tell),
  cost_usd (Claude from the CLI; DeepSeek from token counts × a price table
  in config; subscriptions recorded as 0 with `billing: "subscription"`),
  error, verdict.
- Raw full outputs saved per job under `%USERPROFILE%\.ensemble\jobs\<id>\`
  for later inspection.

### Swappable orchestrator (added at Jason's request on approval)

Jason wants to be able to choose who orchestrates, including handing the
orchestrator role to ChatGPT (Codex) or another agent automatically.

- **Any MCP client can orchestrate.** Ensemble is client-agnostic. The same
  server is registered in Claude Code (`claude mcp add --scope user`), Codex
  (`[mcp_servers.ensemble]` in `~/.codex/config.toml`) and, in phase 2,
  Antigravity (`agy mcp add`). Whoever Jason is talking to can orchestrate.
  Registering in Codex/Antigravity config only adds an MCP server entry; it
  does not touch the Smart Context provider settings.
- **Routing guidance lives in the server, not in CLAUDE.md**, so every
  orchestrator gets the same rules: a `routing.md` file in the repo, sent as
  the MCP server's `instructions` and also returned by a `guide` tool (some
  clients ignore server instructions). `~/.claude/CLAUDE.md` gets one line
  pointing at it. Jason edits one file to change the rules for all of them.
- **Hand off orchestration: `orchestrate` tool** `{agent, goal, cwd,
  wait_seconds?}`. Starts a job in which another agent (default `codex`)
  becomes the orchestrator for `goal`: it runs in `edit` mode with an
  `orchestrator` role prompt plus `routing.md`, and has Ensemble available
  as its own MCP server, so it can `delegate`, `consult`, etc. Claude (or
  whoever called it) just waits for the job and reports back. Only agents
  that can host MCP servers qualify: `codex`, `claude`, `antigravity`.
- **Default orchestrator setting.** `config` value `default_orchestrator`
  (e.g. `claude` or `codex`). The `guide` text tells the current client: if
  it is not the default orchestrator and the request is a multi-step piece
  of work, hand it off with `orchestrate`. Jason changes the default with
  one edit, or says "let Codex orchestrate this" for one task. (my call: a
  setting plus per-task override, rather than separate front ends)
- **No runaway nesting.** Each job's child gets `ENSEMBLE_DEPTH` = parent +
  1. At depth 1 a server refuses `orchestrate` (an orchestrator cannot hand
  off again); at depth 2 it refuses all job tools (a worker's own Ensemble
  calls stop there). Concurrency and locks still apply machine-wide.
- **Logs record who orchestrated**: each line carries `orchestrator` (the
  MCP client name from the handshake, e.g. `claude-code`, `codex`) and
  `parent_job_id` when nested, so stats can compare orchestrators too.

### Routing guidance (`routing.md` in the repo)

Written during the build, e.g.: routine code → `local-agent`;
image or Google-flavoured work → `antigravity`; heavy building, 3D/models →
`codex`; hard reasoning → `claude` opus/fable; quick second opinions and
cheap text → `deepseek`; decisions and reviews worth diversifying → `council`
/ `review` with 3+ agents from different providers; record a `verdict` after
judging any delegated result. Jason refines this as stats come in.

### Settled after the builder check (marked "my call" where Claude decided)

1. **Several Claude Code sessions at once.** Each session runs its own server
   (stdio). The local model's one-at-a-time limit is enforced machine-wide
   with a lockfile under `%USERPROFILE%\.ensemble\locks\`; other limits are
   per server. One session cannot see another's jobs. (my call)
2. **Server exit mid-job.** On shutdown the server kills each running job's
   process tree (`taskkill /T /F`) and logs it as `killed`. No detached jobs,
   no recovery. (my call: an orphaned agent still editing files is worse than
   a lost job)
3. **What an edit job returns, and clashing edits.** The agent's final
   message plus the list of files it changed (from `git status --porcelain`
   before vs after when `cwd` is a git repo; otherwise just the message). Only
   one `edit` job per `cwd` at a time, machine-wide (lockfile); others queue.
   `readonly` jobs never lock. Git worktrees are a later option, not v1. (my
   call)
4. **Local coding server down.** Ensemble starts it with
   `Razzmatazz\tools\start_coder_server.ps1`, as Jason's standing instruction
   already says to (never loading anything into Ollama). Startup time counts
   as queue time, not run time.
5. **What may be sent to DeepSeek and chat agents.** `files` must sit under
   `cwd`; the server refuses obvious secrets (`.env*`, `*.pem`, `*.key`,
   `id_*`, anything under `.ssh`, `.aws`, `.git`, or `credentials*`). `cwd`
   for edit agents may be any folder Claude chooses. (my call)
6. **Antigravity.** v1 ships `claude`, `codex`, `local-agent`, `local-chat`
   and `deepseek`; `antigravity` is phase 2, built once Antigravity has
   finished its Smart Context work. If `agy -p` cannot generate images
   headlessly, Claude reports that to Jason before choosing another route.
   (my call)
7. **`readonly` for `claude`.** `claude-sc.ps1` already takes
   `-PermissionMode plan` and `-Effort`, so no change to it is needed.
   `effort` is passed to `claude`, `codex` and `antigravity`; it is ignored,
   with a note in the result, for `deepseek` and local agents.
8. **Partial failure in consult/council/review.** Returns whatever came back,
   with failed or timed-out agents labelled. Council round 2 runs if at least
   two agents answered round 1. The per-agent timeout counts run time only;
   queue wait has its own cap (e.g. 30 min) after which the agent is marked
   `skipped`. Nothing retries paid calls automatically. (my call)

## Left to the builder

- Exact CLI flags after checking each CLI's `--help` (e.g. Codex's sandbox
  flag names, whether `agy` needs a workspace/project flag for `cwd`).
- Parsers for `codex exec --json` and `agy --output-format json`.
- How prompts are passed (stdin vs temp file vs argument) per CLI; avoid
  arg-length and quoting problems on Windows.
- Killing process trees on Windows (`taskkill /T /F`).
- Test approach: unit tests with fake CLIs for the job/queue/log logic; one
  real smoke call per agent, run by hand.
- DeepSeek model ids and prices (check DeepSeek's docs at build time).
