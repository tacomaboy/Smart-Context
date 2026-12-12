import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { codexRun, prepareFor as codexPrepare } from '../src/adapters/codex.js';
import { claudeRun, parseClaudeOutput, prepareFor as claudePrepare } from '../src/adapters/claude.js';
import { localClaudeRun, parseLocalClaudeOutput, defaultLocalClaudeExe, prepareFor as localClaudePrepare } from '../src/adapters/localClaude.js';
import { gitSnapshot, changedBetween } from '../src/git.js';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const codexDef = { id: 'codex', group: 'codex', model: 'gpt-x', exe: process.execPath, exeArgs: [path.join(fx, 'fake-codex.js')] };
const localDef = { id: 'local-agent', group: 'local', model: 'qwen3-coder-next', profile: 'local', exe: process.execPath, exeArgs: [path.join(fx, 'fake-codex.js')] };
const localClaudeDef = { id: 'local-agent', group: 'local', adapter: 'claude-local', model: 'qwen3-coder-next:latest', baseUrls: ['http://127.0.0.1:11436'], exe: process.execPath, exeArgs: [path.join(fx, 'fake-local-claude.js')] };
const claudeDef = { id: 'claude', group: 'claude', model: 'sonnet', exe: path.join(fx, 'fake-claude-sc.ps1') };

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ens-agents-')); }
async function withEnv(vars, fn) {
  const old = {};
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; process.env[k] = vars[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
  }
}
const rec = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const val = (argv, flag) => argv[argv.indexOf(flag) + 1];

test('codex edit passes workspace-write and cwd', async () => {
  const cwd = tmp(); const out = path.join(tmp(), 'rec.json');
  const pids = [];
  const r = await withEnv({ FAKE_OUT: out }, () => codexRun(codexDef, { task: 't', cwd, mode: 'edit', depth: 1 }, { dir: tmp(), onPid: (p) => pids.push(p) }));
  const { argv, depth } = rec(out);
  assert.equal(val(argv, '-s'), 'workspace-write');
  assert.equal(val(argv, '-C'), cwd);
  assert.equal(val(argv, '-m'), 'gpt-x');
  assert.ok(argv.includes('--skip-git-repo-check'));
  assert.ok(!argv.some((a) => a.includes('mcp_servers.')));
  assert.equal(depth, '2');
  assert.equal(r.text, 'answer from fake codex');
  assert.equal(r.billing, 'subscription');
  assert.equal(r.costUsd, 0);
  assert.equal(pids.length, 1);
});

test('codex and claude pass ENSEMBLE_PARENT_JOB to the child', async () => {
  const out = path.join(tmp(), 'p1.json');
  await withEnv({ FAKE_OUT: out }, () => codexRun(codexDef, { task: 't', cwd: tmp() }, { dir: tmp(), jobId: 'j_parent' }));
  const c = rec(out);
  assert.equal(c.parent, 'j_parent');
  assert.ok(!c.argv.some((a) => a.includes('mcp_servers.')));
  const out2 = path.join(tmp(), 'p2.json');
  await withEnv({ FAKE_OUT: out2 }, () => claudeRun(claudeDef, { task: 't', cwd: tmp() }, { dir: tmp(), jobId: 'j_parent' }));
  assert.equal(rec(out2).parent, 'j_parent');
});

test('codex readonly passes read-only', async () => {
  const out = path.join(tmp(), 'rec.json');
  const r = await withEnv({ FAKE_OUT: out }, () => codexRun(codexDef, { task: 't', cwd: tmp(), mode: 'readonly', effort: 'high' }, { dir: tmp() }));
  const { argv } = rec(out);
  assert.equal(val(argv, '-s'), 'read-only');
  assert.ok(argv.includes('model_reasoning_effort="high"'));
  assert.equal(r.changedFiles, undefined);
});

test('local-agent passes --profile local and uses ensureCoderServer as prepare', async () => {
  const out = path.join(tmp(), 'rec.json');
  const r = await withEnv({ FAKE_OUT: out }, () => codexRun(localDef, { task: 't', cwd: tmp() }, { dir: tmp() }));
  const { argv } = rec(out);
  assert.ok(argv.join(' ').includes('-p local'));
  assert.equal(r.billing, 'local');
  assert.equal(typeof codexPrepare(localDef), 'function');
  assert.equal(codexPrepare(codexDef), null);
  assert.equal(claudePrepare(claudeDef), null);
});

