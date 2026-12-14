import { test, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { JobManager } from '../src/jobs.js';
import { readEvents } from '../src/log.js';

let tempDir;
let oldHome;
let managers;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-jobs-'));
  oldHome = process.env.ENSEMBLE_HOME;
  process.env.ENSEMBLE_HOME = tempDir;
  managers = [];
});

afterEach(async () => {
  for (const m of managers) await m.shutdown();
  if (oldHome === undefined) delete process.env.ENSEMBLE_HOME;
  else process.env.ENSEMBLE_HOME = oldHome;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeManager({ concurrency = 1, timeouts = {}, orchestrator = 'claude', parentJobId } = {}) {
  const config = {
    agents: {
      a: { id: 'a', kind: 'agent', adapter: 'claude', group: `g-${path.basename(tempDir)}`, concurrency, model: 'm1' },
    },
    defaultOrchestrator: 'claude',
    prices: {},
    timeouts: { run_ms: 5000, run_local_ms: 5000, queue_ms: 5000, ...timeouts },
  };
  const m = new JobManager({ config, orchestrator, parentJobId });
  managers.push(m);
  return m;
}

function submit(m, run, extra = {}) {
  return m.submit({ tool: 'delegate', agent: 'a', mode: 'readonly', role: 'worker', cwd: tempDir, task: 't', run, ...extra });
}

const ok = (text = 'hi') => async () => ({ text, billing: 'subscription' });

test('fast job returns done within wait', async () => {
  const m = makeManager();
  const job = submit(m, ok('hello'));
  const view = await m.wait(job.job_id, 5);
  assert.equal(view.status, 'done');
  assert.equal(view.result.text, 'hello');
  assert.equal(view.agent, 'a');
  assert.equal(view.model, 'm1');
  assert.equal(fs.readFileSync(path.join(tempDir, 'jobs', job.job_id, 'output.txt'), 'utf8'), 'hello');
});

test('slow job returns running then done', async () => {
  const m = makeManager();
  const job = submit(m, async () => { await sleep(1500); return { text: 'late', billing: 'subscription' }; });
  const v1 = await m.wait(job.job_id, 0.3);
  assert.equal(v1.status, 'running');
  const v2 = await m.wait(job.job_id, 5);
  assert.equal(v2.status, 'done');
});

test('group concurrency 1 serialises', async () => {
  const m = makeManager({ concurrency: 1 });
  let active = 0;
  let maxActive = 0;
  const run = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(300);
    active--;
    return { text: 'x', billing: 'subscription' };
  };
  const jobs = [submit(m, run), submit(m, run)];
  const views = await Promise.all(jobs.map((j) => m.wait(j.job_id, 10)));
  assert.deepEqual(views.map((v) => v.status), ['done', 'done']);
  assert.equal(maxActive, 1);
});

test('concurrency 2 runs two at once', async () => {
  const m = makeManager({ concurrency: 2 });
  let active = 0;
  let maxActive = 0;
  const run = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(500);
    active--;
    return { text: 'x', billing: 'subscription' };
  };
  const jobs = [submit(m, run), submit(m, run)];
  await Promise.all(jobs.map((j) => m.wait(j.job_id, 10)));
  assert.equal(maxActive, 2);
});

test('two edit jobs same cwd serialise, readonly does not', async () => {
  const m = makeManager({ concurrency: 3 });
  let active = 0;
  let maxActive = 0;
  const run = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(400);
    active--;
    return { text: 'x', billing: 'subscription' };
  };
  const e = [submit(m, run, { mode: 'edit' }), submit(m, run, { mode: 'edit' })];
  await Promise.all(e.map((j) => m.wait(j.job_id, 10)));
  assert.equal(maxActive, 1);

  maxActive = 0;
  const r = [submit(m, run), submit(m, run)];
  await Promise.all(r.map((j) => m.wait(j.job_id, 10)));
  assert.equal(maxActive, 2);
});

test('run timeout gives timed_out', async () => {
  const m = makeManager({ timeouts: { run_ms: 200 } });
  const job = submit(m, () => new Promise(() => {}));
  const view = await m.wait(job.job_id, 5);
  assert.equal(view.status, 'timed_out');
  assert.ok(view.error);
});

