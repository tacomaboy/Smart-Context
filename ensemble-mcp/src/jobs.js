import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireLock, LockTimeout } from './locks.js';
import { killTree } from './proc.js';
import { appendEvent } from './log.js';
import { jobDir } from './paths.js';

const DEFAULT_RUN_MS = 20 * 60 * 1000;
const DEFAULT_RUN_LOCAL_MS = 30 * 60 * 1000;
const DEFAULT_QUEUE_MS = 30 * 60 * 1000;
const MAX_WAIT_SECONDS = 100;
const SLOT_POLL_MS = 100;

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Take any free slot `group-<group>-<n>`; polls until the deadline.
async function acquireSlot(group, concurrency, deadline, signal) {
  const names = Array.from({ length: concurrency }, (_, n) => `group-${group}-${n}`);
  for (;;) {
    for (const name of names) {
      try {
        return await acquireLock(name, { waitMs: 0, signal });
      } catch (err) {
        if (err.name !== 'LockTimeout') throw err;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LockTimeout(`group-${group}`, 0);
    await abortableSleep(Math.min(SLOT_POLL_MS, remaining), signal);
  }
}

export function cwdLockName(cwd) {
  const key = path.resolve(cwd).toLowerCase();
  return `cwd-${crypto.createHash('sha1').update(key).digest('hex')}`;
}

const PREPARE_EXPIRED = Symbol('prepare-expired');

export class JobManager {
  constructor({ config, orchestrator, parentJobId } = {}) {
    this.config = config;
    this.orchestrator = orchestrator ?? config?.defaultOrchestrator ?? 'claude';
    this.parentJobId = parentJobId ?? null;
    this.jobs = new Map();
    this.closed = false;
  }

  // noLocks: a coordinator job (consult/council/review) that only starts and awaits child jobs. It takes no
  // cwd or group lock (its children do), may use a non-adapter `agent` marker, and gets twice the run budget.
  // skipCwdLock: an edit job that does not take the cwd edit lock (orchestrate: its nested Ensemble server runs the
  // edit jobs, which take the lock themselves). It still takes a group slot.
  // parentJobId overrides the manager-level parent for this job's logged events.
  submit({ tool, agent, mode, role, cwd, task, model, prepare, run, noLocks = false, skipCwdLock = false, parentJobId }) {
    if (this.closed) throw new Error('JobManager is shut down');
    const agentDef = this.config.agents[agent] ?? (noLocks ? { id: agent, group: 'ensemble' } : undefined);
    if (!agentDef) throw new Error(`Unknown agent: ${agent}`);
    const timeouts = this.config.timeouts ?? {};
    const isLocal = agentDef.group === 'local';
    const job = {
      job_id: `j_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`,
      tool, agent, mode, role, cwd, task,
      model: model ?? agentDef.model ?? null,
      agentDef,
      prepare,
      run,
      // An agent may set its own runMs (DeepSeek can think for half an hour on a big diff).
      runMs: agentDef.runMs ?? (noLocks
        ? 2 * Math.max(timeouts.run_ms ?? DEFAULT_RUN_MS, timeouts.run_local_ms ?? DEFAULT_RUN_LOCAL_MS)
        : isLocal ? (timeouts.run_local_ms ?? DEFAULT_RUN_LOCAL_MS) : (timeouts.run_ms ?? DEFAULT_RUN_MS)),
      noLocks,
      skipCwdLock,
      parentJobId: parentJobId ?? null,
      queueMs: timeouts.queue_ms ?? DEFAULT_QUEUE_MS,
      status: 'queued',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      result: undefined,
      error: undefined,
      pids: new Set(),
      releases: [],
      abort: new AbortController(),
      final: false,
    };
    job.done = new Promise((resolve) => { job.resolveDone = resolve; });
    job.stopped = new Promise((resolve) => { job.resolveStopped = resolve; });
    this.jobs.set(job.job_id, job);
    this._execute(job).catch((err) => this._finish(job, 'failed', { error: String(err?.message ?? err) }));
    return this._view(job);
  }

  async wait(jobId, seconds) {
    const job = this._get(jobId);
    if (!job.final) {
      const secs = Math.min(Math.max(Number(seconds) || 0, 0), MAX_WAIT_SECONDS);
      let timer;
      await Promise.race([
        job.done,
        new Promise((resolve) => { timer = setTimeout(resolve, secs * 1000); }),
      ]);
      clearTimeout(timer);
    }
    return this._view(job);
  }

  async cancel(jobId) {
    const job = this._get(jobId);
    await this._stop(job, 'cancelled', 'cancelled by caller');
    return this._view(job);
  }

  list() {
    return [...this.jobs.values()].map((j) => this._view(j));
  }

  async shutdown() {
    this.closed = true;
    await Promise.all([...this.jobs.values()].map((j) => this._stop(j, 'killed', 'server shut down')));
  }

  recordVerdict(jobId, { accepted, note } = {}) {
    const job = this._get(jobId);
    appendEvent({ ...this._baseEvent(job), event: 'verdict', accepted, note });
  }

  _get(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job: ${jobId}`);
    return job;
  }

  _view(job) {
    const view = {
      job_id: job.job_id,
      status: job.status,
      agent: job.agent,
      model: job.result?.model ?? job.model,
      elapsed_ms: (job.finishedAt ?? Date.now()) - job.createdAt,
    };
    if (job.result !== undefined) view.result = job.result;
    if (job.error !== undefined) view.error = job.error;
    return view;
  }

  _baseEvent(job) {
    return {
      job_id: job.job_id,
      tool: job.tool,
      agent: job.agent,
      model: job.model,
      mode: job.mode,
      role: job.role,
      cwd: job.cwd,
      task: String(job.task ?? '').slice(0, 500),
      orchestrator: this.orchestrator,
      parent_job_id: job.parentJobId ?? this.parentJobId,
    };
  }

  // Record the final state exactly once, then free locks and wake waiters.
  _finish(job, status, { result, error } = {}) {
    if (job.final) return;
    job.final = true;
    job.status = status;
    job.finishedAt = Date.now();
    if (result !== undefined) job.result = result;
    if (error !== undefined) job.error = error;
    try {
      if (result?.text !== undefined) {
        fs.writeFileSync(path.join(jobDir(job.job_id), 'output.txt'), String(result.text));
      }
      const evt = {
        ...this._baseEvent(job),
        event: status === 'skipped' ? 'skipped' : 'finish',
        status,
        model: result?.model ?? job.model,
        queue_ms: (job.startedAt ?? job.finishedAt) - job.createdAt,
        duration_ms: job.startedAt ? job.finishedAt - job.startedAt : 0,
        tokens_in: result?.tokensIn,
        tokens_out: result?.tokensOut,
        cost_usd: result?.costUsd,
        billing: result?.billing,
        error,
      };
      appendEvent(evt);
    } catch (err) {
      job.error ??= `logging failed: ${err.message}`;
    }
    job.resolveStopped();
  }

  async _releaseLocks(job) {
    const releases = job.releases.splice(0);
    for (const release of releases.reverse()) release();
  }

  // Mark the job over, kill its processes, release locks. Idempotent.
  async _stop(job, status, error) {
    if (job.final) {
      await job.done;
      return;
    }
    this._finish(job, status, { error });
    job.abort.abort(new Error(error));
    await Promise.all([...job.pids].map((pid) => killTree(pid)));
    await this._releaseLocks(job);
    job.resolveDone();
  }

  async _execute(job) {
    const { agentDef, abort } = job;
    const deadline = job.createdAt + job.queueMs;

    // Locks: cwd first (edit jobs only), then a group slot, so a job waiting for
    // its cwd does not occupy a slot.
    try {
      if (!job.noLocks) {
        if (job.mode === 'edit' && !job.skipCwdLock) {
          const name = cwdLockName(job.cwd);
          const left = Math.max(deadline - Date.now(), 0);
          job.releases.push(await acquireLock(name, { waitMs: left, signal: abort.signal }));
          if (job.final) return this._releaseLocks(job);
        }
        job.releases.push(await acquireSlot(agentDef.group, agentDef.concurrency, deadline, abort.signal));
        if (job.final) return this._releaseLocks(job);
      }
    } catch (err) {
      if (!job.final) {
        if (err.name === 'LockTimeout') {
          this._finish(job, 'skipped', { error: `queue wait exceeded ${job.queueMs} ms` });
        } else {
          this._finish(job, 'failed', { error: String(err?.message ?? err) });
        }
        await this._releaseLocks(job);
        job.resolveDone();
      }
      return;
    }

    // From here on, locks are always released and done always resolves (finally),
    // unless _stop owns the teardown (job already final when we get there).
    let selfFinished = false;
    let timer;
    try {
      job.status = 'running';
      job.startedAt = Date.now();
      appendEvent({ ...this._baseEvent(job), event: 'start' });

      const ctx = {
        signal: abort.signal,
        jobId: job.job_id,
        dir: jobDir(job.job_id),
        onPid: (pid) => {
          if (job.final) {
            Promise.resolve(killTree(pid)).catch(() => {});
          } else {
            job.pids.add(pid);
          }
        },
      };

      if (job.prepare) {
        // Prepare counts as queue time, so it is bounded by the queue deadline.
        const prep = Promise.resolve().then(() => job.prepare(ctx));
        prep.catch(() => {});
        let qt;
        const expired = new Promise((resolve) => {
          qt = setTimeout(() => resolve(PREPARE_EXPIRED), Math.max(deadline - Date.now(), 0));
        });
        let r;
        try {
          r = await Promise.race([prep, job.stopped, expired]);
        } finally {
          clearTimeout(qt);
        }
        if (r === PREPARE_EXPIRED && !job.final) {
          selfFinished = true;
          const msg = `queue wait exceeded ${job.queueMs} ms (prepare did not finish)`;
          this._finish(job, 'skipped', { error: msg });
          abort.abort(new Error(msg));
          await Promise.all([...job.pids].map((pid) => Promise.resolve(killTree(pid)).catch(() => {})));
          return;
        }
        if (job.final) return;
      }
      // Run timeout starts only now: lock waits and prepare counted as queue time.
      timer = setTimeout(() => {
        this._stop(job, 'timed_out', `run exceeded ${job.runMs} ms`).catch(() => {});
      }, job.runMs);
      const result = await Promise.race([job.run(ctx), job.stopped]);
      if (job.final) return;
      if (!result || typeof result !== 'object') throw new Error('run() returned no result');
      selfFinished = true;
      this._finish(job, 'done', { result });
    } catch (err) {
      if (!job.final) {
        selfFinished = true;
        this._finish(job, 'failed', { error: String(err?.message ?? err) });
      }
    } finally {
      clearTimeout(timer);
      if (selfFinished) {
        await this._releaseLocks(job);
        job.resolveDone();
      }
    }
  }
}
