import fs from 'node:fs';
import path from 'node:path';
import { ensembleHome } from './paths.js';
import { isLockHeld } from './locks.js';

export const DEFAULT_AGENT_IDS = ['claude', 'codex', 'local-agent', 'deepseek', 'deploy', 'local-chat'];
export const DEEPSEEK_MODELS = Object.freeze(['auto', 'deepseek-v4-pro', 'deepseek-flash']);

export const PRESETS = {
  savings: {
    quality_bias: 15,
    profiles: {
      coding: { edit_order: ['local-agent', 'codex', 'claude'], review_agents: ['deploy', 'deepseek', 'local-chat'], review_min_providers: 2 },
      review: { consult_agents: ['deploy', 'deepseek', 'local-chat', 'codex'], council_rounds: 2, min_providers: 2 },
      writing: { advisory_order: ['deploy', 'deepseek', 'local-chat', 'claude'], review_agents: ['deploy', 'deepseek', 'local-chat'], review_min_providers: 2 },
    },
  },
  balanced: {
    quality_bias: 50,
    profiles: {
      coding: { edit_order: ['local-agent', 'codex', 'claude'], review_agents: ['deepseek', 'deploy', 'codex'], review_min_providers: 2 },
      review: { consult_agents: ['deepseek', 'deploy', 'codex', 'claude'], council_rounds: 2, min_providers: 2 },
      writing: { advisory_order: ['deepseek', 'deploy', 'local-chat', 'claude'], review_agents: ['deepseek', 'deploy', 'claude'], review_min_providers: 2 },
    },
  },
  quality: {
    quality_bias: 85,
    profiles: {
      coding: { edit_order: ['codex', 'claude', 'local-agent'], review_agents: ['codex', 'claude', 'deepseek', 'deploy'], review_min_providers: 3 },
      review: { consult_agents: ['claude', 'codex', 'deepseek', 'deploy'], council_rounds: 2, min_providers: 3 },
      writing: { advisory_order: ['claude', 'deepseek', 'deploy', 'codex'], review_agents: ['claude', 'codex', 'deepseek', 'deploy'], review_min_providers: 3 },
    },
  },
};

export const DEFAULT_TUNING = {
  version: 1,
  updated_at: null,
  preset: 'balanced',
  quality_bias: PRESETS.balanced.quality_bias,
  default_orchestrator: null,
  deepseek_model: 'auto',
  agents: Object.fromEntries(DEFAULT_AGENT_IDS.map((id) => [id, { enabled: true, disabled_until: null, note: '' }])),
  profiles: structuredClone(PRESETS.balanced.profiles),
  escalation: {
    route_around_busy_local: true,
    escalate_on_local_failure: true,
    min_acceptance_pct: 60,
    min_samples: 5,
    stats_window_days: 14,
    use_local_classifier: true,
    classifier_fallback: 'deterministic',
    classifier_timeout_ms: 8000,
  },
};

