# Ensemble MCP (phase 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local stdio MCP server that lets any MCP client (Claude Code, Codex) orchestrate work across Claude, Codex, the local qwen3-coder-next model and DeepSeek, with job-style long calls and a per-call log.

**Architecture:** One Node process per client session. Tools create jobs; a JobManager queues them per concurrency group (machine-wide file locks where the spec says so), runs them through per-agent adapters (child processes for agents, HTTP for chat), and appends every event to `~/.ensemble/calls.jsonl`. Routing rules live in `routing.md`, served to every client. Antigravity is phase 2 (separate plan).

**Tech Stack:** Node 24, plain JavaScript ESM, `@modelcontextprotocol/sdk`, `zod`, `node:test`. No other runtime deps.

**Spec:** `docs/superpowers/specs/2026-12-10-ensemble-mcp-design.md` (moves into the new repo in Task 1). Read it before starting.

## Global Constraints

- Project folder `C:\Users\jason\Desktop\LLM Projects\ensemble-mcp`; private GitHub repo `tacomaboy/ensemble-mcp`.
- Never modify anything under `C:\Users\jason\Desktop\LLM Projects\Smart Context\`. Only call `tools\claude-sc.ps1`.
- Never load a model into Ollama (`:11434`). Local model only via `http://localhost:4700/coder/v1/...` falling back to `http://127.0.0.1:11436/v1/...`; start it with `C:\Users\jason\Desktop\LLM Projects\Razzmatazz\tools\start_coder_server.ps1`.
- No tool call blocks longer than its `wait_seconds` (default 45, hard cap 100).
- Nothing retries a paid call automatically.
- Data dir: `%USERPROFILE%\.ensemble` (override with env `ENSEMBLE_HOME`, used by tests). Log: `<home>\calls.jsonl`; raw outputs: `<home>\jobs\<job_id>\`; locks: `<home>\locks\`.
- Per-agent run timeouts: local 30 min, others 20 min. Queue-wait cap 30 min, then status `skipped`.
- Concurrency: claude 2, codex 2, deepseek 4, local-agent + local-chat share one machine-wide slot.
- One `edit` job per `cwd` machine-wide; `readonly` jobs never lock.
- Secret filter for `files` sent to chat agents: must resolve under `cwd`; refuse `.env*`, `*.pem`, `*.key`, `id_*`, `credentials*`, and anything under `.ssh`, `.aws`, `.git`.
- `ENSEMBLE_DEPTH`: 0 at top. Depth ≥1 refuses `orchestrate`; depth ≥2 refuses every job-creating tool.
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Windows quoting: multi-line prompts with quotes, `$`, backticks and non-ASCII must reach each CLI intact. Pass prompts by stdin or temp file, never as a command-line argument. Test in Task 5 (`prompt survives special characters`).
2. A killed or timed-out job must not leave a child process running. Test in Task 2 (`killTree kills grandchildren`) and Task 3 (`shutdown kills running jobs`).
3. Stale lockfiles after a crash must not block forever. A lock whose owning pid is dead is taken over. Test in Task 2 (`stale lock is reclaimed`).
4. The local server being down on first call: the job starts it, and the startup time is counted as queue time. Test in Task 4 (`local chat starts server when down`) with a fake start script.
5. `DEEPSEEK_API_KEY` missing from the process env but set at user level. Read it with `reg query HKCU\Environment /v DEEPSEEK_API_KEY` as a fallback. When it is missing in both, the job fails with a clear error, not a 401 dump. Test in Task 4 (`deepseek without key fails clearly`).

---

### Task 1: Repo, config, paths, log

**Files:**
- Create: `package.json`, `.gitignore`, `README.md`, `agents.json`, `config.json`, `src/config.js`, `src/paths.js`, `src/log.js`
- Move in: `docs/superpowers/specs/2026-12-10-ensemble-mcp-design.md`, `docs/superpowers/plans/2026-12-10-ensemble-mcp.md` (from ollama-dashboard; delete them there after copying)
- Test: `test/paths.test.js`, `test/log.test.js`

**Interfaces:**
- Produces:
  - `loadConfig() -> {agents: Record<id, AgentDef>, defaultOrchestrator: string, prices: Record<model,{in,out}>, timeouts: {...}}`. `AgentDef = {id, kind:'agent'|'chat', adapter:'claude'|'codex'|'chat', group:string, concurrency:number, model?:string, baseUrls?:string[], exe?:string, profile?:string, hostsMcp:boolean}`. Env `ENSEMBLE_AGENTS_FILE` overrides `agents.json`.
  - `ensembleHome() -> string`, `jobDir(jobId) -> string` (created on demand)
  - `checkSendable(cwd, file) -> {ok:true, abs} | {ok:false, reason}`
  - `appendEvent(evt: object) -> void` (adds `ts`), `readEvents({since?, agent?}) -> object[]`

- [ ] **Step 1:** `git init` in the project folder, `npm init`. Set `"type":"module"` and the `"test": "node --test"` script, and install `@modelcontextprotocol/sdk` and `zod`. Copy the spec and plan in. Then create the repo with `gh repo create tacomaboy/ensemble-mcp --private --source . --push` after the first commit (Step 7).
- [ ] **Step 2:** `agents.json` with the six agents from the spec's agent table, minus `antigravity`. `claude` has `hostsMcp:true` and default model `sonnet`; `codex` has `hostsMcp:true`. `local-agent` uses adapter `codex` with profile `local` and group `local`. `local-chat` uses adapter `chat` with group `local` and baseUrls `["http://localhost:4700/coder/v1","http://127.0.0.1:11436/v1"]`. `deepseek` uses adapter `chat` with baseUrls `["https://api.deepseek.com/v1"]`; look up the current model ids and prices from DeepSeek's docs. `config.json` has `default_orchestrator: "claude"` and `prices`.
- [ ] **Step 3: Write failing tests.** `checkSendable` passes for `src/a.js` and rejects `.env`, `.env.local`, `keys/id_rsa`, `.ssh/config`, `.git/config`, `server.pem`, and `../outside.txt`, each with a reason. `appendEvent` then `readEvents` round-trips two events, and `readEvents({agent:'codex'})` filters (use a temp dir via `ENSEMBLE_HOME`).
- [ ] **Step 4:** Run `npm test`. Expected: FAIL (modules missing).
- [ ] **Step 5:** Implement `src/paths.js`, `src/log.js` and `src/config.js`.
- [ ] **Step 6:** Run `npm test`. Expected: PASS.
- [ ] **Step 7:** Commit with the message `chore: scaffold ensemble-mcp with config, paths and log`, then run the `gh repo create` from Step 1.

### Task 2: Processes and locks

**Files:** Create `src/proc.js` and `src/locks.js`. Tests: `test/proc.test.js`, `test/locks.test.js`, plus `test/fixtures/spawner.js` (a fake that spawns a sleeping grandchild and prints its pid).

**Interfaces:**
- Produces:
  - `runProcess({exe, args, cwd, env, stdinText, timeoutMs, signal}) -> Promise<{code, stdout, stderr, timedOut, killed}>`. Use `spawn` with `windowsHide`. When the exe ends in `.ps1`, run it via `powershell -NoProfile -ExecutionPolicy Bypass -File`.
  - `killTree(pid) -> Promise<void>` via `taskkill /PID <pid> /T /F`.
  - `acquireLock(name, {waitMs, signal}) -> Promise<release: () => void>`. Lock file `<home>/locks/<name>.lock` is created with `wx` and holds the pid. If the pid recorded in an existing lock is dead (`process.kill(pid,0)` throws), the lock is taken over. Polls every 500 ms and rejects with `LockTimeout` after `waitMs`.

- [ ] **Step 1: Write failing tests.**
  - `runProcess echoes stdin`
  - `timeout sets timedOut and kills`
  - `killTree kills grandchildren`: after killTree, the grandchild pid no longer exists
  - `second acquire waits until release`
  - `stale lock is reclaimed`: a lock file holding pid 999999 is acquired at once
  - `LockTimeout after waitMs`
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat: process runner with tree kill, file locks`.

