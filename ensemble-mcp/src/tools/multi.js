// Multi-model tools: consult, council, review. Each is a coordinator ("parent") job on the shared JobManager
// that starts its children through startAgentJob (the same dispatcher delegate uses), always readonly, and
// builds one markdown result. Partial failure is reported per agent; nothing retries.
import { z } from 'zod';
import { checkSendable } from '../paths.js';
import { runProcess } from '../proc.js';
import { clampWait, coreState, safe, startAgentJob } from './core.js';

const COORDINATOR = 'ensemble';
const MAX_DIFF_CHARS = 300_000;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const isFinal = (status) => status !== 'queued' && status !== 'running';

function uniqueAgents(agents) {
  const ids = [...new Set(agents ?? [])];
  const { config } = coreState();
  for (const id of ids) {
    if (!config.agents[id]) throw new Error(`Unknown agent "${id}". Available: ${Object.keys(config.agents).join(', ')}`);
  }
  return ids;
}

function refuseTooDeep() {
  const { depth } = coreState();
  if (depth >= 2) {
    throw new Error(`Refused: ENSEMBLE_DEPTH is ${depth}; at depth 2 or more every job-creating tool is refused. Do the work yourself.`);
  }
}

/**
 * Run one round: start every spec as a readonly child of `parent`, wait for all, and return
 * [{agent, view}] in spec order. A child that cannot even start is reported as failed.
 * Children are cancelled when the parent is (signal abort).
 */
async function runRound(ctx, tool, specs) {
  const { jobs } = coreState();
  const started = specs.map((spec) => {
    try {
      const view = startAgentJob({
        tool, agent: spec.agent, task: spec.task, cwd: spec.cwd, files: spec.files ?? [],
        role: spec.role, mode: 'readonly', parentJobId: ctx.jobId,
      });
      return { agent: spec.agent, id: view.job_id };
    } catch (err) {
      return { agent: spec.agent, failed: { job_id: null, status: 'failed', agent: spec.agent, error: String(err?.message ?? err) } };
    }
  });

  const cancelAll = () => {
    for (const s of started) if (s.id) jobs.cancel(s.id).catch(() => {});
  };
  if (ctx.signal.aborted) cancelAll();
  ctx.signal.addEventListener('abort', cancelAll, { once: true });
  try {
    return await Promise.all(started.map(async (s) => {
      if (s.failed) return { agent: s.agent, view: s.failed };
      for (;;) {
        const view = await jobs.wait(s.id, 100);
        if (isFinal(view.status)) return { agent: s.agent, view };
      }
    }));
  } finally {
    ctx.signal.removeEventListener('abort', cancelAll);
  }
}

const answered = (r) => r.view.status === 'done' && typeof r.view.result?.text === 'string';

function section({ agent, view }) {
  if (view.status === 'done' && view.result) {
    const model = view.result.model ?? view.model;
    const note = view.result.note ? `\n\n_Note: ${view.result.note}_` : '';
    return `### ${agent}${model ? ` (${model})` : ''}\n\n${view.result.text}${note}`;
  }
  return `### ${agent}: ${view.status}: ${view.error ?? 'no result'}`;
}

const childRefs = (...rounds) => rounds.flat().map(({ agent, view }) => ({ agent, job_id: view.job_id, status: view.status }));

/** Submit the coordinator job and wait like delegate does. */
async function startCoordinator({ tool, task, cwd, wait_seconds }, run) {
  refuseTooDeep();
  const { jobs, getClientName } = coreState();
  const clientName = getClientName();
  if (clientName) jobs.orchestrator = clientName;
  const parent = jobs.submit({
    tool, agent: COORDINATOR, mode: 'readonly', cwd, task, noLocks: true,
    run: (ctx) => run(ctx),
  });
  return jobs.wait(parent.job_id, clampWait(wait_seconds));
}

function requireAnyAnswer(rounds, text) {
  if (!rounds.flat().some(answered)) throw new Error(`No agent returned an answer.\n\n${text}`);
}