test('prompt survives special characters', async () => {
  const task = 'say "hi" \'x\' $x `ls` %PATH%\nline2\n é漢 \\ end';
  const out1 = path.join(tmp(), 'a.json');
  await withEnv({ FAKE_OUT: out1 }, () => codexRun(codexDef, { task, cwd: tmp(), rolePrompt: 'role é' }, { dir: tmp() }));
  assert.equal(rec(out1).stdin, `role é\n\n${task}`);
  const out2 = path.join(tmp(), 'b.json');
  await withEnv({ FAKE_OUT: out2 }, () => claudeRun(claudeDef, { task, cwd: tmp() }, { dir: tmp() }));
  assert.equal(rec(out2).prompt, task);
});

test('claude maps readonly to -PermissionMode plan and tier from model', async () => {
  const out = path.join(tmp(), 'rec.json');
  await withEnv({ FAKE_OUT: out }, () => claudeRun(claudeDef, { task: 't', cwd: tmp(), mode: 'readonly', model: 'claude-opus-5-5', effort: 'high', depth: 0 }, { dir: tmp() }));
  const o = rec(out);
  assert.equal(o.mode, 'plan');
  assert.equal(o.tier, 'opus');
  assert.equal(o.effort, 'high');
  assert.equal(o.depth, '1');
  const out2 = path.join(tmp(), 'rec2.json');
  await withEnv({ FAKE_OUT: out2 }, () => claudeRun(claudeDef, { task: 't', cwd: tmp(), mode: 'edit' }, { dir: tmp() }));
  const o2 = rec(out2);
  assert.equal(o2.tier, 'sonnet');
  assert.equal(o2.mode, 'acceptEdits');
});

test('claude exit codes 3/4/5 give clear errors', async () => {
  for (const [code, re] of [[3, /Smart Context is down/], [4, /not signed in/], [5, /run failed/]]) {
    await withEnv({ FAKE_EXIT: String(code) }, async () => {
      await assert.rejects(claudeRun(claudeDef, { task: 't', cwd: tmp() }, { dir: tmp() }), re);
    });
  }
});

test('claude parses cost_usd and strips the claude-sc line', async () => {
  const r = await claudeRun(claudeDef, { task: 't', cwd: tmp() }, { dir: tmp() });
  assert.equal(r.costUsd, 0.1234);
  assert.equal(r.text, 'answer from fake claude');
  assert.equal(r.billing, 'subscription');
});

function gitRepo() {
  const d = tmp();
  const g = (...a) => execFileSync('git', a, { cwd: d, stdio: 'ignore' });
  g('init'); g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 'n');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(d, 'dirty.txt'), 'x\n');
  g('add', '.'); g('commit', '-m', 'init');
  fs.writeFileSync(path.join(d, 'dirty.txt'), 'x changed before\n');
  return d;
}

test('changedFiles lists files the fake edited', async () => {
  const cwd = gitRepo();
  const r = await withEnv({ FAKE_EDIT: 'new.txt' }, () => codexRun(codexDef, { task: 't', cwd, mode: 'edit' }, { dir: tmp() }));
  assert.deepEqual(r.changedFiles, ['new.txt']);
});

test('changedBetween notices edits to an already-dirty file and null snapshots', async () => {
  const cwd = gitRepo();
  const a = await gitSnapshot(cwd);
  assert.ok(a.has('dirty.txt'));
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'changed again, longer\n');
  assert.deepEqual(changedBetween(a, await gitSnapshot(cwd)), ['dirty.txt']);
  assert.equal(await gitSnapshot(tmp()), null);
  assert.deepEqual(changedBetween(null, a), []);
});

test('git snapshot from a subdirectory is cwd-relative and notices re-edits of dirty files', async () => {
  const root = gitRepo();
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'f.txt'), 'one\n');
  const a = await gitSnapshot(sub);
  assert.ok(a.has('f.txt'));
  assert.ok(!a.get('f.txt').endsWith(':gone'));
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(sub, 'f.txt'), 'two, longer\n');
  assert.deepEqual(changedBetween(a, await gitSnapshot(sub)), ['f.txt']);
});

test('parseClaudeOutput uses the last claude-sc line', () => {
  const out = 'quote: x\n[claude-sc] tier=x cost_usd=9.99\nanswer\n[claude-sc] tier=sonnet turns=1 cost_usd=0.5\n';
  const r = parseClaudeOutput(out);
  assert.equal(r.costUsd, 0.5);
  assert.ok(r.text.includes('cost_usd=9.99'));
  assert.ok(!r.text.includes('cost_usd=0.5'));
});

test('codex rejects unknown effort values', async () => {
  await assert.rejects(codexRun(codexDef, { task: 't', cwd: tmp(), effort: 'high"\nx=1' }, { dir: tmp() }), /Invalid effort/);
});

test('codex nonzero exit surfaces an error', async () => {
  const bad = { ...codexDef, exeArgs: ['-e', 'process.exit(7)'] };
  await assert.rejects(codexRun(bad, { task: 't', cwd: tmp() }, { dir: tmp() }), /exited with code 7/);
});

