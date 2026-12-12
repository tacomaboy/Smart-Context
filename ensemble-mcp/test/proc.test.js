import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess, killTree } from '../src/proc.js';

const spawnerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'spawner.js');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

test('runProcess echoes stdin', async () => {
  const r = await runProcess({
    exe: process.execPath,
    args: ['-e', "process.stdin.pipe(process.stdout)"],
    stdinText: 'hello ensemble',
  });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'hello ensemble');
  assert.equal(r.timedOut, false);
  assert.equal(r.killed, false);
});

test('timeout sets timedOut and kills', async () => {
  const t0 = Date.now();
  const r = await runProcess({
    exe: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60000)'],
    timeoutMs: 500,
  });
  assert.equal(r.timedOut, true);
  assert.equal(r.killed, true);
  assert.ok(Date.now() - t0 < 15000);
});

test('killTree kills grandchildren', async () => {
  const parent = spawn(process.execPath, [spawnerPath, '--spawn'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const grandchildPid = await new Promise((resolve, reject) => {
    let buf = '';
    parent.stdout.on('data', (d) => {
      buf += d;
      const m = buf.match(/^(\d+)\r?\n/);
      if (m) resolve(Number(m[1]));
    });
    parent.on('error', reject);
    parent.on('close', () => reject(new Error('spawner exited early')));
  });
  assert.ok(alive(grandchildPid), 'grandchild should be running');
  await killTree(parent.pid);
  assert.ok(await waitDead(grandchildPid), 'grandchild should be dead');
  assert.ok(await waitDead(parent.pid), 'parent should be dead');
});

test('runProcess strips inherited env vars passed as undefined', async () => {
  const prev = process.env.ENSEMBLE_TEST_STRIP_VAR;
  process.env.ENSEMBLE_TEST_STRIP_VAR = 'secret-value';
  try {
    const r = await runProcess({
      exe: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify({ has: "ENSEMBLE_TEST_STRIP_VAR" in process.env, keep: process.env.ENSEMBLE_TEST_KEEP }))'],
      env: { ENSEMBLE_TEST_STRIP_VAR: undefined, ENSEMBLE_TEST_KEEP: 'ok' },
    });
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(r.stdout), { has: false, keep: 'ok' });
  } finally {
    if (prev === undefined) delete process.env.ENSEMBLE_TEST_STRIP_VAR;
    else process.env.ENSEMBLE_TEST_STRIP_VAR = prev;
  }
});
