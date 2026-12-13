// Core tools: delegate, job, jobs, verdict, stats, guide, plus startAgentJob, the single dispatcher
// that every job-creating tool (delegate now; consult/council/review/orchestrate later) goes through.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readEvents } from '../log.js';
import { chatRun, getDeployKey, prepareFor as chatPrepare } from '../adapters/chat.js';
import { codexRun, prepareFor as codexPrepare } from '../adapters/codex.js';
import { claudeRun, prepareFor as claudePrepare } from '../adapters/claude.js';
import { localClaudeRun, prepareFor as localClaudePrepare } from '../adapters/localClaude.js';
import { agentAvailability, isLocalSlotBusy, loadTuning, renderGuidePolicy, resolveDeepseekModel } from '../tuning.js';

const ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const DEFAULT_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 100;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const ADAPTERS = {
  chat: { run: chatRun, prepareFor: chatPrepare },
  codex: { run: codexRun, prepareFor: codexPrepare },
  claude: { run: claudeRun, prepareFor: claudePrepare },
  'claude-local': { run: localClaudeRun, prepareFor: localClaudePrepare },
};

let state = null;

/** Wire the dispatcher to a config, a JobManager and the nesting depth. Call once at startup. */
export function initCore({ config, jobs, depth = 0, getClientName = () => undefined }) {
  state = { config, jobs, depth, getClientName };
}

function core() {
  if (!state) throw new Error('Core is not initialised (call initCore first)');
  return state;
}

export function currentDepth() {
  return core().depth;
}

export function clampWait(seconds, fallback = DEFAULT_WAIT_SECONDS) {
  const n = seconds === undefined || seconds === null ? fallback : Number(seconds);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, 0), MAX_WAIT_SECONDS);
}

