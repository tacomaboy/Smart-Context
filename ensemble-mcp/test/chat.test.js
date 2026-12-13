import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chatRun, getApiKey, getDeepseekKey, getDeployKey, prepareFor } from '../src/adapters/chat.js';
import { ensureCoderServer } from '../src/adapters/coderServer.js';
import { killTree } from '../src/proc.js';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function fakeChat(usage) {
  const requests = [];
  return listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(b) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: 'hello' } }], usage }));
    });
  }).then((s) => ({ ...s, requests }));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chat-test-'));
}

async function closedPort() {
  const { server, port } = await listen(() => {});
  await new Promise((r) => server.close(r));
  return port;
}

const localDef = (urls) => ({ id: 'local-chat', kind: 'chat', adapter: 'chat', group: 'local', model: 'qwen', baseUrls: urls });

test('chat returns content and tokens', async () => {
  const { server, port, requests } = await fakeChat({ prompt_tokens: 10, completion_tokens: 5 });
  try {
    const cwd = tmpDir();
    fs.writeFileSync(path.join(cwd, 'a.js'), 'let x = 1;');
    const r = await chatRun(localDef([`http://127.0.0.1:${port}/v1`]), { task: 'review', files: ['a.js'], cwd, rolePrompt: 'be brief' }, {});
    assert.equal(r.text, 'hello');
    assert.equal(r.tokensIn, 10);
    assert.equal(r.tokensOut, 5);
    assert.equal(r.costUsd, 0);
    assert.equal(r.billing, 'local');
    assert.equal(requests[0].url, '/v1/chat/completions');
    assert.equal(requests[0].body.temperature, 0);
    assert.equal(requests[0].body.messages[0].role, 'system');
    assert.match(requests[0].body.messages[1].content, /a\.js[\s\S]*let x = 1;/);
  } finally { server.close(); }
});

test('deepseek prices cache hits at in_cached', async () => {
  const { server, port, requests } = await fakeChat({ prompt_tokens: 1000000, completion_tokens: 1000000, prompt_cache_hit_tokens: 600000, prompt_cache_miss_tokens: 400000 });
  const saved = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'fake-key';
  try {
    const def = { id: 'deepseek', kind: 'chat', adapter: 'chat', group: 'deepseek', model: 'deepseek-flash', baseUrls: [`http://127.0.0.1:${port}/v1`] };
    const r = await chatRun(def, { task: 't', cwd: tmpDir() }, {});
    assert.equal(r.billing, 'api');
    assert.ok(Math.abs(r.costUsd - (0.6 * 0.006 + 0.4 * 0.3 + 1.2)) < 1e-9);
    assert.equal(requests[0].headers.authorization, 'Bearer fake-key');
  } finally {
    server.close();
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = saved;
  }
});

test('falls back to second baseUrl on refused', async () => {
  const dead = await closedPort();
  const { server, port, requests } = await fakeChat({ prompt_tokens: 1, completion_tokens: 1 });
  try {
    const r = await chatRun(localDef([`http://127.0.0.1:${dead}/v1`, `http://127.0.0.1:${port}/v1`]), { task: 't', cwd: tmpDir() }, {});
    assert.equal(r.text, 'hello');
    assert.equal(requests.length, 1);
  } finally { server.close(); }
});

test('rejects secret file before sending', async () => {
  const { server, port, requests } = await fakeChat({});
  try {
    const cwd = tmpDir();
    fs.writeFileSync(path.join(cwd, 'ok.txt'), 'fine');
    fs.writeFileSync(path.join(cwd, '.env'), 'SECRET=1');
    await assert.rejects(
      chatRun(localDef([`http://127.0.0.1:${port}/v1`]), { task: 't', files: ['ok.txt', '.env'], cwd }, {}),
      /\.env/,
    );
    assert.equal(requests.length, 0);
  } finally { server.close(); }
});

test('deepseek without key fails clearly', async () => {
  assert.equal(getDeepseekKey({ env: {}, registry: () => null }), null);
  assert.equal(getDeepseekKey({ env: {}, registry: () => 'reg-key' }), 'reg-key');
  const { server, port, requests } = await fakeChat({});
  try {
    const def = { id: 'deepseek', group: 'deepseek', model: 'deepseek-flash', baseUrls: [`http://127.0.0.1:${port}/v1`] };
    const keySources = { env: {}, registry: () => null };
    await assert.rejects(chatRun(def, { task: 't', cwd: tmpDir() }, { keySources }), /DEEPSEEK_API_KEY/);
    assert.equal(requests.length, 0);
  } finally { server.close(); }
});

