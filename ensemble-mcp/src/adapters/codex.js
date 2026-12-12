// Codex adapter: runs `codex exec` as a job. Also serves local-agent (same exe, `--profile local`).
//
// Flags confirmed with `codex.exe exec --help` (2026-12-10):
//   -s/--sandbox read-only|workspace-write|danger-full-access   sandbox policy
//   -C/--cd <DIR>                working root
//   --skip-git-repo-check        allow non-git directories
//   -p/--profile <NAME>          layers $CODEX_HOME/<NAME>.config.toml (local -> ~/.codex/local.config.toml)
//   -m/--model <MODEL>           model
//   -c/--config key=value        TOML-parsed override (used for reasoning effort)
//   -o/--output-last-message <FILE>  final agent message is written to FILE
//   --json                       JSONL events on stdout (not used; the -o file is the answer)
//   [PROMPT] / `-`               with no prompt (or `-`), the prompt is read from stdin; we pipe it
//                                on stdin so quotes, $, backticks, newlines and unicode survive.
// Depth: ENSEMBLE_DEPTH and ENSEMBLE_PARENT_JOB are set in the child process env only. We must not pass
// `-c mcp_servers.ensemble.*` overrides: when Ensemble is not registered in ~/.codex/config.toml they
// create an invalid partial server and Codex fails at startup. Codex forwards them to a nested Ensemble
// via `env_vars` in the user's registration (see README).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../proc.js';
import { gitSnapshot, changedBetween } from '../git.js';
import { ensureCoderServer } from './coderServer.js';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Ask Windows for the Codex desktop app's install folder (it changes with every app update). */
export async function resolveCodexAppLocation() {
  try {
    const r = await runProcess({
      exe: 'powershell',
      args: ['-NoProfile', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'],
      timeoutMs: 15000,
    });
    return (r.stdout ?? '').trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

let cachedAppExe; // undefined = not resolved yet; null = resolved, none found

/**
 * Codex exe: ENSEMBLE_CODEX_EXE, else the desktop app's current CLI (<InstallLocation>\app\resources\codex.exe),
 * else the stale ~/.codex/.sandbox-bin copy. `resolver` is injectable for tests (skips the process-level cache).
 */
export async function defaultCodexExe({ resolver = resolveCodexAppLocation, env = process.env } = {}) {
  if (env.ENSEMBLE_CODEX_EXE) return env.ENSEMBLE_CODEX_EXE;
  const useCache = resolver === resolveCodexAppLocation;
  if (!useCache || cachedAppExe === undefined) {
    let found = null;
    const loc = await resolver();
    if (loc) {
      const candidate = path.join(loc, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) found = candidate;
    }
    if (useCache) cachedAppExe = found;
    else if (found) return found;
    else return path.join(os.homedir(), '.codex', '.sandbox-bin', 'codex.exe');
  }
  return cachedAppExe ?? path.join(os.homedir(), '.codex', '.sandbox-bin', 'codex.exe');
}

/** Prepare hook for the dispatcher: the local-agent group needs the llama-server running. */
export function prepareFor(agentDef) {
  if (agentDef?.group === 'local') return (ctx) => ensureCoderServer(ctx?.signal);
  return null;
}

export function buildCodexArgs(agentDef, { cwd, mode, model, effort, depth = 0, parentJobId }, lastMessageFile) {
  if (effort && !EFFORTS.includes(effort)) {
    throw new Error(`Invalid effort "${effort}"; expected one of: ${EFFORTS.join(', ')}`);
  }
  const args = ['exec', '--skip-git-repo-check',
    '-s', mode === 'edit' ? 'workspace-write' : 'read-only',
    '-C', cwd,
    '-o', lastMessageFile];
  if (agentDef.profile) args.push('-p', agentDef.profile);
  const useModel = model || agentDef.model;
  if (useModel) args.push('-m', useModel);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push('-'); // prompt from stdin
  return args;
}

export async function codexRun(agentDef, { task, cwd, mode = 'readonly', model, effort, rolePrompt, depth = 0 } = {}, ctx = {}) {
  const dir = ctx.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-codex-'));
  fs.mkdirSync(dir, { recursive: true });
  const lastMessageFile = path.join(dir, 'last-message.txt');
  const exe = agentDef.exe ?? await defaultCodexExe();
  const args = [...(agentDef.exeArgs ?? []), ...buildCodexArgs(agentDef, { cwd, mode, model, effort, depth, parentJobId: ctx.jobId }, lastMessageFile)];
  const stdinText = rolePrompt ? `${rolePrompt}\n\n${task}` : task;
  const isLocal = agentDef.group === 'local';

  const before = mode === 'edit' ? await gitSnapshot(cwd) : null;
  const r = await runProcess({
    exe, args, cwd, stdinText, signal: ctx.signal, onPid: ctx.onPid,
    env: { ENSEMBLE_DEPTH: String(depth + 1), ...(ctx.jobId ? { ENSEMBLE_PARENT_JOB: ctx.jobId } : {}) },
  });
  if (r.killed || r.timedOut) throw new Error(`${agentDef.id} was ${r.timedOut ? 'timed out' : 'cancelled'}`);
  if (r.code !== 0) {
    throw new Error(`${agentDef.id} exited with code ${r.code}: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
  }
  let text = '';
  try { text = fs.readFileSync(lastMessageFile, 'utf8'); } catch { /* fall back to stdout */ }
  if (!text.trim()) text = r.stdout;

  const changedFiles = before ? changedBetween(before, await gitSnapshot(cwd)) : undefined;
  return {
    text: text.trim(),
    model: model || agentDef.model,
    changedFiles,
    costUsd: 0,
    billing: isLocal ? 'local' : 'subscription',
  };
}
