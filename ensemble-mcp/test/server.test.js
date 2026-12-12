import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-srv-'));
}

// Fake OpenAI-compatible server. `delayMs` delays every reply.
async function fakeChat({ delayMs = 0 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ url: req.url, body: JSON.parse(body) });
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          model: 'fake-model',
          choices: [{ message: { content: 'hello from fake' } }],
          usage: { prompt_tokens: 12, completion_tokens: 7 },
        }));
      }, delayMs);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, requests };
}

async function startServer({ port, env = {}, extraAgents = [] } = {}) {
  const home = tmpDir();
  const agentsFile = path.join(home, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify([
    { id: 'fake-chat', kind: 'chat', adapter: 'chat', group: 'fakegroup', concurrency: 2, model: 'fake-model', baseUrls: [`http://127.0.0.1:${port}/v1`] },
    ...extraAgents,
  ]));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'index.js')],
    env: { ...process.env, ENSEMBLE_HOME: path.join(home, 'home'), ENSEMBLE_AGENTS_FILE: agentsFile, DEEPSEEK_API_KEY: 'test-key', ...env },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'test-client', version: '0.0.1' });
  await client.connect(transport);
  return { client, home, cwd: home, ensembleHome: path.join(home, 'home') };
}

const readLog = (ensembleHome) => {
  try {
    return fs.readFileSync(path.join(ensembleHome, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(50);
  }
}
const fakeCodexAgent = { id: 'fake-codex', kind: 'agent', adapter: 'codex', group: 'fakecodex', concurrency: 2, model: 'gpt-x', exe: process.execPath, exeArgs: [path.join(ROOT, 'test', 'fixtures', 'fake-codex.js')] };

const textOf = (r) => r.content.map((c) => c.text).join('\n');
const jsonOf = (r) => JSON.parse(textOf(r));

test('lists all tools', async () => {
  const { server, port } = await fakeChat();
  const { client } = await startServer({ port });
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    for (const n of ['delegate', 'job', 'jobs', 'verdict', 'stats', 'guide', 'route']) assert.ok(names.includes(n), `missing ${n}`);
    const delegate = tools.find((t) => t.name === 'delegate');
    assert.deepEqual(delegate.inputSchema.required.sort(), ['agent', 'cwd', 'task']);
  } finally { await client.close(); server.close(); }
});

test('delegate to fake chat returns done', async () => {
  const { server, port, requests } = await fakeChat();
  const { client, cwd } = await startServer({ port });
  try {
    const r = await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'say hi', cwd, role: 'consultant', effort: 'high' } });
    const out = jsonOf(r);
    assert.equal(out.status, 'done');
    assert.equal(out.result.text, 'hello from fake');
    assert.match(out.result.note, /effort/);
    assert.equal(requests[0].body.messages[0].role, 'system');
    assert.match(requests[0].body.messages[0].content, /consultant/i);
  } finally { await client.close(); server.close(); }
});

test('delegate long job returns job_id, job result later', async () => {
  const { server, port } = await fakeChat({ delayMs: 2500 });
  const { client, cwd } = await startServer({ port });
  try {
    const first = jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'slow', cwd, wait_seconds: 1 } }));
    assert.ok(first.job_id);
    assert.ok(['queued', 'running'].includes(first.status), first.status);
    const listed = jsonOf(await client.callTool({ name: 'jobs', arguments: {} }));
    assert.ok(listed.jobs.some((j) => j.job_id === first.job_id));
    const second = jsonOf(await client.callTool({ name: 'job', arguments: { job_id: first.job_id, action: 'result', wait_seconds: 20 } }));
    assert.equal(second.status, 'done');
    assert.equal(second.result.text, 'hello from fake');
  } finally { await client.close(); server.close(); }
});

test('job cancel stops a running job', async () => {
  const { server, port } = await fakeChat({ delayMs: 5000 });
  const { client, cwd } = await startServer({ port });
  try {
    const first = jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'slow', cwd, wait_seconds: 0 } }));
    const c = jsonOf(await client.callTool({ name: 'job', arguments: { job_id: first.job_id, action: 'cancel' } }));
    assert.equal(c.status, 'cancelled');
  } finally { await client.close(); server.closeAllConnections?.(); server.close(); }
});

test('verdict then stats shows accepted rate', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port });
  try {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      ids.push(jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: `t${i}`, cwd } })).job_id);
    }
    await client.callTool({ name: 'verdict', arguments: { job_id: ids[0], accepted: true, note: 'good' } });
    await client.callTool({ name: 'verdict', arguments: { job_id: ids[1], accepted: false } });
    const bad = await client.callTool({ name: 'verdict', arguments: { job_id: 'j_nope', accepted: true } });
    assert.equal(bad.isError, true);
    const stats = jsonOf(await client.callTool({ name: 'stats', arguments: {} }));
    const row = stats.stats.find((s) => s.agent === 'fake-chat');
    assert.equal(row.calls, 2);
    assert.equal(row.done_pct, 100);
    assert.equal(row.accepted_pct, 50);
    assert.equal(row.tokens_in, 24);
    assert.equal(row.tokens_out, 14);
    assert.equal(row.model, 'fake-model');
    assert.equal(typeof row.median_duration_ms, 'number');
  } finally { await client.close(); server.close(); }
});