export function tuningFile() {
  return path.join(ensembleHome(), 'tuning.json');
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function cleanAgentList(list, fallback) {
  if (!Array.isArray(list)) return [...fallback];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out.length ? out : [...fallback];
}

function cleanIsoOrNull(val) {
  if (val == null || val === '') return null;
  const s = String(val).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function sanitizeTuning(raw, { agentIds = DEFAULT_AGENT_IDS } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validPresets = new Set(['savings', 'balanced', 'quality', 'custom']);
  const preset = validPresets.has(src.preset) ? src.preset : DEFAULT_TUNING.preset;
  const presetBase = PRESETS[preset] ?? PRESETS.balanced;
  const quality_bias = clampInt(src.quality_bias, 0, 100, presetBase.quality_bias);
  const default_orchestrator =
    typeof src.default_orchestrator === 'string' && src.default_orchestrator.trim()
      ? src.default_orchestrator.trim()
      : null;
  const deepseek_model = DEEPSEEK_MODELS.includes(src.deepseek_model) ? src.deepseek_model : 'auto';

  const allIds = new Set([...DEFAULT_AGENT_IDS, ...agentIds, ...Object.keys(src.agents ?? {})]);
  const agents = {};
  for (const id of allIds) {
    const a = src.agents?.[id];
    agents[id] = {
      enabled: a && typeof a.enabled === 'boolean' ? a.enabled : true,
      disabled_until: cleanIsoOrNull(a?.disabled_until),
      note: typeof a?.note === 'string' ? a.note.slice(0, 240) : '',
    };
  }

  const pSrc = src.profiles && typeof src.profiles === 'object' ? src.profiles : {};
  const dProf = presetBase.profiles;
  const profiles = {
    coding: {
      edit_order: cleanAgentList(pSrc.coding?.edit_order, dProf.coding.edit_order),
      review_agents: cleanAgentList(pSrc.coding?.review_agents, dProf.coding.review_agents),
      review_min_providers: clampInt(pSrc.coding?.review_min_providers, 1, 5, dProf.coding.review_min_providers),
    },
    review: {
      consult_agents: cleanAgentList(pSrc.review?.consult_agents, dProf.review.consult_agents),
      council_rounds: clampInt(pSrc.review?.council_rounds, 1, 2, dProf.review.council_rounds),
      min_providers: clampInt(pSrc.review?.min_providers, 1, 5, dProf.review.min_providers),
    },
    writing: {
      advisory_order: cleanAgentList(pSrc.writing?.advisory_order, dProf.writing.advisory_order),
      review_agents: cleanAgentList(pSrc.writing?.review_agents, dProf.writing.review_agents),
      review_min_providers: clampInt(pSrc.writing?.review_min_providers, 1, 5, dProf.writing.review_min_providers),
    },
  };

  const eSrc = src.escalation && typeof src.escalation === 'object' ? src.escalation : {};
  const dEsc = DEFAULT_TUNING.escalation;
  const escalation = {
    route_around_busy_local: typeof eSrc.route_around_busy_local === 'boolean' ? eSrc.route_around_busy_local : dEsc.route_around_busy_local,
    escalate_on_local_failure: typeof eSrc.escalate_on_local_failure === 'boolean' ? eSrc.escalate_on_local_failure : dEsc.escalate_on_local_failure,
    min_acceptance_pct: clampInt(eSrc.min_acceptance_pct, 0, 100, dEsc.min_acceptance_pct),
    min_samples: clampInt(eSrc.min_samples, 1, 100, dEsc.min_samples),
    stats_window_days: clampInt(eSrc.stats_window_days, 1, 365, dEsc.stats_window_days),
    use_local_classifier: typeof eSrc.use_local_classifier === 'boolean' ? eSrc.use_local_classifier : dEsc.use_local_classifier,
    classifier_fallback: ['deploy', 'deepseek'].includes(eSrc.classifier_fallback) ? eSrc.classifier_fallback : 'deterministic',
    classifier_timeout_ms: clampInt(eSrc.classifier_timeout_ms, 500, 60000, dEsc.classifier_timeout_ms),
  };

  return {
    version: 1,
    updated_at: cleanIsoOrNull(src.updated_at),
    preset,
    quality_bias,
    default_orchestrator,
    deepseek_model,
    agents,
    profiles,
    escalation,
  };
}

export function applyPreset(tuning, presetName, { agentIds } = {}) {
  const p = PRESETS[presetName];
  if (!p) throw new Error(`Unknown preset "${presetName}". Expected: ${Object.keys(PRESETS).join(', ')}`);
  const base = sanitizeTuning(tuning, { agentIds });
  return {
    ...base,
    updated_at: new Date().toISOString(),
    preset: presetName,
    quality_bias: p.quality_bias,
    profiles: structuredClone(p.profiles),
  };
}

export function loadTuning({ agentIds } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(tuningFile(), 'utf8'));
    return sanitizeTuning(raw, { agentIds });
  } catch {
    return sanitizeTuning(DEFAULT_TUNING, { agentIds });
  }
}