export function loadRolePrompt(role) {
  if (!role) return undefined;
  if (!/^[a-z0-9-]+$/i.test(role)) throw new Error(`Invalid role "${role}"`);
  const file = path.join(ROOT, 'prompts', 'roles', `${role}.md`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Unknown role "${role}"`);
    throw err;
  }
}

/**
 * Validate and start a job on an agent. Returns the job view ({job_id, status, ...}); callers wait on it.
 * params: {tool, agent, task, cwd, mode, model?, effort?, role?, files?, parentJobId?}
 * (parentJobId is the coordinator job that started this one; it is logged as parent_job_id.)
 * (Nesting parentage travels by env: adapters pass ENSEMBLE_PARENT_JOB=<job id> to the child, and a nested
 * server's JobManager stamps it on every event as parent_job_id.)
 */
export function startAgentJob(params) {
  const { config, jobs, depth, getClientName } = core();
  const { tool = 'delegate', agent, task, cwd, model, effort, role, files = [] } = params;

  if (depth >= 2) {
    throw new Error(`Refused: ENSEMBLE_DEPTH is ${depth}; at depth 2 or more every job-creating tool is refused. Do the work yourself.`);
  }
  const agentDef = config.agents[agent];
  if (!agentDef) {
    throw new Error(`Unknown agent "${agent}". Available: ${Object.keys(config.agents).join(', ')}`);
  }
  if (!task || !String(task).trim()) throw new Error('task is required');
  if (effort && !EFFORTS.includes(effort)) throw new Error(`Invalid effort "${effort}"; expected one of: ${EFFORTS.join(', ')}`);
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
  const absCwd = path.resolve(cwd);

  const isChat = agentDef.kind === 'chat';
  const isLocal = agentDef.group === 'local';
  const mode = isChat ? 'readonly' : (params.mode ?? 'edit');
  if (mode !== 'edit' && mode !== 'readonly') throw new Error(`Invalid mode "${mode}"`);
  const rolePrompt = loadRolePrompt(role);

  const adapter = ADAPTERS[agentDef.adapter];
  if (!adapter) throw new Error(`No adapter "${agentDef.adapter}" for agent "${agent}"`);

  const tuning = loadTuning({ agentIds: Object.keys(config.agents) });
  const avail = agentAvailability(tuning, agent);
  const resolvedModel =
    agentDef.group === 'deepseek'
      ? resolveDeepseekModel(tuning, { tool, role, explicitModel: model })
      : model;
  const deployDef = config.agents.deploy;
  const offloadFlashToDeploy =
    agentDef.group === 'deepseek' &&
    resolvedModel === 'deepseek-flash' &&
    deployDef &&
    agentAvailability(tuning, 'deploy').available &&
    Boolean(getDeployKey());
  const runDef = offloadFlashToDeploy
    ? { ...agentDef, baseUrls: deployDef.baseUrls, apiKeyEnv: deployDef.apiKeyEnv || 'DEPLOY_API_KEY' }
    : agentDef;
  const effectiveModel = offloadFlashToDeploy ? 'deepseek-ai/deepseek-v4.1-flash-1017' : resolvedModel;

  // chat agents and local agents take no effort setting: drop it and say so in the result.
  const dropEffort = Boolean(effort) && (isChat || isLocal);
  const notes = [];
  if (!avail.available) {
    const until = avail.disabledUntil ? ` until ${avail.disabledUntil}` : '';
    const extra = avail.note ? ` (${avail.note})` : '';
    notes.push(`warning: agent "${agent}" is ${avail.reason}${until}${extra} — ran anyway (warn-only)`);
  }
  if (dropEffort) notes.push(`effort "${effort}" was ignored: ${agent} does not take an effort setting`);
  if (isChat && params.mode === 'edit') notes.push(`mode "edit" was ignored: ${agent} is a chat agent and is advisory only`);
  const note = notes.length ? notes.join('; ') : undefined;

  // Agent-kind adapters read files themselves; chat agents get them inlined by chatRun.
  const taskText = !isChat && files.length ? `${task}\n\nRelevant files: ${files.join(', ')}` : task;

  const clientName = getClientName();
  if (clientName) jobs.orchestrator = clientName;

  return jobs.submit({
    tool, agent, mode, role, cwd: absCwd, task, model: effectiveModel, parentJobId: params.parentJobId, skipCwdLock: params.skipCwdLock,
    prepare: adapter.prepareFor(runDef),
    run: async (ctx) => {
      const r = await adapter.run(runDef, {
        task: taskText, files, cwd: absCwd, mode, model: effectiveModel,
        effort: dropEffort ? undefined : effort, rolePrompt, depth,
      }, ctx);
      return note ? { ...r, note } : r;
    },
  });
}

function jsonResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] };
}

function errorResult(err) {
  return { isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] };
}

export function safe(fn) {
  return async (args) => {
    try {
      return jsonResult(await fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

/** Group the log by agent + model. */
export function computeStats({ since, agent } = {}) {
  const events = readEvents({ since, agent });
  const finishes = events.filter((e) => e.event === 'finish' || e.event === 'skipped');
  const keyOf = (e) => `${e.agent}\u0000${e.model ?? ''}`;
  const groups = new Map();
  const group = (e) => {
    const k = keyOf(e);
    if (!groups.has(k)) {
      groups.set(k, { agent: e.agent, model: e.model ?? null, calls: 0, done: 0, durations: [], judged: 0, accepted: 0, partial: 0, rejected: 0, tokens_in: 0, tokens_out: 0, cost_usd: 0 });
    }
    return groups.get(k);
  };

  const finishByJob = new Map();
  for (const e of finishes) {
    const g = group(e);
    g.calls += 1;
    if (e.status === 'done') g.done += 1;
    if (e.event === 'finish' && e.duration_ms > 0) g.durations.push(e.duration_ms);
    g.tokens_in += e.tokens_in ?? 0;
    g.tokens_out += e.tokens_out ?? 0;
    g.cost_usd += e.cost_usd ?? 0;
    finishByJob.set(e.job_id, e);
  }

  // The latest verdict for a job wins; it counts against the model that actually answered.
  const verdictByJob = new Map();
  for (const e of events) if (e.event === 'verdict') verdictByJob.set(e.job_id, e);
  for (const [jobId, v] of verdictByJob) {
    const g = group(finishByJob.get(jobId) ?? v);
    g.judged += 1;
    if (v.accepted === true) g.accepted += 1;
    else if (v.accepted === 'partial') g.partial += 1;
    else g.rejected += 1;
  }

  return [...groups.values()]
    .map((g) => ({
      agent: g.agent,
      model: g.model,
      calls: g.calls,
      done_pct: pct(g.done, g.calls),
      judged: g.judged,
      accepted_pct: pct(g.accepted, g.judged),
      partial: g.partial,
      rejected: g.rejected,
      median_duration_ms: median(g.durations),
      tokens_in: g.tokens_in,
      tokens_out: g.tokens_out,
      cost_usd: Math.round(g.cost_usd * 1e6) / 1e6,
    }))
    .sort((a, b) => a.agent.localeCompare(b.agent) || String(a.model).localeCompare(String(b.model)));
}

export function readRouting() {
  return fs.readFileSync(path.join(ROOT, 'routing.md'), 'utf8');
}

/** Map an MCP client name from the handshake to an agent id ("claude-code" -> claude, "codex-mcp-client" -> codex). */
export function callerAgentId(clientName) {
  const n = String(clientName ?? '').toLowerCase();
  if (n.includes('claude')) return 'claude';
  if (n.includes('codex')) return 'codex';
  return undefined;
}

/** Default orchestrator: the configured one, unless that is the caller (then someone else: codex, or claude if codex is the caller). */
export function pickOrchestrator(defaultOrchestrator, clientName) {
  const caller = callerAgentId(clientName);
  if (caller !== defaultOrchestrator) return defaultOrchestrator;
  return defaultOrchestrator === 'codex' ? 'claude' : 'codex';
}

export function registerCoreTools(server) {
  const mcp = server;

  mcp.registerTool('delegate', {
    description: 'Hand a task to an agent. Returns the result if it finishes within wait_seconds, otherwise {job_id, status:"running"}; collect it later with `job`.',
    inputSchema: {
      agent: z.string().describe('Agent id, e.g. claude, codex, local-agent, deepseek, local-chat'),
      task: z.string().describe('What the agent should do'),
      cwd: z.string().describe('Working directory (absolute path)'),
      mode: z.enum(['edit', 'readonly']).optional().describe('edit (default) may change files; chat agents are always readonly'),
      model: z.string().optional(),
      effort: z.enum(EFFORTS).optional().describe('Ignored by chat and local agents'),
      role: z.string().optional().describe('Role prompt: implementer, reviewer, planner, consultant'),
      files: z.array(z.string()).optional().describe('Files under cwd; inlined for chat agents'),
      wait_seconds: z.number().optional().describe('Default 45, maximum 100'),
    },
  }, safe(async (a) => {
    const started = startAgentJob({ tool: 'delegate', ...a });
    return core().jobs.wait(started.job_id, clampWait(a.wait_seconds));
  }));

  mcp.registerTool('job', {
    description: 'Check, collect or cancel a job. action=status (default) returns state, result waits for it up to wait_seconds, cancel kills it.',
    inputSchema: {
      job_id: z.string(),
      action: z.enum(['status', 'result', 'cancel']).optional(),
      wait_seconds: z.number().optional().describe('Default 0 for status, 45 for result; maximum 100'),
    },
  }, safe(async ({ job_id, action = 'status', wait_seconds }) => {
    const { jobs } = core();
    if (action === 'cancel') return jobs.cancel(job_id);
    return jobs.wait(job_id, clampWait(wait_seconds, action === 'result' ? DEFAULT_WAIT_SECONDS : 0));
  }));

  mcp.registerTool('jobs', {
    description: 'List this session\'s running and recent jobs.',
    inputSchema: {},
  }, safe(async () => ({ jobs: core().jobs.list() })));

  mcp.registerTool('verdict', {
    description: 'Record whether a delegated result was accepted (true, false or "partial"), for learning.',
    inputSchema: {
      job_id: z.string(),
      accepted: z.union([z.boolean(), z.literal('partial')]),
      note: z.string().optional(),
    },
  }, safe(async ({ job_id, accepted, note }) => {
    core().jobs.recordVerdict(job_id, { accepted, note });
    return { recorded: true, job_id, accepted };
  }));

  mcp.registerTool('stats', {
    description: 'Per agent and model: calls, done %, accepted %, median duration, tokens and cost, from the call log.',
    inputSchema: {
      since: z.string().optional().describe('ISO timestamp; only events at or after it'),
      agent: z.string().optional(),
    },
  }, safe(async ({ since, agent }) => ({ stats: computeStats({ since, agent }) })));

  mcp.registerTool('orchestrate', {
    description: 'Hand a whole goal to another agent that becomes the orchestrator: it runs in edit mode with Ensemble available as its own MCP server, so it can delegate, consult and review. Default agent is the configured default orchestrator, or codex if that is you.',
    inputSchema: {
      agent: z.string().optional().describe('Orchestrating agent; must be able to host MCP servers (claude, codex)'),
      goal: z.string().describe('The goal to accomplish'),
      cwd: z.string().describe('Working directory (absolute path)'),
      wait_seconds: z.number().optional().describe('Default 45, maximum 100'),
    },
  }, safe(async ({ agent, goal, cwd, wait_seconds }) => {
    const { config, jobs, depth, getClientName } = core();
    if (depth >= 1) {
      throw new Error(`Refused: ENSEMBLE_DEPTH is ${depth}; orchestrate can only be used from the top level. Do the work yourself or use delegate.`);
    }
    const { defaultOrch, text: guideText } = buildGuideInstructions(config);
    const id = agent ?? pickOrchestrator(defaultOrch, getClientName());
    const def = config.agents[id];
    if (!def) throw new Error(`Unknown agent "${id}". Available: ${Object.keys(config.agents).join(', ')}`);
    if (def.hostsMcp !== true) {
      const capable = Object.values(config.agents).filter((a) => a.hostsMcp === true).map((a) => a.id);
      throw new Error(`Refused: agent "${id}" cannot host MCP servers, so it cannot orchestrate. Orchestrators: ${capable.join(', ') || 'none'}`);
    }
    const task = `${goal}\n\n---\nRouting guidance:\n\n${guideText}`;
    const started = startAgentJob({ tool: 'orchestrate', agent: id, task, cwd, mode: 'edit', role: 'orchestrator', skipCwdLock: true });
    return jobs.wait(started.job_id, clampWait(wait_seconds));
  }));

  mcp.registerTool('guide', {
    description: 'Routing guidance for choosing agents, plus the current orchestrator and tuning settings.',
    inputSchema: {},
  }, async () => {
    try {
      const { config, depth, getClientName } = core();
      const { defaultOrch, text: guideText } = buildGuideInstructions(config);
      const text = [
        guideText,
        '',
        '---',
        `default_orchestrator: ${defaultOrch}`,
        `client: ${getClientName() ?? 'unknown'}`,
        `depth: ${depth}`,
      ].join('\n');
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return errorResult(err);
    }
  });
}

export function buildGuideInstructions(config) {
  const tuning = loadTuning({ agentIds: Object.keys(config.agents) });
  const since = new Date(Date.now() - (tuning.escalation.stats_window_days ?? 14) * 86_400_000).toISOString();
  const stats = computeStats({ since });
  const localBusy = isLocalSlotBusy();
  const policy = renderGuidePolicy(tuning, { config, stats, localBusy });
  const defaultOrch = tuning.default_orchestrator || config.defaultOrchestrator;
  return { tuning, defaultOrch, text: `${readRouting().trim()}\n\n${policy}` };
}

/** The wired config, JobManager and depth, for sibling tool modules (multi.js). */
export function coreState() {
  return core();
}