export function round2Prompt(question, others) {
  const blocks = others.map((text, i) => `Answer ${LETTERS[i]}:\n${text}`).join('\n\n');
  return [
    `Question:\n${question}`,
    '',
    'Other participants answered this question as follows (anonymised):',
    '',
    blocks,
    '',
    'Give your final position. Begin with one line: "FINAL: agree", "FINAL: disagree" or "FINAL: partly" (overall, relative to the other answers). ' +
      `Then say whether you agree or disagree with each answer (${others.map((_, i) => LETTERS[i]).join(', ')}) and why, and finish with your own answer.`,
  ].join('\n');
}

export function tallyPositions(round) {
  const counts = { agree: 0, disagree: 0, partly: 0, unclear: 0 };
  for (const r of round.filter(answered)) {
    const m = /^\s*\**FINAL\**\s*:\s*\**\s*(agree|disagree|partly)/im.exec(r.view.result.text);
    counts[m ? m[1].toLowerCase() : 'unclear'] += 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return `Tally: ${counts.agree} agree, ${counts.disagree} disagree, ${counts.partly} partly, ${counts.unclear} unclear (${total} final position${total === 1 ? '' : 's'})`;
}

async function runConsult(ctx, { question, agents, files, cwd }) {
  const round = await runRound(ctx, 'consult', agents.map((agent) => ({ agent, task: question, cwd, files, role: 'consultant' })));
  const text = round.map(section).join('\n\n');
  requireAnyAnswer([round], text);
  return { text, children: childRefs(round) };
}

async function runCouncil(ctx, { question, agents, files, cwd, rounds }) {
  const r1 = await runRound(ctx, 'council', agents.map((agent) => ({ agent, task: question, cwd, files, role: 'consultant' })));
  const parts = ['## Round 1', r1.map(section).join('\n\n')];
  requireAnyAnswer([r1], parts.join('\n\n'));

  const okR1 = r1.filter(answered);
  let r2 = [];
  if (rounds < 2) {
    // single round requested: nothing more to do
  } else if (okR1.length < 2) {
    parts.push(`## Round 2\n\nSkipped: only ${okR1.length} agent answered round 1, so there is nothing to compare.`);
  } else if (ctx.signal.aborted) {
    parts.push('## Round 2\n\nSkipped: the job was cancelled.');
  } else {
    r2 = await runRound(ctx, 'council', okR1.map((self) => ({
      agent: self.agent,
      task: round2Prompt(question, okR1.filter((o) => o !== self).map((o) => o.view.result.text)),
      cwd, files, role: 'consultant',
    })));
    parts.push('## Round 2: final positions', r2.map(section).join('\n\n'), tallyPositions(r2));
  }
  return { text: parts.join('\n\n'), children: childRefs(r1, r2) };
}

function diffArgs(target) {
  if (target === 'working') return [];
  if (target === 'staged') return ['--staged'];
  if (typeof target === 'string' && /^[\w./~^@{}-]+\.\.\.?[\w./~^@{}-]*$/.test(target) && !target.startsWith('-')) return [target];
  throw new Error(`Invalid review target "${target}": use "working", "staged", "<a>..<b>", or a list of file paths`);
}

async function git(cwd, args, signal) {
  const r = await runProcess({ exe: 'git', args, cwd, signal });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout;
}

async function runReview(ctx, { target, agents, cwd, focus }) {
  const { config } = coreState();
  const focusLine = focus ? ` Focus on: ${focus}.` : '';
  let files = [];
  let task;
  let sensitive = [];
  if (Array.isArray(target)) {
    if (!target.length) throw new Error('target must name at least one file');
    files = target;
    task = `Review the attached files.${focusLine}`;
  } else {
    const args = diffArgs(target);
    const diff = await git(cwd, ['diff', '--no-color', ...args, '--'], ctx.signal);
    if (!diff.trim()) throw new Error(`Nothing to review: "git diff ${args.join(' ')}" is empty`);
    if (diff.length > MAX_DIFF_CHARS) throw new Error(`The diff is ${diff.length} characters (limit ${MAX_DIFF_CHARS}); review a narrower target or pass file paths`);
    const names = (await git(cwd, ['diff', '--relative', '--name-only', ...args, '--'], ctx.signal)).split('\n').filter(Boolean);
    sensitive = names.filter((n) => !checkSendable(cwd, n).ok);
    task = `Review this change.${focusLine}\n\n\`\`\`diff\n${diff}\n\`\`\``;
  }

  // Chat agents send the diff to a model server; hold it back from them if it touches files that must not be sent.
  const blocked = [];
  const specs = [];
  for (const agent of agents) {
    if (sensitive.length && config.agents[agent].kind === 'chat') blocked.push(agent);
    else specs.push({ agent, task, cwd, files, role: 'reviewer' });
  }
  const round = await runRound(ctx, 'review', specs);
  const skipped = blocked.map((agent) => `### ${agent}: skipped: the diff touches files that may not be sent to a chat agent: ${sensitive.join(', ')}`);
  const text = [...round.map(section), ...skipped].join('\n\n');
  requireAnyAnswer([round], text);
  return { text, children: childRefs(round) };
}

export function registerMultiTools(mcp) {
  const waitField = z.number().optional().describe('Default 45, maximum 100');
  const agentsField = z.array(z.string()).min(1).describe('Agent ids, e.g. ["deepseek", "codex"]');

  mcp.registerTool('consult', {
    description: 'Ask the same question to several agents in parallel (all readonly). Returns each answer labelled by agent and model; failed agents are labelled too. Returns {job_id, status:"running"} if not done within wait_seconds.',
    inputSchema: {
      question: z.string(),
      agents: agentsField,
      files: z.array(z.string()).optional().describe('Files under cwd; inlined for chat agents'),
      cwd: z.string().optional().describe('Working directory (absolute path); defaults to the server\'s'),
      wait_seconds: waitField,
    },
  }, safe(async ({ question, agents, files, cwd, wait_seconds }) => {
    const ids = uniqueAgents(agents);
    const dir = cwd ?? process.cwd();
    return startCoordinator({ tool: 'consult', task: question, cwd: dir, wait_seconds },
      (ctx) => runConsult(ctx, { question, agents: ids, files, cwd: dir }));
  }));

  mcp.registerTool('council', {
    description: 'Consult several agents, then show each the others\' anonymised answers for a final position (agree/disagree). Returns all positions plus a tally; you write the synthesis. Round 2 runs only if at least two agents answered round 1.',
    inputSchema: {
      question: z.string(),
      agents: agentsField,
      files: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      rounds: z.number().int().min(1).max(2).optional().describe('1 = consult only, 2 (default) adds final positions'),
      wait_seconds: waitField,
    },
  }, safe(async ({ question, agents, files, cwd, rounds = 2, wait_seconds }) => {
    const ids = uniqueAgents(agents);
    const dir = cwd ?? process.cwd();
    return startCoordinator({ tool: 'council', task: question, cwd: dir, wait_seconds },
      (ctx) => runCouncil(ctx, { question, agents: ids, files, cwd: dir, rounds }));
  }));

  mcp.registerTool('review', {
    description: 'Send a git diff (target "working", "staged" or "<a>..<b>") or a list of files to several reviewer agents (all readonly). Returns findings per agent.',
    inputSchema: {
      target: z.union([z.string(), z.array(z.string())]).describe('"working", "staged", "<a>..<b>", or file paths under cwd'),
      agents: agentsField,
      cwd: z.string().describe('Git repository or working directory (absolute path)'),
      focus: z.string().optional(),
      wait_seconds: waitField,
    },
  }, safe(async ({ target, agents, cwd, focus, wait_seconds }) => {
    const ids = uniqueAgents(agents);
    return startCoordinator({ tool: 'review', task: `review ${Array.isArray(target) ? target.join(', ') : target}`, cwd, wait_seconds },
      (ctx) => runReview(ctx, { target, agents: ids, cwd, focus }));
  }));
}
