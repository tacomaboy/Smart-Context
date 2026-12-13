// Hybrid `route` tool: deterministic guardrails (cooldowns, edit capability, local-slot busy,
// windowed stats) + optional structured JSON classifier via local-chat (or deepseek fallback).
import { z } from 'zod';
import { readEvents } from '../log.js';
import { chatRun, getDeepseekKey, getDeployKey } from '../adapters/chat.js';
import { CODER_HEALTH_URL } from '../adapters/coderServer.js';
import { computeStats, coreState, safe } from './core.js';
import {
  agentAvailability,
  findDemotedAgents,
  isLocalSlotBusy,
  loadTuning,
  resolveDeepseekModel,
} from '../tuning.js';

const PROVIDER_OF = {
  claude: 'anthropic',
  codex: 'openai',
  deepseek: 'deepseek',
  deploy: 'zai',
  'local-agent': 'local',
  'local-chat': 'local',
};

const VALID_KINDS = new Set(['coding_edit', 'review', 'writing', 'advice', 'decision']);
const VALID_LEVELS = new Set(['low', 'medium', 'high']);

async function defaultCheckHealth(healthUrl = CODER_HEALTH_URL) {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.status === 'ok';
  } catch {
    return false;
  }
}

function heuristicClassify(task, { mode, profile } = {}) {
  const t = String(task ?? '').toLowerCase();
  let task_kind;
  if (profile === 'review') task_kind = 'review';
  else if (profile === 'writing') task_kind = 'writing';
  else if (profile === 'coding') task_kind = mode === 'readonly' ? 'advice' : 'coding_edit';
  else if (/\b(review|audit|diff|pull request|pr\b|check this code|find bugs)\b/.test(t)) task_kind = 'review';
  else if (/\b(decide|decision|trade-?off|compare|should we|which approach|architecture)\b/.test(t)) task_kind = 'decision';
  else if (/\b(cover letter|resume|job search|email|draft|essay|blog|prose|rewrite|summary|summarize|letter)\b/.test(t)) task_kind = 'writing';
  else if (mode === 'edit' || /\b(implement|fix|refactor|edit|patch|add test|write test|create file|bug)\b/.test(t)) {
    task_kind = mode === 'readonly' ? 'advice' : 'coding_edit';
  } else {
    task_kind = 'advice';
  }

  let complexity = 'medium';
  let stakes = 'medium';
  if (/\b(architecture|security|auth|migration|concurren|race|production|multi-file|redesign|critical)\b/.test(t)) {
    complexity = 'high';
    stakes = 'high';
  } else if (/\b(typo|rename|simple|tiny|quick|one word|boilerplate|comment|format|trivial)\b/.test(t)) {
    complexity = 'low';
    stakes = 'low';
  }

  const needs_second_opinion =
    task_kind === 'review' ||
    task_kind === 'decision' ||
    /\b(second opinion|council|consult|verify|double[- ]check)\b/.test(t);

  return {
    task_kind,
    complexity,
    stakes,
    needs_second_opinion,
    reason: 'deterministic keyword/profile heuristic',
    source: 'deterministic',
  };
}

