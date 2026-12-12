// Claude adapter: runs Claude Code as a CLI subagent through Smart Context's wrapper claude-sc.ps1
// (-Tier -PromptFile -WorkDir -PermissionMode -Effort). Exit 3 = Smart Context down,
// 4 = CLI missing / signed out, 5 = run failed. Depth reaches a nested Ensemble through the env
// (claude-sc only strips CLAUDE_* variables, Claude Code passes its env to stdio MCP servers).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../proc.js';
import { gitSnapshot, changedBetween } from '../git.js';

const DEFAULT_SC = 'C:\\Users\\jason\\Desktop\\LLM Projects\\Smart Context\\tools\\claude-sc.ps1';
const TIERS = ['haiku', 'sonnet', 'opus', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export function prepareFor() {
  return null;
}

export function tierFor(agentDef, model) {
  for (const cand of [model, agentDef?.model]) {
    const t = TIERS.find((x) => String(cand ?? '').toLowerCase().includes(x));
    if (t) return t;
  }
  return 'sonnet';
}

const SC_LINE = /^\[claude-sc\] tier=.*$/gm;

export function parseClaudeOutput(stdout) {
  // Use the LAST such line: the wrapper prints it at the end; an answer might quote one earlier.
  const all = [...stdout.matchAll(SC_LINE)];
  const m = all.length ? all[all.length - 1] : null;
  let costUsd;
  if (m) {
    const c = m[0].match(/cost_usd=([\d.]+)/);
    if (c) costUsd = Number(c[1]);
  }
  const text = m ? (stdout.slice(0, m.index) + stdout.slice(m.index + m[0].length)) : stdout;
  return { text: text.trim(), costUsd };
}

export async function claudeRun(agentDef, { task, cwd, mode = 'readonly', model, effort, rolePrompt, depth = 0 } = {}, ctx = {}) {
  const dir = ctx.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-claude-'));
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, 'prompt.md');
  fs.writeFileSync(promptFile, rolePrompt ? `${rolePrompt}\n\n${task}` : task, 'utf8');

  const tier = tierFor(agentDef, model);
  const args = [...(agentDef.exeArgs ?? []),
    '-Tier', tier, '-PromptFile', promptFile, '-WorkDir', cwd,
    '-PermissionMode', mode === 'edit' ? 'acceptEdits' : 'plan'];
  if (effort && EFFORTS.includes(effort)) args.push('-Effort', effort);

  const before = mode === 'edit' ? await gitSnapshot(cwd) : null;
  const r = await runProcess({
    exe: agentDef.exe ?? process.env.ENSEMBLE_CLAUDE_SC ?? DEFAULT_SC,
    args, cwd, signal: ctx.signal, onPid: ctx.onPid,
    env: { ENSEMBLE_DEPTH: String(depth + 1), ...(ctx.jobId ? { ENSEMBLE_PARENT_JOB: ctx.jobId } : {}) },
  });
  if (r.killed || r.timedOut) throw new Error(`${agentDef.id} was ${r.timedOut ? 'timed out' : 'cancelled'}`);
  const detail = (r.stdout || r.stderr).trim().slice(-1000);
  if (r.code === 3) throw new Error(`Smart Context is down (claude-sc exit 3): ${detail}`);
  if (r.code === 4) throw new Error(`Claude CLI is missing or not signed in (claude-sc exit 4): ${detail}`);
  if (r.code === 5) throw new Error(`Claude run failed (claude-sc exit 5): ${detail}`);
  if (r.code !== 0) throw new Error(`claude-sc exited with code ${r.code}: ${detail}`);

  const { text, costUsd } = parseClaudeOutput(r.stdout);
  const changedFiles = before ? changedBetween(before, await gitSnapshot(cwd)) : undefined;
  return { text, model: tier, changedFiles, costUsd: costUsd ?? 0, billing: 'subscription' };
}
