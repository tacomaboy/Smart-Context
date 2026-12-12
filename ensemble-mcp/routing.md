# Ensemble routing guide

Ensemble lets you hand work to other models and record how it went. You choose the agent for each call; the server does not choose for you.

## Agents

| Agent | Kind | Use it for |
|---|---|---|
| `local-agent` | edits files | Routine code: small edits, boilerplate, tests, docs. Free but slow (minutes per call, one at a time). |
| `local-chat` | advice only | Free quick text or code answers. Slow, one at a time. |
| `codex` | edits files | Heavy building, 3D/model work, big implementation jobs. Uses the ChatGPT subscription. |
| `claude` | edits files | Hard reasoning and tricky changes. `model` = `sonnet` (default), `opus` or `fable`. |
| `deepseek` | advice only | Quick second opinions and cheap text. Pay-per-token, cheap. |

Image or Google-flavoured work goes to `antigravity` once it is available (phase 2).

## Rules of thumb

- Routine code goes to `local-agent` first. Escalate to `claude`/`codex` only if its result does not hold up.
- Hard reasoning goes to `claude` with `model: "opus"` or `"fable"`.
- Decisions and reviews worth diversifying: use `consult`, `council` or `review` with 3 or more agents from different providers, not several from one.
- Chat agents (`deepseek`, `local-chat`) never edit files; `files` you pass are inlined as context (secrets such as `.env*`, `*.pem`, `*.key` are refused). They ignore `mode` and `effort`.
- Reviews and consults are always `readonly`. Use `mode: "edit"` only when the agent should change files; one edit job runs per `cwd` at a time.
- Check every delegated result yourself (read the diff, run the tests) before accepting it. Then call `verdict` with `accepted: true | false | "partial"` so stats stay honest.
- Nothing retries a paid call for you. If a job fails, decide whether to try another agent.

## Long jobs

No tool call blocks longer than `wait_seconds` (default 45, maximum 100). If a job is not finished you get `{job_id, status: "running"}`. Carry on with other work, then call `job` with `action: "result"` (and a `wait_seconds`) to collect it, or `action: "cancel"` to stop it. `jobs` lists what is running.

## Who orchestrates

Any MCP client can orchestrate. The `guide` tool reports the current client and `default_orchestrator`. If you are not the default orchestrator and the request is a multi-step piece of work, hand it off with `orchestrate` (`{agent, goal, cwd}`) instead of doing it yourself, then wait for the job and report back. The user can override this per task ("let Codex orchestrate this").

An orchestrator cannot hand off again: at `ENSEMBLE_DEPTH` 1 `orchestrate` is refused, and at depth 2 every job-creating tool is refused. If a tool tells you the depth limit applies, do the work yourself.
