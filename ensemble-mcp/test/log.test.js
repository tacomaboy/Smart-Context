import { test, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { appendEvent, readEvents } from '../src/log.js';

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

test('readEvents returns empty array when no events exist', () => {
  const events = readEvents();
  assert.deepStrictEqual(events, []);
});

test('appendEvent and readEvents work together', () => {
  const evt1 = { job_id: '1', agent: 'claude', status: 'start' };
  const evt2 = { job_id: '1', agent: 'codex', status: 'finish' };

  appendEvent(evt1);
  appendEvent(evt2);

  const events = readEvents();
  assert.strictEqual(events.length, 2);

  const [e1, e2] = events;
  assert.ok(e1.ts && typeof e1.ts === 'string');
  assert.ok(e2.ts && typeof e2.ts === 'string');

  const { ts: _t1, ...rest1 } = e1;
  const { ts: _t2, ...rest2 } = e2;
  assert.deepStrictEqual(rest1, evt1);
  assert.deepStrictEqual(rest2, evt2);
});

test('readEvents filters by agent', () => {
  appendEvent({ job_id: '1', agent: 'claude', status: 'start' });
  appendEvent({ job_id: '1', agent: 'codex', status: 'finish' });

  const codexEvents = readEvents({ agent: 'codex' });
  assert.strictEqual(codexEvents.length, 1);
  assert.strictEqual(codexEvents[0].agent, 'codex');
});

test('calls.jsonl file is valid JSONL', () => {
  const logPath = path.join(tempDir, 'calls.jsonl');
  appendEvent({ job_id: '1', agent: 'test', status: 'start' });
  appendEvent({ job_id: '1', agent: 'test', status: 'end' });

  assert.ok(fs.existsSync(logPath));
  const content = fs.readFileSync(logPath, 'utf8');
  const lines = content.split('\n').filter(line => line.trim() !== '');
  assert.strictEqual(lines.length, 2);

  for (const line of lines) {
    const evt = JSON.parse(line);
    assert.ok(evt.ts && typeof evt.ts === 'string');
    assert.ok(evt.job_id === '1');
    assert.ok(evt.agent === 'test');
    assert.ok(evt.status === 'start' || evt.status === 'end');
  }
});
