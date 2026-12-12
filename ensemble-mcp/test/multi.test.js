import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-multi-'));

// Fake OpenAI-compatible server: answers "answer from <model>"; model "model-bad" gets HTTP 500;
// a round-2 prompt (contains "Answer A:") gets a "FINAL: agree" first line.
async function fakeChat() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push(parsed);
      res.setHeader('content-type', 'application/json');
      if (parsed.model === 'model-bad') {
        res.statusCode = 500;
        return res.end('{"error":"boom"}');
      }
      const prompt = parsed.messages.at(-1).content;
      const round2 = prompt.includes('Answer A:');
      res.end(JSON.stringify({
        model: parsed.model,
        choices: [{ message: { content: `${round2 ? 'FINAL: agree\n' : ''}answer from ${parsed.model}` } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, requests };
}

async function startServer({ port, env = {}, extraAgents = [] }) {
  const home = tmpDir();
  const agentsFile = path.join(home, 'agents.json');
  const chat = (id, model) => ({ id, kind: 'chat', adapter: 'chat', group: `g-${id}`, concurrency: 2, model, baseUrls: [`http://127.0.0.1:${port}/v1`] });
  fs.writeFileSync(agentsFile, JSON.stringify([chat('chat-a', 'model-a'), chat('chat-b', 'model-b'), chat('chat-bad', 'model-bad'), ...extraAgents]));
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

const jsonOf = (r) => JSON.parse(r.content.map((c) => c.text).join('\n'));
const readLog = (ensembleHome) => fs.readFileSync(path.join(ensembleHome, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function withServer(fn, opts = {}) {
  const fake = await fakeChat();
  const srv = await startServer({ port: fake.port, ...opts });
  try {
    await fn({ ...srv, requests: fake.requests });
  } finally {
    await srv.client.close();
    fake.server.close();
  }
}

test('consult runs agents in parallel and labels them', () => withServer(async ({ client, cwd, ensembleHome }) => {
  const out = jsonOf(await client.callTool({ name: 'consult', arguments: { question: 'which?', agents: ['chat-a', 'chat-b'], cwd } }));
  assert.equal(out.status, 'done');
  assert.match(out.result.text, /### chat-a \(model-a\)\n\nanswer from model-a/);
  assert.match(out.result.text, /### chat-b \(model-b\)\n\nanswer from model-b/);
  assert.equal(out.result.children.length, 2);

  const events = readLog(ensembleHome);
  const starts = events.filter((e) => e.event === 'start' && e.tool === 'consult' && e.agent !== 'ensemble');
  assert.equal(starts.length, 2);
  for (const s of starts) assert.equal(s.parent_job_id, out.job_id);
  assert.ok(events.some((e) => e.event === 'finish' && e.job_id === out.job_id && e.agent === 'ensemble'));
}));

test('consult partial failure is labelled, others returned', () => withServer(async ({ client, cwd }) => {
  const out = jsonOf(await client.callTool({ name: 'consult', arguments: { question: 'q', agents: ['chat-a', 'chat-bad'], cwd } }));
  assert.equal(out.status, 'done');
  assert.match(out.result.text, /### chat-a \(model-a\)/);
  assert.match(out.result.text, /### chat-bad: failed: .*HTTP 500/);
}));

test('consult with every agent failing fails the job and keeps the labels', () => withServer(async ({ client, cwd }) => {
  const out = jsonOf(await client.callTool({ name: 'consult', arguments: { question: 'q', agents: ['chat-bad'], cwd } }));
  assert.equal(out.status, 'failed');
  assert.match(out.error, /### chat-bad: failed:/);
}));

test('council round 2 hides agent names', () => withServer(async ({ client, cwd, requests }) => {
  const out = jsonOf(await client.callTool({ name: 'council', arguments: { question: 'pick one', agents: ['chat-a', 'chat-b'], cwd } }));
  assert.equal(out.status, 'done');
  const round2 = requests.filter((r) => r.messages.at(-1).content.includes('Answer A:'));
  assert.equal(round2.length, 2);
  for (const r of round2) {
    const prompt = r.messages.at(-1).content;
    assert.match(prompt, /pick one/);
    assert.match(prompt, /final position/i);
    assert.doesNotMatch(prompt, /chat-a|chat-b/);
    assert.doesNotMatch(prompt, /Answer B:/); // each sees only the others' answers
  }
  // a model sees the other's answer, never its own
  const forA = round2.find((r) => r.model === 'model-a').messages.at(-1).content;
  assert.match(forA, /answer from model-b/);
  assert.doesNotMatch(forA, /answer from model-a/);
  assert.match(out.result.text, /## Round 1/);
  assert.match(out.result.text, /## Round 2/);
  assert.match(out.result.text, /Tally: 2 agree, 0 disagree, 0 partly, 0 unclear \(2 final positions\)/);
}));

test('council skips round 2 with one answer', () => withServer(async ({ client, cwd, requests }) => {
  const out = jsonOf(await client.callTool({ name: 'council', arguments: { question: 'q', agents: ['chat-a', 'chat-bad'], cwd } }));
  assert.equal(out.status, 'done');
  assert.match(out.result.text, /Skipped: only 1 agent answered round 1/);
  assert.match(out.result.text, /### chat-bad: failed:/);
  assert.equal(requests.filter((r) => r.messages.at(-1).content.includes('Answer A:')).length, 0);
}));

function gitRepo() {
  const dir = tmpDir();
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\nTWO-CHANGED\n');
  return { dir, git };
}

test('review working diff reaches reviewers', () => withServer(async ({ client, requests, ensembleHome }) => {
  const { dir } = gitRepo();
  const out = jsonOf(await client.callTool({ name: 'review', arguments: { target: 'working', agents: ['chat-a', 'chat-b'], cwd: dir, focus: 'bugs' } }));
  assert.equal(out.status, 'done');
  assert.match(out.result.text, /### chat-a \(model-a\)/);
  assert.equal(requests.length, 2);
  for (const r of requests) {
    const prompt = r.messages.at(-1).content;
    assert.match(prompt, /\+TWO-CHANGED/);
    assert.match(prompt, /Focus on: bugs/);
    assert.match(r.messages[0].content, /code reviewer/); // reviewer role prompt
  }
  assert.ok(ensembleHome);
}));

test('review forces readonly', () => withServer(async ({ client, ensembleHome }) => {
  const { dir } = gitRepo();
  fs.writeFileSync(path.join(dir, 'b.txt'), 'file body\n');
  const out = jsonOf(await client.callTool({ name: 'review', arguments: { target: ['b.txt'], agents: ['chat-a'], cwd: dir, mode: 'edit' } }));
  assert.equal(out.status, 'done');
  const events = readLog(ensembleHome).filter((e) => e.job_id && e.event === 'start');
  assert.ok(events.length >= 2);
  for (const e of events) assert.equal(e.mode, 'readonly', `${e.agent} ran as ${e.mode}`);
}));

test('review refuses to send secret-touching diffs to chat agents', () => withServer(async ({ client, requests }) => {
  const { dir, git } = gitRepo();
  fs.writeFileSync(path.join(dir, '.env'), 'KEY=1\n');
  git('add', '-f', '.env');
  const out = jsonOf(await client.callTool({ name: 'review', arguments: { target: 'staged', agents: ['chat-a'], cwd: dir } }));
  assert.equal(out.status, 'failed');
  assert.match(out.error, /### chat-a: skipped:.*\.env/);
  assert.equal(requests.length, 0);
}));

test('consult refuses at depth 2', () => withServer(async ({ client, cwd }) => {
  const r = await client.callTool({ name: 'consult', arguments: { question: 'q', agents: ['chat-a'], cwd } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Refused/);
}, { env: { ENSEMBLE_DEPTH: '2' } }));

test('consult rejects an unknown agent', () => withServer(async ({ client, cwd }) => {
  const r = await client.callTool({ name: 'consult', arguments: { question: 'q', agents: ['nope'], cwd } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Unknown agent "nope"/);
}));

test('cancelling the parent cancels its children', () => withServer(async ({ client, cwd, ensembleHome }) => {
  const out = jsonOf(await client.callTool({ name: 'consult', arguments: { question: 'slow', agents: ['fake-codex'], cwd, wait_seconds: 0 } }));
  assert.equal(out.status, 'running');
  const childStart = async () => {
    for (let i = 0; i < 100; i++) {
      const e = readLog(ensembleHome).find((x) => x.event === 'start' && x.parent_job_id === out.job_id);
      if (e) return e;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const child = await childStart();
  assert.ok(child, 'child job started');
  const cancelled = jsonOf(await client.callTool({ name: 'job', arguments: { job_id: out.job_id, action: 'cancel' } }));
  assert.equal(cancelled.status, 'cancelled');
  let fin;
  for (let i = 0; i < 100 && !fin; i++) {
    fin = readLog(ensembleHome).find((x) => x.event === 'finish' && x.job_id === child.job_id);
    if (!fin) await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(fin?.status, 'cancelled');
}, {
  env: { FAKE_SLEEP_MS: '60000' },
  extraAgents: [{ id: 'fake-codex', kind: 'agent', adapter: 'codex', group: 'fakecodex', concurrency: 2, model: 'gpt-x', exe: process.execPath, exeArgs: [path.join(ROOT, 'test', 'fixtures', 'fake-codex.js')] }],
}));