### Task 3: JobManager

**Files:** Create `src/jobs.js`. Test: `test/jobs.test.js`.

**Interfaces:**
- Consumes: `acquireLock` and `killTree` (Task 2), `appendEvent` and `jobDir` (Task 1).
- Produces: `class JobManager`
  - `constructor({config, orchestrator, parentJobId})`
  - `submit({tool, agent, mode, role, cwd, task, model, prepare?, run}) -> Job`. `prepare(ctx)` (optional, e.g. `ensureCoderServer`) runs after locks are held but before the run timeout starts, so it counts as queue time. `run(ctx) -> Promise<Result>`, where `ctx = {signal, jobId, dir, onPid(pid)}` and `Result = {text, model?, changedFiles?, tokensIn?, tokensOut?, costUsd?, billing, notes?}`.
  - `wait(jobId, seconds) -> Promise<JobView>`, capped at 100. `JobView = {job_id, status:'queued'|'running'|'done'|'failed'|'timed_out'|'skipped'|'killed'|'cancelled', agent, model, elapsed_ms, result?, error?}`.
  - `cancel(jobId)`, `list() -> JobView[]`, `shutdown() -> Promise<void>`
  - Locks: the concurrency slot is the machine-wide lock `group-<group>-<n>` for `n` in `0..concurrency-1` (acquire any free one). Edit jobs also take the lock `cwd-<sha1(lowercased abs cwd)>`. Both lock waits count toward the 30-min queue cap. The run timeout starts once the locks are held.
  - Logs a `start`, a `finish` or `skipped`, and a `verdict` event per the spec's field list, including `orchestrator` and `parent_job_id`. Writes `result.text` to `<jobDir>/output.txt`.