test('local chat starts server when down', async () => {
  let healthy = false;
  const { server, port } = await listen((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: healthy ? 'ok' : 'loading' }));
  });
  const dir = tmpDir();
  const marker = path.join(dir, 'started.txt');
  const script = path.join(dir, 'start.ps1');
  fs.writeFileSync(script, `Set-Content -Path '${marker}' -Value started\n`);
  const flip = setInterval(() => { if (fs.existsSync(marker)) healthy = true; }, 20);
  try {
    await ensureCoderServer(undefined, { healthUrl: `http://127.0.0.1:${port}/health`, startScript: script, pollLimitMs: 15000, pollIntervalMs: 100 });
    assert.ok(fs.existsSync(marker));
    assert.equal(healthy, true);
  } finally { clearInterval(flip); server.close(); }
});

test('ensureCoderServer times out when server never comes up', async () => {
  const { server, port } = await listen((req, res) => res.end(JSON.stringify({ status: 'no' })));
  const dir = tmpDir();
  const script = path.join(dir, 'start.ps1');
  fs.writeFileSync(script, '');
  try {
    await assert.rejects(ensureCoderServer(undefined, { healthUrl: `http://127.0.0.1:${port}/health`, startScript: script, pollLimitMs: 300, pollIntervalMs: 50 }), /did not become healthy/);
  } finally { server.close(); }
});

test('start script failing exits fast with its output', async () => {
  const { server, port } = await listen((req, res) => res.end(JSON.stringify({ status: 'no' })));
  const dir = tmpDir();
  const script = path.join(dir, 'start.ps1');
  fs.writeFileSync(script, "[Console]::Error.WriteLine('boom-from-script'); exit 1\n");
  const t0 = Date.now();
  try {
    await assert.rejects(
      ensureCoderServer(undefined, { healthUrl: `http://127.0.0.1:${port}/health`, startScript: script, pollLimitMs: 60000, pollIntervalMs: 5000 }),
      /exited with code 1[\s\S]*boom-from-script/,
    );
    assert.ok(Date.now() - t0 < 20000);
  } finally { server.close(); }
});

test('abort during startup leaves the start script running', async () => {
  const { server, port } = await listen((req, res) => res.end(JSON.stringify({ status: 'no' })));
  const dir = tmpDir();
  const pidFile = path.join(dir, 'pid.txt');
  const script = path.join(dir, 'start.ps1');
  fs.writeFileSync(script, `Set-Content -Path '${pidFile}' -Value $PID\nStart-Sleep -Seconds 60\n`);
  const ac = new AbortController();
  let pid;
  try {
    const p = ensureCoderServer(ac.signal, { healthUrl: `http://127.0.0.1:${port}/health`, startScript: script, pollLimitMs: 60000, pollIntervalMs: 100 });
    const rejected = assert.rejects(p, /Cancelled/);
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(pidFile), 'script started');
    pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    ac.abort();
    await rejected;
    await new Promise((r) => setTimeout(r, 1000));
    process.kill(pid, 0); // throws if the process is gone
  } finally {
    if (pid) await killTree(pid);
    server.close();
  }
});

test('deploy key lookup, missing key error, and OpenAI cached_tokens pricing work', async () => {
  assert.equal(getApiKey('DEPLOY_API_KEY', { env: {}, registry: () => null }), null);
  assert.equal(getDeployKey({ env: { DEPLOY_API_KEY: '  dep-env  ' }, registry: () => null }), 'dep-env');
  assert.equal(getDeployKey({ env: {}, registry: (k) => (k === 'DEPLOY_API_KEY' ? 'dep-reg' : null) }), 'dep-reg');

  const { server, port, requests } = await fakeChat({
    prompt_tokens: 1_000_000,
    completion_tokens: 1_000_000,
    prompt_tokens_details: { cached_tokens: 600_000 },
  });
  try {
    const def = {
      id: 'deploy',
      kind: 'chat',
      adapter: 'chat',
      group: 'deploy',
      model: 'zai-org/glm-5.3-flash',
      apiKeyEnv: 'DEPLOY_API_KEY',
      baseUrls: [`http://127.0.0.1:${port}/v1`],
    };
    await assert.rejects(
      chatRun(def, { task: 't', cwd: tmpDir() }, { keySources: { env: {}, registry: () => null } }),
      /DEPLOY_API_KEY/,
    );
    assert.equal(requests.length, 0);

    const r = await chatRun(def, { task: 't', cwd: tmpDir() }, { keySources: { env: { DEPLOY_API_KEY: 'dep-key' }, registry: () => null } });
    assert.equal(r.billing, 'api');
    assert.equal(requests[0].headers.authorization, 'Bearer dep-key');
    assert.ok(Math.abs(r.costUsd - (0.6 * 0.01 + 0.4 * 0.05 + 0.17)) < 1e-9);
  } finally { server.close(); }
});

test('prepareFor returns a function for local and null for deepseek', () => {
  assert.equal(typeof prepareFor({ group: 'local' }), 'function');
  assert.equal(prepareFor({ group: 'deepseek' }), null);
});