test('prepare time counts as queue time, not run time', async () => {
  const m = makeManager({ timeouts: { run_ms: 300 } });
  const job = submit(m, ok(), { prepare: async () => { await sleep(600); } });
  const view = await m.wait(job.job_id, 5);
  assert.equal(view.status, 'done');
});

test('prepare failure gives failed and run is not called', async () => {
  const m = makeManager();
  let ran = false;
  const job = submit(m, async () => { ran = true; return { text: 'x', billing: 'subscription' }; }, {
    prepare: async () => { throw new Error('server down'); },
  });
  const view = await m.wait(job.job_id, 5);
  assert.equal(view.status, 'failed');
  assert.match(view.error, /server down/);
  assert.equal(ran, false);
});

test('run rejection gives failed', async () => {
  const m = makeManager();
  const job = submit(m, async () => { throw new Error('boom'); });
  const view = await m.wait(job.job_id, 5);
  assert.equal(view.status, 'failed');
  assert.match(view.error, /boom/);
});

test('queue cap gives skipped', async () => {
  const m = makeManager({ concurrency: 1, timeouts: { queue_ms: 300 } });
  const first = submit(m, async () => { await sleep(1500); return { text: 'x', billing: 'subscription' }; });
  await sleep(100);
  const second = submit(m, ok());
  const v = await m.wait(second.job_id, 5);
  assert.equal(v.status, 'skipped');
  const events = readEvents().filter((e) => e.job_id === second.job_id);
  assert.deepEqual(events.map((e) => e.event), ['skipped']);
  await m.wait(first.job_id, 5);
});

test('cancel kills a running job and frees the slot', async () => {
  const m = makeManager({ concurrency: 1 });
  let sawAbort = false;
  const job = submit(m, (ctx) => new Promise(() => { ctx.signal.addEventListener('abort', () => { sawAbort = true; }); }));
  await sleep(200);
  assert.equal((await m.wait(job.job_id, 0)).status, 'running');
  const after = await m.cancel(job.job_id);
  assert.equal(after.status, 'cancelled');
  assert.equal(sawAbort, true);
  const next = submit(m, ok());
  assert.equal((await m.wait(next.job_id, 5)).status, 'done');
});