- [ ] **Step 1: Write failing tests** (fake `run` functions, short timeouts injected through config):
  - `fast job returns done within wait`
  - `slow job returns running then done`
  - `group concurrency 1 serialises`
  - `two edit jobs same cwd serialise, readonly does not`
  - `run timeout gives timed_out`
  - `queue cap gives skipped`
  - `cancel kills`
  - `shutdown kills running jobs`: a pid reported via `onPid` is gone afterwards
  - `log has start and finish with orchestrator`
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `src/jobs.js`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat: job manager with queues, locks, timeouts, logging`.

### Task 4: Chat adapter (DeepSeek, local-chat)

**Files:** Create `src/adapters/chat.js` and `src/adapters/coderServer.js`. Test: `test/chat.test.js`, which uses a fake OpenAI-compatible server on a random port via `node:http`.

**Interfaces:**
- Consumes: `checkSendable` (Task 1), `runProcess` (Task 2).
- Produces:
  - `chatRun(agentDef, {task, files, cwd, rolePrompt, model}, ctx) -> Promise<Result>`. Tries each `baseUrl` in order, moving on only on connection refused. Inlines files as fenced blocks with their paths. Sends `temperature: 0`. Reads `choices[0].message.content` and `usage`. For DeepSeek, `costUsd` comes from the `prices` table and `billing` is `'api'`; for local, `costUsd` is 0 and `billing` is `'local'`.
  - `getDeepseekKey() -> string|null`: reads the env var first, then falls back to `reg query HKCU\Environment /v DEEPSEEK_API_KEY`.
  - `ensureCoderServer(signal) -> Promise<void>`: checks `GET http://127.0.0.1:11436/health` for `status:"ok"`. If it isn't up, runs the start script (path from config, so tests can swap in a fake) and polls health for up to 10 min.