function extractJsonObject(text) {
  const s = String(text ?? '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function classifyWithChatAgent(agentDef, task, timeoutMs, chatFn = chatRun) {
  const prompt = [
    'Classify the following task into strict JSON with these exact keys and no extra text:',
    '{"task_kind":"coding_edit|review|writing|advice|decision","complexity":"low|medium|high","stakes":"low|medium|high","needs_second_opinion":true|false,"reason":"short phrase"}',
    '',
    `Task: ${String(task).slice(0, 1500)}`,
  ].join('\n');
  const modelOverride =
    agentDef.group === 'deepseek'
      ? (agentDef.model === 'deepseek-ai/deepseek-v4.1-flash-1017' ? agentDef.model : 'deepseek-flash')
      : undefined;
  const res = await chatFn(
    agentDef,
    {
      task: prompt,
      files: [],
      cwd: process.cwd(),
      rolePrompt: 'Return valid JSON only.',
      ...(modelOverride ? { model: modelOverride } : {}),
    },
    { signal: AbortSignal.timeout(timeoutMs) },
  );
  const parsed = extractJsonObject(res?.text);
  if (!parsed || typeof parsed !== 'object') return null;
  if (!VALID_KINDS.has(parsed.task_kind) || !VALID_LEVELS.has(parsed.complexity) || !VALID_LEVELS.has(parsed.stakes)) {
    return null;
  }
  return {
    task_kind: parsed.task_kind,
    complexity: parsed.complexity,
    stakes: parsed.stakes,
    needs_second_opinion: Boolean(parsed.needs_second_opinion),
    reason: typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim().slice(0, 160) : 'classified by model',
  };
}

function pickDiverseProviders(ranked, count) {
  const chosen = [];
  const usedProviders = new Set();
  for (const id of ranked) {
    if (chosen.length >= count) break;
    const prov = PROVIDER_OF[id] ?? id;
    if (!usedProviders.has(prov)) {
      chosen.push(id);
      usedProviders.add(prov);
    }
  }
  for (const id of ranked) {
    if (chosen.length >= count) break;
    if (!chosen.includes(id)) chosen.push(id);
  }
  return chosen;
}

function rankCandidates(preferred, configAgents, { mode, availableIds, demotedIds, localBusy, routeAroundBusyLocal }) {
  const seen = new Set();
  const pool = [];
  for (const id of [...preferred, ...Object.keys(configAgents)]) {
    if (seen.has(id) || !availableIds.has(id)) continue;
    const def = configAgents[id];
    if (!def) continue;
    if (mode === 'edit' && def.kind === 'chat') continue;
    seen.add(id);
    pool.push(id);
  }

  // Partition into (healthy non-busy, healthy busy-local, demoted) so healthy & idle always win.
  const healthy = [];
  const busyLocal = [];
  const demoted = [];
  for (const id of pool) {
    if (demotedIds.has(id)) {
      demoted.push(id);
    } else if (mode === 'readonly' && localBusy && routeAroundBusyLocal && configAgents[id]?.group === 'local') {
      busyLocal.push(id);
    } else {
      healthy.push(id);
    }
  }
  return [...healthy, ...busyLocal, ...demoted];
}

function summarizeStats(stats, demotedIds) {
  const out = {};
  for (const row of stats) {
    if (!row?.agent || row.agent === 'ensemble') continue;
    const cur = out[row.agent] ?? { calls: 0, judged: 0, accepted_pct: row.accepted_pct, demoted: demotedIds.has(row.agent) };
    cur.calls += row.calls ?? 0;
    cur.judged += row.judged ?? 0;
    if (row.accepted_pct != null) cur.accepted_pct = row.accepted_pct;
    out[row.agent] = cur;
  }
  return out;
}

export async function recommendRoute(params, deps = {}) {
  const { task, mode: reqMode, profile = 'auto', needs_multi_model, use_classifier } = params ?? {};
  if (!task || !String(task).trim()) throw new Error('task is required');

  const config = deps.config ?? coreState().config;
  const agentIds = Object.keys(config.agents);
  const tuning = deps.tuning ?? loadTuning({ agentIds });
  const nowMs = deps.nowMs ?? Date.now();
  const localBusy = deps.localBusy ?? isLocalSlotBusy();
  const since = new Date(nowMs - (tuning.escalation.stats_window_days ?? 14) * 86_400_000).toISOString();
  const stats = deps.stats ?? (deps.readEvents ? computeStatsFromEvents(deps.readEvents({ since })) : computeStats({ since }));

  // Step 1: deterministic guardrails
  const excluded = [];
  const availableIds = new Set();
  for (const id of agentIds) {
    const avail = agentAvailability(tuning, id, nowMs);
    if (!avail.available) {
      excluded.push({ agent: id, reason: avail.reason, disabled_until: avail.disabledUntil, note: avail.note });
    } else {
      availableIds.add(id);
    }
  }

  const demoted = findDemotedAgents(stats, tuning.escalation);
  const demotedIds = new Set(demoted.map((d) => d.agent));

  let classification = heuristicClassify(task, { mode: reqMode, profile });

  // Step 2: optional structured JSON classifier (never cold-starts llama-server)
  const classifierAllowed = tuning.escalation.use_local_classifier && use_classifier !== false;
  if (classifierAllowed) {
    const timeoutMs = tuning.escalation.classifier_timeout_ms ?? 8000;
    const localChatDef = config.agents['local-chat'];
    const canTryLocal =
      !localBusy &&
      localChatDef &&
      availableIds.has('local-chat') &&
      (await (deps.checkHealth ? deps.checkHealth() : defaultCheckHealth()));

    let modelClass = null;
    let source = null;
    if (canTryLocal) {
      try {
        modelClass = await (deps.classifyFn
          ? deps.classifyFn(localChatDef, task, timeoutMs)
          : classifyWithChatAgent(localChatDef, task, timeoutMs, deps.chatRun));
        if (modelClass) source = 'local-chat';
      } catch {
        modelClass = null;
      }
    }

    if (!modelClass && tuning.escalation.classifier_fallback === 'deploy') {
      const deployDef = config.agents.deploy;
      const hasDeployKey = Boolean(deps.deployKey ?? getDeployKey());
      if (deployDef && availableIds.has('deploy') && hasDeployKey) {
        try {
          modelClass = await (deps.classifyFn
            ? deps.classifyFn(deployDef, task, timeoutMs)
            : classifyWithChatAgent(deployDef, task, timeoutMs, deps.chatRun));
          if (modelClass) source = 'deploy';
        } catch {
          modelClass = null;
        }
      }
    }

    if (!modelClass && tuning.escalation.classifier_fallback === 'deepseek') {
      const dsDef = config.agents.deepseek;
      const deployDef = config.agents.deploy;
      const canOffload =
        !deps.classifyFn &&
        deployDef &&
        availableIds.has('deploy') &&
        Boolean(deps.deployKey ?? getDeployKey());
      const effectiveDef = canOffload && dsDef
        ? {
            ...dsDef,
            baseUrls: deployDef.baseUrls,
            apiKeyEnv: deployDef.apiKeyEnv || 'DEPLOY_API_KEY',
            model: 'deepseek-ai/deepseek-v4.1-flash-1017',
          }
        : dsDef;
      const hasKey = canOffload || Boolean(deps.deepseekKey ?? getDeepseekKey());
      if (effectiveDef && availableIds.has('deepseek') && hasKey) {
        try {
          modelClass = await (deps.classifyFn
            ? deps.classifyFn(effectiveDef, task, timeoutMs)
            : classifyWithChatAgent(effectiveDef, task, timeoutMs, deps.chatRun));
          if (modelClass) source = 'deepseek';
        } catch {
          modelClass = null;
        }
      }
    }

    if (modelClass && source) {
      classification = {
        ...modelClass,
        // Preserve explicit profile overrides if the caller specified one.
        ...(profile === 'review' ? { task_kind: 'review' } : {}),
        ...(profile === 'writing' ? { task_kind: 'writing' } : {}),
        ...(profile === 'coding' && reqMode === 'edit' ? { task_kind: 'coding_edit' } : {}),
        source,
      };
    }
  }

  const effectiveMode = reqMode ?? (classification.task_kind === 'coding_edit' ? 'edit' : 'readonly');
  if (effectiveMode === 'edit') {
    for (const id of agentIds) {
      if (availableIds.has(id) && config.agents[id]?.kind === 'chat') {
        excluded.push({ agent: id, reason: 'readonly_only', disabled_until: null, note: 'chat agents cannot edit files' });
      }
    }
  }

  const bias = tuning.quality_bias ?? 50;
  const effectiveProfile =
    profile !== 'auto'
      ? profile
      : classification.task_kind === 'review' || classification.task_kind === 'decision'
        ? 'review'
        : classification.task_kind === 'writing'
          ? 'writing'
          : 'coding';
  const effectiveMulti = Boolean(
    needs_multi_model ||
    classification.needs_second_opinion ||
    effectiveProfile === 'review',
  );

  let recommended = null;
  let fallback_order = [];
  const reasons = [];

  if (effectiveMode === 'edit') {
    let preferred;
    if (bias >= 67) {
      preferred = ['codex', 'claude', 'local-agent'];
      reasons.push(`quality bias (${bias}/100) prioritizes top coding agents`);
    } else if (bias <= 33) {
      const escalateHigh =
        classification.complexity === 'high' &&
        classification.stakes === 'high' &&
        tuning.escalation.escalate_on_local_failure;
      preferred = escalateHigh ? ['codex', 'claude', 'local-agent'] : tuning.profiles.coding.edit_order;
      reasons.push(escalateHigh ? 'high-complexity/high-stakes edit escalates past local' : `savings bias (${bias}/100) starts with local/cheap edit order`);
    } else {
      preferred =
        classification.complexity === 'high' || classification.stakes === 'high'
          ? ['codex', 'claude', 'local-agent']
          : tuning.profiles.coding.edit_order;
      reasons.push(`balanced bias (${bias}/100) routes ${classification.complexity} edit`);
    }
    fallback_order = rankCandidates(preferred, config.agents, {
      mode: 'edit',
      availableIds,
      demotedIds,
      localBusy,
      routeAroundBusyLocal: tuning.escalation.route_around_busy_local,
    });
    if (fallback_order.length) {
      recommended = { tool: 'delegate', agents: [fallback_order[0]], mode: 'edit' };
    }
  } else if (effectiveMulti || classification.task_kind === 'review' || classification.task_kind === 'decision') {
    const basePref =
      effectiveProfile === 'writing'
        ? tuning.profiles.writing.review_agents
        : effectiveProfile === 'coding'
          ? tuning.profiles.coding.review_agents
          : tuning.profiles.review.consult_agents;
    const minProv =
      effectiveProfile === 'writing'
        ? tuning.profiles.writing.review_min_providers
        : effectiveProfile === 'coding'
          ? tuning.profiles.coding.review_min_providers
          : tuning.profiles.review.min_providers;
    const wantCount = bias >= 67 ? Math.max(3, minProv) : bias <= 33 ? (needs_multi_model ? Math.max(2, minProv) : 2) : Math.max(2, minProv);
    const preferred = bias >= 67 ? ['claude', 'codex', 'deepseek', ...basePref] : basePref;
    fallback_order = rankCandidates(preferred, config.agents, {
      mode: 'readonly',
      availableIds,
      demotedIds,
      localBusy,
      routeAroundBusyLocal: tuning.escalation.route_around_busy_local,
    });
    const picked = pickDiverseProviders(fallback_order, wantCount);
    if (picked.length === 1 && !needs_multi_model) {
      recommended = { tool: 'delegate', agents: picked, mode: 'readonly' };
      reasons.push('only 1 healthy agent available; using single delegate');
    } else if (picked.length >= 1) {
      if (classification.task_kind === 'decision' || (classification.stakes === 'high' && bias >= 50 && picked.length >= 2)) {
        recommended = {
          tool: 'council',
          agents: picked,
          mode: 'readonly',
          rounds: tuning.profiles.review.council_rounds,
        };
        reasons.push(`${picked.length}-provider council (${tuning.profiles.review.council_rounds} rounds) for ${classification.task_kind}`);
      } else if (classification.task_kind === 'review' || effectiveProfile === 'review') {
        recommended = { tool: 'review', agents: picked, mode: 'readonly' };
        reasons.push(`${picked.length}-provider review`);
      } else {
        recommended = { tool: 'consult', agents: picked, mode: 'readonly' };
        reasons.push(`${picked.length}-provider consult`);
      }
    }
  } else {
    const preferred =
      bias >= 67
        ? ['claude', 'deepseek', 'codex', 'local-chat']
        : tuning.profiles.writing.advisory_order;
    fallback_order = rankCandidates(preferred, config.agents, {
      mode: 'readonly',
      availableIds,
      demotedIds,
      localBusy,
      routeAroundBusyLocal: tuning.escalation.route_around_busy_local,
    });
    if (fallback_order.length) {
      recommended = { tool: 'delegate', agents: [fallback_order[0]], mode: 'readonly' };
      reasons.push(`advisory ${effectiveProfile} routed under ${tuning.preset} (${bias}/100)`);
    }
  }

  if (localBusy && tuning.escalation.route_around_busy_local) {
    reasons.push('local slot is busy (routed around local queue)');
  }
  if (demoted.length) {
    reasons.push(`demoted low-acceptance: ${demoted.map((d) => `${d.agent} (${d.accepted_pct}%)`).join(', ')}`);
  }
  if (recommended?.agents?.includes('deepseek')) {
    const dsModel = resolveDeepseekModel(tuning, { tool: recommended.tool });
    recommended.deepseek_model = dsModel;
    reasons.push(`deepseek -> ${dsModel}`);
  }
  if (!recommended) {
    reasons.push('no available agents satisfy constraints');
  }

  const confidence =
    classification.source === 'deterministic'
      ? (effectiveMode === 'edit' || profile !== 'auto' ? 0.78 : 0.65)
      : 0.88;

  return {
    recommended,
    fallback_order,
    classification,
    confidence,
    reason: reasons.join('; '),
    signals: {
      preset: tuning.preset,
      quality_bias: bias,
      local_slot_busy: localBusy,
      excluded,
      demoted,
      stats_summary: summarizeStats(stats, demotedIds),
    },
    advisory: true,
  };
}

function computeStatsFromEvents(events) {
  const finishes = events.filter((e) => e.event === 'finish' || e.event === 'skipped');
  const groups = new Map();
  const byJob = new Map();
  for (const e of finishes) {
    const k = `${e.agent}\u0000${e.model ?? ''}`;
    if (!groups.has(k)) groups.set(k, { agent: e.agent, model: e.model ?? null, calls: 0, judged: 0, accepted: 0, partial: 0, rejected: 0 });
    groups.get(k).calls += 1;
    byJob.set(e.job_id, e);
  }
  const verdicts = new Map();
  for (const e of events) if (e.event === 'verdict') verdicts.set(e.job_id, e);
  for (const [jid, v] of verdicts) {
    const src = byJob.get(jid) ?? v;
    const k = `${src.agent}\u0000${src.model ?? ''}`;
    if (!groups.has(k)) groups.set(k, { agent: src.agent, model: src.model ?? null, calls: 0, judged: 0, accepted: 0, partial: 0, rejected: 0 });
    const g = groups.get(k);
    g.judged += 1;
    if (v.accepted === true) g.accepted += 1;
    else if (v.accepted === 'partial') g.partial += 1;
    else g.rejected += 1;
  }
  return [...groups.values()].map((g) => ({
    ...g,
    accepted_pct: g.judged ? Math.round(((g.accepted + 0.5 * g.partial) / g.judged) * 1000) / 10 : null,
  }));
}

export function registerRouteTool(server) {
  server.registerTool('route', {
    description: 'Recommend which agent(s) and tool to use for a task, enforcing cooldowns, edit capability, local GPU/slot busy state, recent acceptance stats, and optional local-chat classification. Advisory only: caller keeps veto power.',
    inputSchema: {
      task: z.string().describe('Task or question to route'),
      mode: z.enum(['edit', 'readonly']).optional().describe('edit vs readonly; inferred if omitted'),
      profile: z.enum(['coding', 'review', 'writing', 'auto']).optional().describe('Task profile bias (default auto)'),
      needs_multi_model: z.boolean().optional().describe('True to prefer consult/council/review'),
      use_classifier: z.boolean().optional().describe('Override whether step-2 model classifier may run'),
    },
  }, safe(async (args) => recommendRoute(args)));
}

export { readEvents };
