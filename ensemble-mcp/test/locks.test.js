import { test, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { acquireLock, isLockHeld, LockTimeout } from '../src/locks.js';

let tempDir;
let oldHome;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-locks-'));
  oldHome = process.env.ENSEMBLE_HOME;
  process.env.ENSEMBLE_HOME = tempDir;
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.ENSEMBLE_HOME;
  else process.env.ENSEMBLE_HOME = oldHome;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('second acquire waits until release', async () => {
  const release1 = await acquireLock('a', { waitMs: 1000 });
  let got2 = false;
  const p2 = acquireLock('a', { waitMs: 10000 }).then((r) => {
    got2 = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(got2, false);
  release1();
  const release2 = await p2;
  assert.equal(got2, true);
  release2();
  assert.equal(fs.existsSync(path.join(tempDir, 'locks', 'a.lock')), false);
});

test('stale lock is reclaimed', async () => {
  const dir = path.join(tempDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'b.lock'), '999999');
  const t0 = Date.now();
  const release = await acquireLock('b', { waitMs: 5000 });
  assert.ok(Date.now() - t0 < 400, 'should be acquired at once');
  assert.equal(fs.readFileSync(path.join(dir, 'b.lock'), 'utf8'), String(process.pid));
  release();
});

test('LockTimeout after waitMs', async () => {
  const release = await acquireLock('c', { waitMs: 0 });
  await assert.rejects(acquireLock('c', { waitMs: 600 }), (err) => {
    assert.ok(err instanceof LockTimeout);
    assert.equal(err.name, 'LockTimeout');
    return true;
  });
  release();
});

test('fresh empty lock file is not reclaimed', async () => {
  const dir = path.join(tempDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'd.lock'), '');
  await assert.rejects(acquireLock('d', { waitMs: 400 }), LockTimeout);
  assert.equal(fs.existsSync(path.join(dir, 'd.lock')), true);
});

test('old empty lock file is reclaimed', async () => {
  const dir = path.join(tempDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'e.lock');
  fs.writeFileSync(f, '');
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(f, old, old);
  const release = await acquireLock('e', { waitMs: 2000 });
  assert.equal(fs.readFileSync(f, 'utf8'), String(process.pid));
  release();
});

test('concurrent takeover of a stale lock admits one holder at a time', async () => {
  const dir = path.join(tempDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'f.lock'), '999999');
  let holders = 0;
  let maxHolders = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: 5 }, async () => {
      const release = await acquireLock('f', { waitMs: 15000 });
      holders++;
      maxHolders = Math.max(maxHolders, holders);
      await new Promise((r) => setTimeout(r, 60));
      holders--;
      done++;
      release();
    }),
  );
  assert.equal(done, 5);
  assert.equal(maxHolders, 1);
});

test('isLockHeld reflects missing, held, released, and stale locks', async () => {
  assert.equal(isLockHeld('group-local-0'), false);
  const release = await acquireLock('group-local-0', { waitMs: 500 });
  assert.equal(isLockHeld('group-local-0'), true);
  release();
  assert.equal(isLockHeld('group-local-0'), false);

  const dir = path.join(tempDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'group-local-0.lock'), '999999');
  assert.equal(isLockHeld('group-local-0'), false);
});