test('cancel a queued job', async () => {
  const m = makeManager({ concurrency: 1 });
  submit(m, () => new Promise(() => {}));
  await sleep(100);
  const queued = submit(m, ok());
  await sleep(100);
  assert.equal((await m.wait(queued.job_id, 0)).status, 'queued');
  assert.equal((await m.cancel(queued.job_id)).status, 'cancelled');
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('shutdown kills running jobs', async () => {
  const m = makeManager();
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  const pid = child.pid;
  const job = submit(m, (ctx) => { ctx.onPid(pid); return new Promise(() => {}); });
  await sleep(300);
  assert.ok(alive(pid));
  await m.shutdown();
  assert.equal((await m.wait(job.job_id, 0)).status, 'killed');
  await sleep(300);
  assert.equal(alive(pid), false);
});

test('log has start and finish with orchestrator', async () => {
  const m = makeManager({ orchestrator: 'codex', parentJobId: 'parent-1' });
  const job = submit(m, async () => ({ text: 'x', model: 'm2', tokensIn: 3, tokensOut: 4, costUsd: 0.5, billing: 'api' }), { task: 'z'.repeat(800) });
  await m.wait(job.job_id, 5);
  m.recordVerdict(job.job_id, { accepted: 'partial', note: 'meh' });
  const events = readEvents().filter((e) => e.job_id === job.job_id);
  assert.deepEqual(events.map((e) => e.event), ['start', 'finish', 'verdict']);
  const fin = events[1];
  assert.equal(fin.orchestrator, 'codex');
  assert.equal(fin.parent_job_id, 'parent-1');
  assert.equal(fin.status, 'done');
  assert.equal(fin.model, 'm2');
  assert.equal(fin.tokens_in, 3);
  assert.equal(fin.tokens_out, 4);
  assert.equal(fin.cost_usd, 0.5);
  assert.equal(fin.billing, 'api');
  assert.equal(fin.task.length, 500);
  assert.equal(typeof fin.duration_ms, 'number');
  assert.equal(events[0].orchestrator, 'codex');
  assert.equal(events[2].accepted, 'partial');
});

test('list returns views and unknown job id throws', async () => {
  const m = makeManager();
  const job = submit(m, ok());
  await m.wait(job.job_id, 5);
  assert.equal(m.list().length, 1);
  await assert.rejects(() => m.wait('nope', 0), /unknown job/i);
});

test('throw after locks are acquired still releases locks and resolves done', async () => {
  const m = makeManager({ concurrency: 1 });
  // A task whose toString throws makes the start event fail after the slot is held.
  const bad = submit(m, ok(), { task: { toString() { throw new Error('bad task'); } } });
  const v = await m.wait(bad.job_id, 5);
  assert.equal(v.status, 'failed');
  assert.match(v.error, /bad task/);
  const cancelled = await Promise.race([m.cancel(bad.job_id), sleep(2000).then(() => 'hung')]);
  assert.notEqual(cancelled, 'hung');
  const next = submit(m, ok());
  assert.equal((await m.wait(next.job_id, 5)).status, 'done');
});

test('hanging prepare is bounded by queue cap and ends skipped', async () => {
  const m = makeManager({ concurrency: 1, timeouts: { queue_ms: 300 } });
  let aborted = false;
  const job = submit(m, ok(), {
    prepare: (ctx) => new Promise(() => { ctx.signal.addEventListener('abort', () => { aborted = true; }); }),
  });
  const v = await m.wait(job.job_id, 5);
  assert.equal(v.status, 'skipped');
  assert.match(v.error, /queue wait exceeded/);
  assert.equal(aborted, true);
  const next = submit(m, ok());
  assert.equal((await m.wait(next.job_id, 5)).status, 'done');
});

test('noLocks coordinator job takes no slot, accepts a marker agent and logs its own parent', async () => {
  const m = makeManager({ concurrency: 1 });
  const slow = submit(m, async () => { await sleep(300); return { text: 'x' }; });
  await sleep(50);
  assert.equal((await m.wait(slow.job_id, 0)).status, 'running'); // holds the only slot of its group
  const coord = m.submit({
    tool: 'consult', agent: 'ensemble', mode: 'readonly', cwd: tempDir, task: 'q', noLocks: true, parentJobId: 'j_outer',
    run: async () => ({ text: 'coordinated' }),
  });
  const view = await m.wait(coord.job_id, 2);
  assert.equal(view.status, 'done'); // not queued behind the slot
  assert.equal(view.result.text, 'coordinated');
  const evt = readEvents().find((e) => e.event === 'finish' && e.job_id === coord.job_id);
  assert.equal(evt.parent_job_id, 'j_outer');
  assert.throws(() => m.submit({ tool: 'consult', agent: 'ensemble', mode: 'readonly', cwd: tempDir, task: 'q', run: async () => ({}) }), /Unknown agent/);
});

test('skipCwdLock edit job does not block a normal edit job on the same cwd', async () => {
  const m = makeManager({ concurrency: 2 });
  let release;
  const gate = new Promise((r) => { release = r; });
  const orch = submit(m, async () => { await gate; return { text: 'orch', billing: 'subscription' }; }, { mode: 'edit', skipCwdLock: true });
  await sleep(200);
  const worker = submit(m, ok('worker'), { mode: 'edit' });
  const view = await m.wait(worker.job_id, 3);
  assert.equal(view.status, 'done'); // not queued behind the orchestrator
  assert.equal((await m.wait(orch.job_id, 0.2)).status, 'running');
  release();
  assert.equal((await m.wait(orch.job_id, 3)).status, 'done');
});

test("an agent's own runMs replaces the global run timeout", async () => {
  const m = makeManager({ timeouts: { run_ms: 150 } });
  m.config.agents.a.runMs = 3000;
  const slow = submit(m, async () => { await sleep(500); return { text: 'late', billing: 'subscription' }; });
  assert.equal((await m.wait(slow.job_id, 5)).status, 'done');

  const m2 = makeManager({ timeouts: { run_ms: 5000 } });
  m2.config.agents.a.runMs = 150;
  const stuck = submit(m2, () => new Promise(() => {}));
  assert.equal((await m2.wait(stuck.job_id, 5)).status, 'timed_out');
});