test('depth 2 refuses delegate', async () => {
  const { server, port, requests } = await fakeChat();
  const { client, cwd } = await startServer({ port, env: { ENSEMBLE_DEPTH: '2' } });
  try {
    const r = await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /depth/i);
    assert.equal(requests.length, 0);
  } finally { await client.close(); server.close(); }
});

test('delegate validates agent, role and cwd', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port });
  try {
    const a = await client.callTool({ name: 'delegate', arguments: { agent: 'nope', task: 'x', cwd } });
    assert.equal(a.isError, true);
    assert.match(textOf(a), /Unknown agent/);
    const r = await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd, role: '../x' } });
    assert.equal(r.isError, true);
    const c = await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd: path.join(cwd, 'missing') } });
    assert.equal(c.isError, true);
  } finally { await client.close(); server.close(); }
});

test('guide includes routing text', async () => {
  const { server, port } = await fakeChat();
  const { client } = await startServer({ port });
  try {
    const routing = fs.readFileSync(path.join(ROOT, 'routing.md'), 'utf8');
    const text = textOf(await client.callTool({ name: 'guide', arguments: {} }));
    assert.ok(text.includes(routing.trim()));
    assert.match(text, /default_orchestrator: claude/);
    assert.match(text, /client: test-client/);
    assert.ok(client.getInstructions().includes(routing.trim()));
    assert.match(client.getInstructions(), /Active Tuning Policy/);
    assert.match(routing, /orchestrate/);
  } finally { await client.close(); server.close(); }
});

test('depth 1 still allows delegate', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port, env: { ENSEMBLE_DEPTH: '1' } });
  try {
    const r = await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd } });
    assert.notEqual(r.isError, true);
    assert.equal(jsonOf(r).status, 'done');
  } finally { await client.close(); server.close(); }
});

test('ENSEMBLE_PARENT_JOB is stamped on logged events as parent_job_id', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd, ensembleHome } = await startServer({ port, env: { ENSEMBLE_PARENT_JOB: 'abc' } });
  try {
    await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd } });
    const events = readLog(ensembleHome);
    assert.ok(events.length >= 2);
    for (const e of events) assert.equal(e.parent_job_id, 'abc');
  } finally { await client.close(); server.close(); }
});

test('chat agent given mode edit gets an advisory note', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port });
  try {
    const out = jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'x', cwd, mode: 'edit' } }));
    assert.match(out.result.note, /mode "edit" was ignored/);
  } finally { await client.close(); server.close(); }
});

test('closing the client kills running jobs and logs them as killed', async () => {
  const { server, port } = await fakeChat();
  const recFile = path.join(tmpDir(), 'rec.json');
  const { client, cwd, ensembleHome } = await startServer({
    port, extraAgents: [fakeCodexAgent], env: { FAKE_OUT: recFile, FAKE_SLEEP_MS: '60000' },
  });
  let pid;
  try {
    const first = jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-codex', task: 'long', cwd, wait_seconds: 0 } }));
    assert.ok(first.job_id);
    pid = await until(() => { try { return JSON.parse(fs.readFileSync(recFile, 'utf8')).pid; } catch { return undefined; } });
    assert.ok(pid, 'fake codex never started');
    assert.ok(alive(pid));
    await client.close();
    const fin = await until(() => readLog(ensembleHome).find((e) => e.job_id === first.job_id && e.event === 'finish'));
    assert.ok(fin, 'no finish event logged');
    assert.equal(fin.status, 'killed');
    assert.equal(await until(async () => !alive(pid)), true, 'child pid still alive');
  } finally {
    if (pid && alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    server.close();
  }
});

test('orchestrate refuses deepseek', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port, extraAgents: [{ id: 'nomcp', kind: 'chat', adapter: 'chat', group: 'nomcp', concurrency: 1, model: 'm', baseUrls: [`http://127.0.0.1:${port}/v1`], hostsMcp: false }] });
  try {
    for (const agent of ['nomcp', 'fake-chat']) {
      const r = await client.callTool({ name: 'orchestrate', arguments: { agent, goal: 'x', cwd } });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /cannot host MCP/);
    }
  } finally { await client.close(); server.close(); }
});

test('orchestrate refuses at depth 1', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd } = await startServer({ port, extraAgents: [{ ...fakeCodexAgent, hostsMcp: true }], env: { ENSEMBLE_DEPTH: '1' } });
  try {
    const r = await client.callTool({ name: 'orchestrate', arguments: { agent: 'fake-codex', goal: 'x', cwd } });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /depth/i);
  } finally { await client.close(); server.close(); }
});

