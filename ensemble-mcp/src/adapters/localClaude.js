// Local Claude adapter: runs Claude Code CLI directly against the local llama-server's
// Anthropic Messages API (http://127.0.0.1:11436), bypassing Smart Context / Anthropic.
// Uses --safe-mode + a concise --system-prompt so CPU prompt ingestion stays fast,
// --strict-mcp-config with an empty config so it spawns no MCP servers, and
// --no-session-persistence so headless runs leave no session files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../proc.js';
import { gitSnapshot, changedBetween } from '../git.js';
import { ensureCoderServer } from './coderServer.js';

const LOCAL_SYSTEM_PROMPT =
  'You are a concise local coding agent. Complete the task directly using your file and shell tools.';
const STRIP_ENV_RE = /^(CLAUDE_CODE_|CLAUDE_AGENT_SDK_|CLAUDE_PREVIEW_)|^(CLAUDECODE|CLAUDE_PID|ANTHROPIC_API_KEY)$/i;

/** Prepare hook for the dispatcher: the local group needs the llama-server running. */
export function prepareFor(agentDef) {
  if (agentDef?.group === 'local') return (ctx) => ensureCoderServer(ctx?.signal);
  return null;
}

/** Locate the Claude Code CLI binary: ENSEMBLE_LOCAL_CLAUDE_EXE, else global npm install, else PATH. */
export function defaultLocalClaudeExe({ env = process.env } = {}) {
  if (env.ENSEMBLE_LOCAL_CLAUDE_EXE) return env.ENSEMBLE_LOCAL_CLAUDE_EXE;
  const appData = env.APPDATA || '';
  if (appData) {
    const candidate = path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'claude';
}

/** Parse `--output-format json` output from Claude Code, falling back to plain text. */
export function parseLocalClaudeOutput(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return { text: '' };
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { text: raw };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { text: raw };
  }
  if (data.is_error) {
    const msg = data.result || data.error || 'Claude Code returned an error';
    throw new Error(String(msg));
  }
  const u = data.usage;
  const hasIn = u && (
    u.input_tokens !== undefined ||
    u.cache_read_input_tokens !== undefined ||
    u.cache_creation_input_tokens !== undefined
  );
  const tokensIn = hasIn
    ? Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0)
    : undefined;
  const tokensOut = u && u.output_tokens !== undefined ? Number(u.output_tokens) : undefined;
  return {
    text: String(data.result ?? '').trim(),
    tokensIn,
    tokensOut,
  };
}

export async function localClaudeRun(agentDef, { task, cwd, mode = 'readonly', model, rolePrompt, depth = 0 } = {}, ctx = {}) {
  const dir = ctx.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-local-claude-'));
  fs.mkdirSync(dir, { recursive: true });

  const baseUrl = agentDef.baseUrls?.[0] ?? 'http://127.0.0.1:11436';
  const useModel = model || agentDef.model || 'qwen3-coder-next:latest';

  const settingsFile = path.join(dir, 'claude-local-settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'local',
      ANTHROPIC_MODEL: useModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: useModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: useModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: useModel,
      ANTHROPIC_SMALL_FAST_MODEL: useModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      API_TIMEOUT_MS: '1800000',
    },
  }), 'utf8');

  const mcpFile = path.join(dir, 'mcp-empty.json');
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {} }), 'utf8');

  const exe = agentDef.exe ?? defaultLocalClaudeExe();
  const args = [
    ...(agentDef.exeArgs ?? []),
    '-p',
    '--settings', settingsFile,
    '--model', useModel,
    '--permission-mode', mode === 'edit' ? 'acceptEdits' : 'plan',
    '--permission-prompts', 'none',
    '--strict-mcp-config',
    '--mcp-config', mcpFile,
    '--no-session-persistence',
    '--output-format', 'json',
    '--safe-mode',
    '--system-prompt', LOCAL_SYSTEM_PROMPT,
  ];

  const env = {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: 'local',
    ENSEMBLE_DEPTH: String(depth + 1),
    ...(ctx.jobId ? { ENSEMBLE_PARENT_JOB: ctx.jobId } : {}),
  };
  for (const k of Object.keys(process.env)) {
    if (STRIP_ENV_RE.test(k)) env[k] = undefined;
  }

  const stdinText = rolePrompt ? `${rolePrompt}\n\n${task}` : task;
  const before = mode === 'edit' ? await gitSnapshot(cwd) : null;
  const r = await runProcess({
    exe, args, cwd, stdinText, signal: ctx.signal, onPid: ctx.onPid, env,
  });
  if (r.killed || r.timedOut) throw new Error(`${agentDef.id} was ${r.timedOut ? 'timed out' : 'cancelled'}`);
  if (r.code !== 0) {
    let errText = '';
    try {
      parseLocalClaudeOutput(r.stdout);
    } catch (e) {
      errText = e.message;
    }
    const detail = (errText || r.stderr || r.stdout).trim().slice(-1000);
    throw new Error(`${agentDef.id} exited with code ${r.code}: ${detail}`);
  }

  const { text, tokensIn, tokensOut } = parseLocalClaudeOutput(r.stdout);
  const changedFiles = before ? changedBetween(before, await gitSnapshot(cwd)) : undefined;
  return {
    text,
    model: useModel,
    changedFiles,
    tokensIn,
    tokensOut,
    costUsd: 0,
    billing: 'local',
  };
}
