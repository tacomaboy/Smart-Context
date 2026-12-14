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

// --- Streaming, output limits and the notes follow-up (DeepSeek thinking runs) ---

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const delta = (d, finish = null) => sse({ model: 'deepseek-flash', choices: [{ index: 0, delta: d, finish_reason: finish }] });
const usageChunk = (u) => sse({ model: 'deepseek-flash', choices: [], usage: u });

/** A fake server that streams replies[i] (a list of raw writes) to the i-th request. */
function fakeStream(replies) {
  const requests = [];
  return listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', async () => {
      requests.push({ body: JSON.parse(b) });
      const writes = replies[Math.min(requests.length - 1, replies.length - 1)];
      res.setHeader('content-type', 'text/event-stream');
      for (const w of writes) {
        res.write(w);
        await new Promise((r) => setTimeout(r, 2));
      }
      res.end();
    });
  }).then((s) => ({ ...s, requests }));
}

const streamDef = (port) => ({
  id: 'deepseek', kind: 'chat', adapter: 'chat', group: 'deepseek', model: 'deepseek-flash',
  baseUrls: [`http://127.0.0.1:${port}/v1`], maxTokens: 1000, stream: true, salvageOnLength: true,
});
const keyCtx = { keySources: { env: { DEEPSEEK_API_KEY: 'fake-key' }, registry: () => null } };

test('streamed reply joins thinking and answer chunks, even split mid-line', async () => {
  const answer = delta({ content: ' world' });
  const { server, port, requests } = await fakeStream([[
    ': keep-alive\n\n',
    delta({ role: 'assistant', reasoning_content: 'let me ' }),
    delta({ reasoning_content: 'think' }),
    delta({ content: 'hello' }),
    answer.slice(0, 15), answer.slice(15),
    delta({}, 'stop'),
    usageChunk({ prompt_tokens: 40, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 9 } }),
    'data: [DONE]\n\n',
  ]]);
  try {
    const r = await chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx);
    assert.equal(r.text, 'hello world');
    assert.equal(r.finishReason, 'stop');
    assert.equal(r.salvaged, false);
    assert.equal(r.tokensIn, 40);
    assert.equal(r.tokensOut, 12);
    assert.equal(r.thinkingTokens, 9);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.stream, true);
    assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
    assert.equal(requests[0].body.max_tokens, 1000);
  } finally { server.close(); }
});

test('thinking that fills the output limit is turned into an answer from its notes', async () => {
  const { server, port, requests } = await fakeStream([
    [delta({ reasoning_content: 'checked resolve(); the save path drops X' }), delta({}, 'length'),
      usageChunk({ prompt_tokens: 100, completion_tokens: 1000 })],
    [delta({ content: '- story.ts:12 - X is lost on reload' }), delta({}, 'stop'),
      usageChunk({ prompt_tokens: 150, completion_tokens: 20 })],
  ]);
  try {
    const r = await chatRun(streamDef(port), { task: 'review this', cwd: tmpDir(), rolePrompt: 'be brief' }, keyCtx);
    assert.equal(requests.length, 2);
    const again = requests[1].body;
    assert.deepEqual(again.thinking, { type: 'disabled' });
    assert.equal(again.max_tokens, 16384);
    assert.equal(again.messages[0].content, 'be brief');
    assert.match(again.messages[1].content, /^review this[\s\S]*<notes>\nchecked resolve\(\); the save path drops X\n<\/notes>$/);
    assert.match(r.text, /^\(deepseek spent its whole 1000-token output limit thinking[\s\S]*\n\n- story\.ts:12 - X is lost on reload$/);
    assert.equal(r.salvaged, true);
    assert.equal(r.finishReason, 'length');
    assert.equal(r.tokensIn, 250);
    assert.equal(r.tokensOut, 1020);
    assert.ok(r.costUsd > 0);
  } finally { server.close(); }
});

test('no answer even from the notes is an error, not a blank', async () => {
  const { server, port, requests } = await fakeStream([
    [delta({ reasoning_content: 'hmm' }), delta({}, 'length'), usageChunk({ prompt_tokens: 1, completion_tokens: 1000 })],
    [delta({ content: '  ' }), delta({}, 'stop'), usageChunk({ prompt_tokens: 1, completion_tokens: 1 })],
  ]);
  try {
    await assert.rejects(chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx), /spent its whole 1000-token output limit thinking and wrote no answer/);
    assert.equal(requests.length, 2);
  } finally { server.close(); }
});

test('an answer cut off by the limit is kept and marked', async () => {
  const { server, port, requests } = await fakeStream([
    [delta({ reasoning_content: 'ok' }), delta({ content: '- finding one' }), delta({}, 'length'),
      usageChunk({ prompt_tokens: 1, completion_tokens: 1000 })],
  ]);
  try {
    const r = await chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx);
    assert.equal(r.text, '- finding one\n\n[cut off: the reply reached its 1000-token output limit]');
    assert.equal(r.salvaged, false);
    assert.equal(requests.length, 1);
  } finally { server.close(); }
});