export function saveTuning(data, { agentIds } = {}) {
  const next = sanitizeTuning(data, { agentIds });
  next.updated_at = new Date().toISOString();
  fs.mkdirSync(ensembleHome(), { recursive: true });
  const file = tuningFile();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

export function agentAvailability(tuning, agentId, nowMs = Date.now()) {
  const entry = tuning?.agents?.[agentId];
  if (!entry) return { available: true, reason: 'enabled', disabledUntil: null, note: '' };
  const note = entry.note ?? '';
  if (entry.enabled === false) {
    return { available: false, reason: 'disabled', disabledUntil: entry.disabled_until ?? null, note };
  }
  if (entry.disabled_until) {
    const untilMs = Date.parse(entry.disabled_until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      return { available: false, reason: 'cooldown', disabledUntil: new Date(untilMs).toISOString(), note };
    }
  }
  return { available: true, reason: 'enabled', disabledUntil: null, note };
}

export function isLocalSlotBusy() {
  return isLockHeld('group-local-0');
}

/** Summarize low-acceptance agents from computeStats() rows under the current escalation thresholds. */
export function findDemotedAgents(stats = [], escalation = DEFAULT_TUNING.escalation) {
  const minSamples = escalation.min_samples ?? 5;
  const minAcc = escalation.min_acceptance_pct ?? 60;
  const byAgent = new Map();
  for (const row of stats) {
    if (!row?.agent || row.agent === 'ensemble') continue;
    const prev = byAgent.get(row.agent) ?? { judged: 0, acceptedWeighted: 0 };
    const judged = Number(row.judged ?? 0);
    if (judged > 0 && row.accepted_pct != null) {
      prev.judged += judged;
      prev.acceptedWeighted += (Number(row.accepted_pct) / 100) * judged;
    }
    byAgent.set(row.agent, prev);
  }
  const demoted = [];
  for (const [agent, agg] of byAgent) {
    if (agg.judged >= minSamples) {
      const pct = Math.round((agg.acceptedWeighted / agg.judged) * 1000) / 10;
      if (pct < minAcc) demoted.push({ agent, judged: agg.judged, accepted_pct: pct });
    }
  }
  return demoted;
}

export function resolveDeepseekModel(tuning, { tool, role, explicitModel } = {}) {
  if (typeof explicitModel === 'string' && explicitModel.trim()) {
    return explicitModel.trim();
  }
  const pref = DEEPSEEK_MODELS.includes(tuning?.deepseek_model) ? tuning.deepseek_model : 'auto';
  if (pref === 'deepseek-v4-pro' || pref === 'deepseek-flash') {
    return pref;
  }
  if (tool === 'route' || role === 'classifier') {
    return 'deepseek-flash';
  }
  if (tool === 'review' || tool === 'council' || tool === 'consult') {
    return 'deepseek-v4-pro';
  }
  return (tuning?.quality_bias ?? 50) >= 50 ? 'deepseek-v4-pro' : 'deepseek-flash';
}

export function renderGuidePolicy(tuning, { config, stats = [], nowMs = Date.now(), localBusy = false } = {}) {
  const t = sanitizeTuning(tuning, { agentIds: config ? Object.keys(config.agents) : DEFAULT_AGENT_IDS });
  const effOrch = t.default_orchestrator || config?.defaultOrchestrator || 'claude';
  const unavailable = [];
  for (const id of Object.keys(t.agents)) {
    const avail = agentAvailability(t, id, nowMs);
    if (!avail.available) {
      const when = avail.disabledUntil ? `until ${avail.disabledUntil}` : 'disabled manually';
      unavailable.push(`- \`${id}\`: ${when}${avail.note ? ` (${avail.note})` : ''}`);
    }
  }
  const demoted = findDemotedAgents(stats, t.escalation);

  const deployAvail = config?.agents?.deploy ? agentAvailability(t, 'deploy', nowMs).available : Boolean(t.agents?.deploy?.enabled);
  const dsLine =
    t.deepseek_model === 'auto'
      ? `- DeepSeek model: \`auto\` (\`deepseek-v4-pro\` for reviews/councils/consults and Balanced/Quality; currently \`${resolveDeepseekModel(t, { tool: 'delegate' })}\` for single \`delegate\`, \`deepseek-flash\` for \`route\` classifier${deployAvail ? '; `deepseek-flash` offloads to `deploy` credit' : ''})`
      : `- DeepSeek model: \`${t.deepseek_model}\` (pinned; explicit \`model\` param still overrides${t.deepseek_model === 'deepseek-flash' && deployAvail ? '; offloads to `deploy` credit' : ''})`;

  const lines = [
    '## Active Tuning Policy',
    '',
    `- Preset: \`${t.preset}\` (quality_bias: ${t.quality_bias}/100) | Effective default orchestrator: \`${effOrch}\``,
    dsLine,
    `- Local slot (\`local-agent\` / \`local-chat\`): ${localBusy ? 'BUSY (prefer \`deepseek\` for advice/reviews)' : 'idle'}`,
    `- Unavailable agents (warn-only; skip automatically unless explicitly required):`,
    ...(unavailable.length ? unavailable : ['- none (all configured agents available)']),
    `- Task profile defaults:`,
    `  - \`coding\`: edit order \`${t.profiles.coding.edit_order.join(' -> ')}\`; review \`${t.profiles.coding.review_agents.join(', ')}\` (min ${t.profiles.coding.review_min_providers} providers)`,
    `  - \`review\`: consult/council \`${t.profiles.review.consult_agents.join(', ')}\` (${t.profiles.review.council_rounds} rounds, min ${t.profiles.review.min_providers} providers)`,
    `  - \`writing\`: advisory order \`${t.profiles.writing.advisory_order.join(' -> ')}\`; review \`${t.profiles.writing.review_agents.join(', ')}\` (min ${t.profiles.writing.review_min_providers} providers)`,
    `- Escalation rules: route around busy local=${t.escalation.route_around_busy_local}, escalate on local failure=${t.escalation.escalate_on_local_failure}, acceptance floor=${t.escalation.min_acceptance_pct}% (min ${t.escalation.min_samples} judged in ${t.escalation.stats_window_days}d)`,
    ...(demoted.length
      ? [`- Low-acceptance demotions: ${demoted.map((d) => `\`${d.agent}\` (${d.accepted_pct}% over ${d.judged})`).join(', ')}`]
      : []),
    '- Call `route` before non-trivial delegations or reviews to get an availability- and stats-aware recommendation.',
  ];
  return lines.join('\n');
}
