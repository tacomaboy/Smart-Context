import { test, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ensembleHome, jobDir, checkSendable } from '../src/paths.js';

let tempDir;
let oldEnsembleHome;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-test-'));
  oldEnsembleHome = process.env.ENSEMBLE_HOME;
  process.env.ENSEMBLE_HOME = tempDir;
});

afterEach(() => {
  delete process.env.ENSEMBLE_HOME;
  if (oldEnsembleHome !== undefined) {
    process.env.ENSEMBLE_HOME = oldEnsembleHome;
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('checkSendable allows safe files', () => {
  const cwd = tempDir;
  const result = checkSendable(cwd, 'src/a.js');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.abs, path.join(cwd, 'src', 'a.js'));
});

test('checkSendable blocks sensitive files', () => {
  const sensitive = ['.env', '.env.local', 'keys/id_rsa', '.ssh/config', '.git/config', 'server.pem', '../outside.txt'];
  const cwd = tempDir;
  for (const name of sensitive) {
    const result = checkSendable(cwd, name);
    assert.strictEqual(result.ok, false, `Expected ${name} to be blocked`);
    assert.ok(result.reason && typeof result.reason === 'string', 'reason must be a non-empty string');
  }
});

test('checkSendable blocks AWS credentials, credential files, custom id_ keys and uppercase .ENV', () => {
  const cwd = tempDir;
  for (const name of ['.aws/credentials', 'credentials.json', 'id_custom', '.ENV']) {
    const result = checkSendable(cwd, name);
    assert.strictEqual(result.ok, false, `Expected ${name} to be blocked`);
    assert.ok(result.reason && typeof result.reason === 'string', 'reason must be a non-empty string');
  }
});

test('jobDir creates directory and returns correct path', () => {
  const jobId = 'job-1';
  const result = jobDir(jobId);
  const expected = path.join(ensembleHome(), 'jobs', jobId);
  assert.strictEqual(result, expected);
  assert.ok(fs.existsSync(result), 'job directory should exist on disk');
  assert.ok(fs.statSync(result).isDirectory(), 'job path should be a directory');
});