test('without salvageOnLength, thinking cut off by the limit comes back marked as no answer', async () => {
  const { server, port, requests } = await fakeStream([
    [delta({ reasoning_content: 'still thinking' }), delta({}, 'length'), usageChunk({ prompt_tokens: 1, completion_tokens: 1000 })],
  ]);
  try {
    const def = { ...streamDef(port), salvageOnLength: false };
    const r = await chatRun(def, { task: 't', cwd: tmpDir() }, keyCtx);
    assert.equal(r.text, '(No answer: the reply reached its 1000-token output limit while still thinking. Its reasoning so far follows.)\n\nstill thinking');
    assert.equal(requests.length, 1);
  } finally { server.close(); }
});

test('hitting the limit with nothing at all is an error', async () => {
  const { server, port } = await fakeStream([[delta({}, 'length'), usageChunk({ prompt_tokens: 1, completion_tokens: 1000 })]]);
  try {
    await assert.rejects(chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx), /hit its 1000-token output limit before writing an answer/);
  } finally { server.close(); }
});

test('thinking still going at the deadline is cut, kept and answered from its notes', async () => {
  const requests = [];
  const { server, port } = await listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      requests.push(JSON.parse(b));
      res.setHeader('content-type', 'text/event-stream');
      if (requests.length === 1) {
        res.write(delta({ reasoning_content: 'found the save bug' })); // then never finishes
      } else {
        res.end(delta({ content: '- the save bug' }) + delta({}, 'stop') + usageChunk({ prompt_tokens: 5, completion_tokens: 4 }));
      }
    });
  });
  try {
    const r = await chatRun({ ...streamDef(port), thinkMs: 300 }, { task: 't', cwd: tmpDir() }, keyCtx);
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages.at(-1).content, /<notes>\nfound the save bug\n<\/notes>$/);
    assert.match(r.text, /^\(deepseek spent its whole 0-second time limit thinking[\s\S]*- the save bug$/);
    assert.equal(r.finishReason, 'deadline');
    assert.equal(r.salvaged, true);
  } finally { server.closeAllConnections(); server.close(); }
});

test('an empty plain reply is an error, and plain agents send no limit or stream flag', async () => {
  const requests = [];
  const { server, port } = await listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      requests.push(JSON.parse(b));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: '' }, finish_reason: 'stop' }] }));
    });
  });
  try {
    await assert.rejects(chatRun(localDef([`http://127.0.0.1:${port}/v1`]), { task: 't', cwd: tmpDir() }, {}), /returned an empty answer \(finish_reason stop\)/);
    assert.equal(requests[0].max_tokens, undefined);
    assert.equal(requests[0].stream, undefined);
  } finally { server.close(); }
});

test('a stream error event fails the run', async () => {
  const { server, port } = await fakeStream([[sse({ error: { message: 'overloaded' } })]]);
  try {
    await assert.rejects(chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx), /stream error: .*overloaded/);
  } finally { server.close(); }
});

test('a stream that stops before the reply finishes is an error', async () => {
  const { server, port } = await fakeStream([[delta({ content: 'half an ans' })]]);
  try {
    await assert.rejects(chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx), /stream ended before the reply finished/);
  } finally { server.close(); }
});

test('an event split over several data: lines is joined before parsing', async () => {
  const json = JSON.stringify({ model: 'deepseek-flash', choices: [{ index: 0, delta: { content: 'joined' }, finish_reason: 'stop' }] }, null, 1);
  const { server, port } = await fakeStream([[json.split('\n').map((l) => `data: ${l}\r\n`).join('') + '\r\n', 'data: [DONE]']]);
  try {
    const r = await chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx);
    assert.equal(r.text, 'joined');
  } finally { server.close(); }
});

test('a notes follow-up that is itself cut off says so', async () => {
  const { server, port } = await fakeStream([
    [delta({ reasoning_content: 'notes' }), delta({}, 'length'), usageChunk({ prompt_tokens: 1, completion_tokens: 1000 })],
    [delta({ content: '- one\n- tw' }), delta({}, 'length'), usageChunk({ prompt_tokens: 1, completion_tokens: 16384 })],
  ]);
  try {
    const r = await chatRun(streamDef(port), { task: 't', cwd: tmpDir() }, keyCtx);
    assert.match(r.text, /- one\n- tw\n\n\[cut off: the reply reached its 16384-token output limit\]$/);
  } finally { server.close(); }
});

test('a cut-off plain reply with no usage does not print an unknown limit', async () => {
  const { server, port } = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'm', choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }));
    });
  });
  try {
    const r = await chatRun(localDef([`http://127.0.0.1:${port}/v1`]), { task: 't', cwd: tmpDir() }, {});
    assert.equal(r.text, 'partial\n\n[cut off: the reply reached its output limit]');
  } finally { server.close(); }
});
