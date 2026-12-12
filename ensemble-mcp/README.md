# ensemble-mcp

A local stdio MCP server that lets one AI client (Claude Code, Codex) hand work to several agents: Claude, Codex, a local Qwen coder, and DeepSeek. It queues and limits jobs, logs every call, and records whether results were accepted so routing can be tuned from data.

## Install

From the Smart Context repo root:

```
cd ensemble-mcp
npm install
npm test
```

Requires Node 24.

## Register it

Claude Code:

```
claude mcp add --scope user ensemble -- node "<smart-context>/ensemble-mcp/src/index.js"
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.ensemble]
default_tools_approval_mode = "approve"
command = "node"
args = ["<smart-context>/ensemble-mcp/src/index.js"]
env_vars = ["DEEPSEEK_API_KEY", "ENSEMBLE_DEPTH", "ENSEMBLE_PARENT_JOB"]
```

Codex forwards only listed variables to MCP servers, which is how nesting depth and parent job reach a nested Ensemble. `default_tools_approval_mode = "approve"` allows headless `orchestrate` runs (`codex exec`) to call Ensemble tools without an interactive prompt.

Antigravity (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "ensemble": {
      "command": "node",
      "args": ["<smart-context>/ensemble-mcp/src/index.js"]
    }
  }
}
```

Phase 2 will add `antigravity` as a delegated worker agent (`agy.exe -p`); it is not built yet.

## Tools

| Tool | What it does |
|---|---|
| `delegate` | Hand a task to one agent. Returns the result if done within `wait_seconds` (default 45, max 100), else a `job_id`. |
| `job` | Status, result (waits) or cancel for a job. |
| `jobs` | List this session's running and recent jobs. |
| `verdict` | Record whether a result was accepted (`true`, `false`, `"partial"`). Feeds `stats`. |
| `stats` | Per agent and model: calls, done %, accepted %, median duration, tokens, cost. |
| `guide` | The routing rules (`routing.md`) plus the active tuning policy and orchestrator settings. |
| `route` | Recommend agent(s) and tool for a task using cooldowns, edit rules, local slot busy state, stats, and optional `local-chat` classification. |
| `consult` | Ask the same question to several agents in parallel (all read-only); answers come back labelled by agent and model. |
| `council` | Consult several agents, then show each the others' anonymised answers for a final position; returns all positions plus a tally. |
| `review` | Send a git diff (`working`, `staged`, `<a>..<b>`) or a list of files to several reviewer agents. `working` covers tracked changes only: untracked files are excluded. |
| `orchestrate` | Hand a whole goal to another agent that becomes the orchestrator, with Ensemble available as its own MCP server. |

`orchestrate` runs in `edit` mode with the `orchestrator` role plus `routing.md`. The default agent is `default_orchestrator` from `config.json`, unless that is the calling client, in which case it is `codex` (or `claude` if the caller is Codex). Agents that cannot host MCP servers are refused, and so is any call at nesting depth 1 or more.

## Agents

Defined in `agents.json` (override the file with `ENSEMBLE_AGENTS_FILE`).

| Id | Kind | Backend | Hosts MCP |
|---|---|---|---|
| `claude` | agent | Claude Code CLI, via `claude-sc.ps1` (Smart Context) | yes |
| `codex` | agent | Codex CLI, using Codex's own config for Smart Context | yes |
| `local-agent` | agent | Local qwen3-coder-next via Claude Code CLI against `http://127.0.0.1:11436` | no |
| `deepseek` | chat | DeepSeek API (`DEEPSEEK_API_KEY`) | no |
| `local-chat` | chat | Local qwen3-coder-next server | no |

Chat agents are advisory only (read-only). Claude jobs run through Smart Context's `claude-sc.ps1`; Codex jobs use whatever Smart Context provider settings are in `~/.codex/config.toml`, which this server never edits. `local-agent` uses `ENSEMBLE_LOCAL_CLAUDE_EXE` if set, otherwise `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`.

The Codex executable is `ENSEMBLE_CODEX_EXE` if set. Otherwise it is the Codex desktop app's current CLI, `<InstallLocation>\app\resources\codex.exe`, where the install location comes from `(Get-AppxPackage -Name OpenAI.Codex).InstallLocation` (looked up once per process, since it changes with every app update). If neither is found it falls back to the older `~/.codex/.sandbox-bin/codex.exe`, which can be stale and fail to start its command runner.

## Logs and data

Runtime data lives in `%USERPROFILE%\.ensemble` (override with `ENSEMBLE_HOME`):

- `calls.jsonl`: append-only log of every job event (start, finish, verdict).
- `jobs\<id>\`: raw output of each job.
- `tuning.json`: persisted routing preset, dial (`quality_bias`), agent availability/cooldowns, task profile biases, and escalation/classifier settings (editable from the LLM dashboard's Tuning tab).

## Config

- `agents.json`: agent definitions.
- `config.json`: `default_orchestrator`, DeepSeek price table, timeouts.
- `routing.md`: routing guidance, sent as the server's MCP instructions and returned by `guide`. Edit it to change the rules for every client.

## Development

`npm test` runs `node --test` with a temp `ENSEMBLE_HOME`, so the real home directory is never touched.