- [ ] **Step 1: Write failing tests.**
  - `chat returns content and tokens`
  - `falls back to second baseUrl on refused`
  - `rejects secret file before sending`: the fake server receives no request
  - `deepseek without key fails clearly`: error message contains `DEEPSEEK_API_KEY`
  - `local chat starts server when down`: the fake start script flips the fake health to ok
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement both modules.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat: chat adapter for DeepSeek and local model`.

### Task 5: Agent adapters (codex, local-agent, claude) and changed files

**Files:** Create `src/adapters/codex.js`, `src/adapters/claude.js` and `src/git.js`. Tests: `test/agents.test.js` and `test/fixtures/fake-codex.js` / `fake-claude-sc.ps1` (they echo argv and stdin into a file, then print the expected output shape).

**Interfaces:**
- Consumes: `runProcess` (Task 2) and `ensureCoderServer` (Task 4).
- Produces:
  - `gitSnapshot(cwd) -> Promise<Map<path,status>|null>`; `changedBetween(a, b) -> string[]`.
  - `codexRun(agentDef, {task, cwd, mode, model, effort, rolePrompt, depth}, ctx) -> Promise<Result>`
  - `claudeRun(agentDef, {task, cwd, mode, model, effort, rolePrompt, depth}, ctx) -> Promise<Result>`
  - Both set `ENSEMBLE_DEPTH=depth+1` in the child env, and both report the child pid via `ctx.onPid`.

- [ ] **Step 1: Verify the real flags before writing anything.** Run `"%USERPROFILE%\.codex\.sandbox-bin\codex.exe" exec --help`. Confirm the names of the sandbox flag (`read-only` / `workspace-write`), the working-dir flag, `--json`, the output-last-message file flag, `--skip-git-repo-check`, `--profile`, `-m`, `-c key=value`, and how a prompt is read from stdin. Record the confirmed flags in a comment at the top of `codex.js`. For claude: `claude-sc.ps1` takes `-Tier`, `-PromptFile`, `-WorkDir`, `-PermissionMode` and `-Effort` and prints the answer, followed by a `[claude-sc] ...cost_usd=...` line. It exits 3 when Smart Context is down, 4 when the CLI is missing or signed out, and 5 when the run fails.
- [ ] **Step 2:** Settle how depth reaches a nested Ensemble. Claude Code passes its env to stdio MCP servers, so the env var is enough. For Codex, pass `-c mcp_servers.ensemble.env.ENSEMBLE_DEPTH="<n>"`, since Codex filters env for MCP servers. Confirm against `codex exec --help` / the docs, and note the result in `codex.js`.
- [ ] **Step 3: Write failing tests** against the fakes:
  - `codex edit passes workspace-write and cwd`, `codex readonly passes read-only`
  - `local-agent passes --profile local and uses ensureCoderServer as prepare`
  - `prompt survives special characters` (quotes, `$x`, backticks, newlines, "é漢")
  - `claude maps readonly to -PermissionMode plan and tier from model`
  - `claude exit 3 fails with Smart Context down message`
  - `claude parses cost_usd`
  - `changedFiles lists files the fake edited` (temp git repo)
  - `child env has ENSEMBLE_DEPTH+1`
- [ ] **Step 4:** Run `npm test`. Expected: FAIL.
- [ ] **Step 5:** Implement. Prompts go through a temp file in `ctx.dir`: for Codex, pipe the file to stdin; for claude, pass it as `-PromptFile`. Role prompts are prepended to the task.
- [ ] **Step 6:** Run `npm test`. Expected: PASS.
- [ ] **Step 7:** Commit with the message `feat: codex, local-agent and claude adapters`.

### Task 6: MCP server and core tools

**Files:** Create `src/index.js` and `src/tools/core.js` (delegate, job, jobs, verdict, stats, guide). Also create `routing.md` and `prompts/roles/{implementer,reviewer,planner,consultant,orchestrator}.md`. Test: `test/server.test.js`, which spawns the server through the SDK `Client` + `StdioClientTransport`, with `ENSEMBLE_HOME` set to a temp dir and `ENSEMBLE_AGENTS_FILE` pointing at the fake agents.

**Interfaces:**
- Consumes: everything above.
- Produces: the tool names and zod schemas exactly as in the spec's Tools section (`delegate`, `job`, `jobs`, `verdict`, `stats`, `guide`).
  - Server `instructions` = the contents of `routing.md`. `guide` returns the same text, plus `default_orchestrator` and the client name.
  - The orchestrator name comes from `server.getClientVersion()?.name`. The depth comes from `ENSEMBLE_DEPTH`.
  - `stats` groups the log by agent+model: calls, done%, accepted%, median duration, token sums and cost sum.
  - Process `SIGINT`/`SIGTERM`/stdin close → `jobs.shutdown()`.

- [ ] **Step 1: Write failing tests:**
  - `lists all tools`
  - `delegate to fake chat returns done`
  - `delegate long job returns job_id, job result later`
  - `verdict then stats shows accepted rate`
  - `depth 2 refuses delegate`
  - `guide includes routing text`
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement. Write `routing.md` from the spec's "Routing guidance" section and the hand-off rule from "Swappable orchestrator". The role prompts are short: what the role does, its output format (reviewers return findings as `severity | file:line | issue | fix`), and "record nothing, do only the task".
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat: MCP server with delegate, job, jobs, verdict, stats, guide`.

