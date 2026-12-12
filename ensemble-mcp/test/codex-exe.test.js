import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultCodexExe } from '../src/adapters/codex.js';

const fallback = path.join(os.homedir(), '.codex', '.sandbox-bin', 'codex.exe');

test('ENSEMBLE_CODEX_EXE wins over the resolver', async () => {
  const exe = await defaultCodexExe({ env: { ENSEMBLE_CODEX_EXE: 'X:\custom\codex.exe' }, resolver: async () => { throw new Error('not called'); } });
  assert.equal(exe, 'X:\custom\codex.exe');
});

test('resolver result is used when the file exists', async () => {
  const loc = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-'));
  fs.mkdirSync(path.join(loc, 'app', 'resources'), { recursive: true });
  const want = path.join(loc, 'app', 'resources', 'codex.exe');
  fs.writeFileSync(want, '');
  assert.equal(await defaultCodexExe({ env: {}, resolver: async () => loc }), want);
});

test('falls back when the resolver returns nothing or the file is missing', async () => {
  assert.equal(await defaultCodexExe({ env: {}, resolver: async () => null }), fallback);
  assert.equal(await defaultCodexExe({ env: {}, resolver: async () => path.join(os.tmpdir(), 'no-such-app-dir') }), fallback);
});