test('orchestrate starts codex job with orchestrator role', async () => {
  const { server, port } = await fakeChat();
  const recFile = path.join(tmpDir(), 'rec.json');
  const { client, cwd, ensembleHome } = await startServer({ port, extraAgents: [{ ...fakeCodexAgent, hostsMcp: true }], env: { FAKE_OUT: recFile } });
  try {
    const r = jsonOf(await client.callTool({ name: 'orchestrate', arguments: { agent: 'fake-codex', goal: 'build the thing', cwd } }));
    assert.equal(r.status, 'done');
    const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
    assert.match(rec.stdin, /build the thing/);
    assert.match(rec.stdin, /orchestrator/i);
    assert.ok(rec.stdin.includes(fs.readFileSync(path.join(ROOT, 'routing.md'), 'utf8').trim()));
    assert.equal(rec.depth, '1');
    const start = readLog(ensembleHome).find((e) => e.event === 'start');
    assert.equal(start.tool, 'orchestrate');
    assert.equal(start.role, 'orchestrator');
    assert.equal(start.mode, 'edit');
  } finally { await client.close(); server.close(); }
});

test('orchestrate job does not hold the cwd edit lock', async () => {
  const { server, port } = await fakeChat();
  const recFile = path.join(tmpDir(), 'rec.json');
  const { client, cwd, ensembleHome } = await startServer({
    port, extraAgents: [{ ...fakeCodexAgent, hostsMcp: true }], env: { FAKE_OUT: recFile, FAKE_SLEEP_MS: '60000' },
  });
  let pid;
  const oldHome = process.env.ENSEMBLE_HOME;
  try {
    const r = jsonOf(await client.callTool({ name: 'orchestrate', arguments: { agent: 'fake-codex', goal: 'x', cwd, wait_seconds: 0 } }));
    assert.equal(r.status, 'running');
    pid = await until(() => { try { return JSON.parse(fs.readFileSync(recFile, 'utf8')).pid; } catch { return undefined; } });
    assert.ok(pid, 'fake orchestrator never started');
    process.env.ENSEMBLE_HOME = ensembleHome;
    const { acquireLock } = await import('../src/locks.js');
    const { cwdLockName } = await import('../src/jobs.js');
    const release = await acquireLock(cwdLockName(path.resolve(cwd)), { waitMs: 0 }); // throws if the orchestrator holds it
    await release();
  } finally {
    if (oldHome === undefined) delete process.env.ENSEMBLE_HOME; else process.env.ENSEMBLE_HOME = oldHome;
    await client.close();
    if (pid && alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    server.close();
  }
});

test('pickOrchestrator avoids the caller', async () => {
  const { pickOrchestrator } = await import('../src/tools/core.js');
  assert.equal(pickOrchestrator('claude', 'test-client'), 'claude');
  assert.equal(pickOrchestrator('claude', 'claude-code'), 'codex');
  assert.equal(pickOrchestrator('codex', 'codex-mcp-client'), 'claude');
  assert.equal(pickOrchestrator('codex', 'claude-code'), 'codex');
  assert.equal(pickOrchestrator('claude', undefined), 'claude');
});

test('guide reflects tuning.json, delegate warns on disabled agent, and route runs via MCP', async () => {
  const { server, port } = await fakeChat();
  const { client, cwd, ensembleHome } = await startServer({ port });
  try {
    fs.mkdirSync(ensembleHome, { recursive: true });
    fs.writeFileSync(path.join(ensembleHome, 'tuning.json'), JSON.stringify({
      version: 1,
      preset: 'savings',
      quality_bias: 15,
      default_orchestrator: 'codex',
      agents: {
        'fake-chat': { enabled: false, disabled_until: '2099-01-01T00:00:00.000Z', note: 'test cooldown' },
      },
      escalation: { use_local_classifier: false },
    }));

    const g = textOf(await client.callTool({ name: 'guide', arguments: {} }));
    assert.match(g, /Active Tuning Policy/);
    assert.match(g, /Preset: `savings`/);
    assert.match(g, /default_orchestrator: codex/);
    assert.match(g, /`fake-chat`: until 2099-01-01T00:00:00\.000Z \(test cooldown\)/);

    const d = jsonOf(await client.callTool({ name: 'delegate', arguments: { agent: 'fake-chat', task: 'hi', cwd } }));
    assert.equal(d.status, 'done');
    assert.match(d.result.note, /warning: agent "fake-chat" is disabled.*warn-only/);

    const r = jsonOf(await client.callTool({ name: 'route', arguments: { task: 'review this change', mode: 'readonly' } }));
    assert.equal(r.advisory, true);
    assert.equal(r.signals.preset, 'savings');
    assert.ok(r.signals.excluded.some((e) => e.agent === 'fake-chat'));
  } finally {
    await client.close();
    server.close();
  }
});