### Task 7: consult, council, review

**Files:** Create `src/tools/multi.js`. Test: `test/multi.test.js`.

**Interfaces:**
- Consumes: `JobManager.submit` (Task 3) and the adapters through the same dispatcher `delegate` uses. Export that dispatcher from `src/tools/core.js` as `startAgentJob(params) -> Job`.
- Produces: the tools `consult`, `council` and `review`, each a parent job whose `result.text` is a markdown section per agent (`### <agent> (<model>)`), with failures labelled `### <agent>: <status>: <error>`. Every child is forced to `readonly`.
  - `council` round 2 prompt: the question plus the other answers labelled `Answer A/B/...` (no agent names), asking for "final position: agree/disagree with each, and your answer". Round 2 runs only if at least 2 agents answered round 1. A tally line counts final positions.
  - `review` target: `working` → `git diff`, `staged` → `git diff --staged`, `a..b` → `git diff a..b`, and an array → file contents (via `checkSendable` for chat agents).

- [ ] **Step 1: Write failing tests:**
  - `consult runs agents in parallel and labels them`
  - `consult partial failure is labelled, others returned`
  - `council round 2 hides agent names`
  - `council skips round 2 with one answer`
  - `review working diff reaches reviewers`
  - `review forces readonly`
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `feat: consult, council and review tools`.

### Task 8: orchestrate, registration, smoke tests

**Files:** Modify `src/tools/core.js` (add `orchestrate`) and `README.md`. Test: add cases to `test/server.test.js`.

**Interfaces:**
- Consumes: `startAgentJob` (Task 7).
- Produces: the tool `orchestrate {agent='<default_orchestrator unless that is the caller, else codex>', goal, cwd, wait_seconds?}`. It refuses agents with `hostsMcp:false` and refuses at depth ≥1. It runs `edit` mode with the `orchestrator` role plus `routing.md`.

- [ ] **Step 1: Write failing tests:** `orchestrate refuses deepseek`, `orchestrate refuses at depth 1`, `orchestrate starts codex job with orchestrator role`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5: Register.**
  - Claude Code: `claude mcp add --scope user ensemble -- node "C:\Users\jason\Desktop\LLM Projects\ensemble-mcp\src\index.js"`.
  - Codex: append an `[mcp_servers.ensemble]` block (`command = "node"`, `args = [<path>]`, and `env_vars = ["DEEPSEEK_API_KEY"]`) to `~/.codex/config.toml`. Back up the file first and change nothing else in it.
  - Add one line to `~/.claude/CLAUDE.md`'s tiering section: "Multi-model work goes through the `ensemble` MCP server; its `guide` tool holds the routing rules."
- [ ] **Step 6: Run the smoke tests by hand** from a fresh Claude Code session. Use `delegate` to send one tiny real task to each agent (`deepseek`, `local-chat`, `local-agent`, `codex`, and `claude` with model sonnet), each with `cwd` set to a scratch git repo. Then run one `consult` with 3 agents and one `orchestrate` to codex, where the goal makes it call `consult`. Expected: each job ends `done`, and `stats` shows all of them along with the orchestrator names.
- [ ] **Step 7:** Write the README: what it is, how to install and register, the tools, and where the logs live. Commit with the message `feat: orchestrate tool, registration and docs`, then `git push`.
