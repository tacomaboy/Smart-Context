import fs from 'node:fs';
import path from 'node:path';
import { ensembleHome } from './paths.js';

export class LockTimeout extends Error {
  constructor(name, waitMs) {
    super(`Timed out after ${waitMs} ms waiting for lock "${name}"`);
    this.name = 'LockTimeout';
    this.lockName = name;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

let seq = 0;
function uniqueSuffix() {
  return `${process.pid}.${Date.now()}.${seq++}.${Math.random().toString(36).slice(2, 8)}`;
}

const EMPTY_GRACE_MS = 2000;

// Atomic create-with-content: write the pid to a unique temp file, then
// hard-link it into place. link fails with EEXIST if the lock already exists,
// and the lock never appears empty.
function tryCreate(file) {
  const tmp = `${file}.${uniqueSuffix()}.tmp`;
  fs.writeFileSync(tmp, String(process.pid));
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

function tryReclaim(file) {
  let text;
  let mtimeMs;
  try {
    text = fs.readFileSync(file, 'utf8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return; // vanished; next attempt will create it
  }
  const pid = parseInt(text, 10);
  if (Number.isNaN(pid)) {
    // Empty/unparsable: likely mid-write by another process; only stale if old.
    if (Date.now() - mtimeMs < EMPTY_GRACE_MS) return;
  } else if (pidAlive(pid)) {
    return;
  }
  // Take over: rename to a unique name (only one racer can win), then verify
  // what we moved is still the stale lock we examined.
  const moved = `${file}.${uniqueSuffix()}.stale`;
  try {
    fs.renameSync(file, moved);
  } catch {
    return; // someone else reclaimed it
  }
  let movedText = null;
  try {
    movedText = fs.readFileSync(moved, 'utf8');
  } catch {
    // treat as unverifiable
  }
  if (movedText === text) {
    try {
      fs.unlinkSync(moved);
    } catch {
      // ignore
    }
    return;
  }
  // We moved a different (possibly live) lock: put it back if the slot is free.
  try {
    fs.linkSync(moved, file);
  } catch {
    // slot taken again; nothing more to do
  }
  try {
    fs.unlinkSync(moved);
  } catch {
    // ignore
  }
}

function makeRelease(file) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(file);
    } catch {
      // already gone
    }
  };
}

export function isLockHeld(name) {
  const file = path.join(ensembleHome(), 'locks', `${name}.lock`);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  return pidAlive(parseInt(text, 10));
}

export async function acquireLock(name, { waitMs = 0, signal } = {}) {
  const dir = path.join(ensembleHome(), 'locks');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.lock`);
  const deadline = Date.now() + waitMs;

  for (;;) {
    if (tryCreate(file)) return makeRelease(file);
    tryReclaim(file);
    if (tryCreate(file)) return makeRelease(file);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LockTimeout(name, waitMs);
    await sleep(Math.min(500, remaining), signal);
  }
}