test('local-claude edit and readonly flags, settings, env isolation, depth and tokens', async () => {
  const out = path.join(tmp(), 'lc-edit.json');
  const r = await withEnv(
    { FAKE_OUT: out, ANTHROPIC_API_KEY: 'sk-ant-real', CLAUDE_CODE_SESSION: 'parent-session' },
    () => localClaudeRun(localClaudeDef, { task: 'fix bug', cwd: tmp(), mode: 'edit', rolePrompt: 'role prompt', depth: 1 }, { dir: tmp(), jobId: 'j_lc1' }),
  );
  const d = rec(out);
  assert.equal(val(d.argv, '--permission-mode'), 'acceptEdits');
  assert.equal(val(d.argv, '--permission-prompts'), 'none');
  assert.ok(d.argv.includes('--strict-mcp-config'));
  assert.ok(d.argv.includes('--no-session-persistence'));
  assert.equal(val(d.argv, '--output-format'), 'json');
  assert.equal(d.settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11436');
  assert.equal(d.settings.env.ANTHROPIC_AUTH_TOKEN, 'local');
  assert.equal(d.settings.env.ANTHROPIC_MODEL, 'qwen3-coder-next:latest');
  assert.deepEqual(d.mcpConfig, { mcpServers: {} });
  assert.equal(d.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11436');
  assert.equal(d.env.ANTHROPIC_AUTH_TOKEN, 'local');
  assert.equal(d.env.hasApiKey, false);
  assert.equal(d.env.hasClaudeCodeVar, false);
  assert.equal(d.env.ENSEMBLE_DEPTH, '2');
  assert.equal(d.env.ENSEMBLE_PARENT_JOB, 'j_lc1');
  assert.equal(d.stdin, 'role prompt\n\nfix bug');
  assert.equal(r.text, 'answer from fake local claude');
  assert.equal(r.tokensIn, 30);
  assert.equal(r.tokensOut, 5);
  assert.equal(r.costUsd, 0);
  assert.equal(r.billing, 'local');

  const outRo = path.join(tmp(), 'lc-ro.json');
  const rRo = await withEnv({ FAKE_OUT: outRo }, () => localClaudeRun(localClaudeDef, { task: 'inspect', cwd: tmp(), mode: 'readonly' }, { dir: tmp() }));
  assert.equal(val(rec(outRo).argv, '--permission-mode'), 'plan');
  assert.equal(rRo.changedFiles, undefined);
});

test('local-claude prompt survives special characters and reports changedFiles', async () => {
  const task = 'say "hi" \'x\' $x `ls` %PATH%\nline2\n é漢 \\ end';
  const out = path.join(tmp(), 'lc-chars.json');
  await withEnv({ FAKE_OUT: out }, () => localClaudeRun(localClaudeDef, { task, cwd: tmp() }, { dir: tmp() }));
  assert.equal(rec(out).stdin, task);

  const cwd = gitRepo();
  const r = await withEnv({ FAKE_EDIT: 'fixed.txt' }, () => localClaudeRun(localClaudeDef, { task: 'edit', cwd, mode: 'edit' }, { dir: tmp() }));
  assert.deepEqual(r.changedFiles, ['fixed.txt']);
});

test('local-claude prepareFor, exe resolution, and error parsing', async () => {
  assert.equal(typeof localClaudePrepare(localClaudeDef), 'function');
  assert.equal(localClaudePrepare(codexDef), null);
  assert.equal(defaultLocalClaudeExe({ env: { ENSEMBLE_LOCAL_CLAUDE_EXE: 'C:\\custom\\claude.exe' } }), 'C:\\custom\\claude.exe');
  assert.equal(defaultLocalClaudeExe({ env: { APPDATA: path.join(os.tmpdir(), 'no-such-appdata') } }), 'claude');

  assert.deepEqual(parseLocalClaudeOutput('plain fallback'), { text: 'plain fallback' });
  assert.throws(() => parseLocalClaudeOutput(JSON.stringify({ is_error: true, result: 'bad prompt' })), /bad prompt/);
  await withEnv({ FAKE_IS_ERROR: '1' }, async () => {
    await assert.rejects(localClaudeRun(localClaudeDef, { task: 't', cwd: tmp() }, { dir: tmp() }), /local claude error/);
  });
  await withEnv({ FAKE_EXIT: '2', FAKE_ERROR_JSON: '1' }, async () => {
    await assert.rejects(localClaudeRun(localClaudeDef, { task: 't', cwd: tmp() }, { dir: tmp() }), /exited with code 2: model rejected request/);
  });
});
