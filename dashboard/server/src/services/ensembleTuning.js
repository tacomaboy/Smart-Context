import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordDeepSeekUsage } from "./deepseekUsageStore.js";
import { registerRefresher } from "./refreshRegistry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CODER_SERVER_URL = process.env.CODER_SERVER_URL || "http://127.0.0.1:11436";
const CALLS_POLL_MS = 5000;

const FALLBACK_AGENTS = [
  { id: "claude", kind: "agent", adapter: "claude", group: "claude", concurrency: 2, model: "sonnet", hostsMcp: true },
  { id: "codex", kind: "agent", adapter: "codex", group: "codex", concurrency: 2, hostsMcp: true },
  { id: "local-agent", kind: "agent", adapter: "claude-local", group: "local", concurrency: 1, model: "qwen3-coder-next:latest", hostsMcp: false },
  { id: "deepseek", kind: "chat", adapter: "chat", group: "deepseek", concurrency: 4, model: "deepseek-flash", hostsMcp: false },
  { id: "deploy", kind: "chat", adapter: "chat", group: "deploy", concurrency: 4, model: "zai-org/glm-5.3-flash", apiKeyEnv: "DEPLOY_API_KEY", hostsMcp: false },
  { id: "local-chat", kind: "chat", adapter: "chat", group: "local", concurrency: 1, model: "qwen3-coder-next:latest", hostsMcp: false },
];

export const DEEPSEEK_MODELS = Object.freeze(["auto", "deepseek-v4-pro", "deepseek-flash"]);

export const PRESETS = {
  savings: {
    quality_bias: 15,
    profiles: {
      coding: { edit_order: ["local-agent", "codex", "claude"], review_agents: ["deploy", "deepseek", "local-chat"], review_min_providers: 2 },
      review: { consult_agents: ["deploy", "deepseek", "local-chat", "codex"], council_rounds: 2, min_providers: 2 },
      writing: { advisory_order: ["deploy", "deepseek", "local-chat", "claude"], review_agents: ["deploy", "deepseek", "local-chat"], review_min_providers: 2 },
    },
  },
  balanced: {
    quality_bias: 50,
    profiles: {
      coding: { edit_order: ["local-agent", "codex", "claude"], review_agents: ["deepseek", "deploy", "codex"], review_min_providers: 2 },
      review: { consult_agents: ["deepseek", "deploy", "codex", "claude"], council_rounds: 2, min_providers: 2 },
      writing: { advisory_order: ["deepseek", "deploy", "local-chat", "claude"], review_agents: ["deepseek", "deploy", "claude"], review_min_providers: 2 },
    },
  },
  quality: {
    quality_bias: 85,
    profiles: {
      coding: { edit_order: ["codex", "claude", "local-agent"], review_agents: ["codex", "claude", "deepseek", "deploy"], review_min_providers: 3 },
      review: { consult_agents: ["claude", "codex", "deepseek", "deploy"], council_rounds: 2, min_providers: 3 },
      writing: { advisory_order: ["claude", "deepseek", "deploy", "codex"], review_agents: ["claude", "codex", "deepseek", "deploy"], review_min_providers: 3 },
    },
  },
};

export function ensembleHome() {
  const env = process.env.ENSEMBLE_HOME;
  return env && env.trim() !== "" ? env : path.join(os.homedir(), ".ensemble");
}

function tuningPath() {
  return path.join(ensembleHome(), "tuning.json");
}

function callsLogPath() {
  return path.join(ensembleHome(), "calls.jsonl");
}

export function loadEnsembleAgents() {
  const file =
    process.env.ENSEMBLE_AGENTS_FILE ||
    path.resolve(__dirname, "..", "..", "..", "..", "ensemble-mcp", "agents.json");
  try {
    const arr = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(arr) && arr.length) return arr;
  } catch {
    // use fallback
  }
  return FALLBACK_AGENTS;
}

function loadDefaultOrchestrator() {
  const file = path.resolve(__dirname, "..", "..", "..", "..", "ensemble-mcp", "config.json");
  try {
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof cfg?.default_orchestrator === "string" && cfg.default_orchestrator.trim()) {
      return cfg.default_orchestrator.trim();
    }
  } catch {
    // fallback
  }
  return "claude";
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
    if (typeof item === "string" && item.trim() && !out.includes(item.trim())) {
      out.push(item.trim());
    }
  }
  return out.length ? out : [...fallback];
}

function cleanIsoOrNull(val) {
  if (val == null || val === "") return null;
  const s = String(val).trim();
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function sanitizeTuning(raw, agentIds = FALLBACK_AGENTS.map((a) => a.id)) {
  const src = raw && typeof raw === "object" ? raw : {};
  const validPresets = new Set(["savings", "balanced", "quality", "custom"]);
  const preset = validPresets.has(src.preset) ? src.preset : "balanced";
  const presetBase = PRESETS[preset] ?? PRESETS.balanced;
  const quality_bias = clampInt(src.quality_bias, 0, 100, presetBase.quality_bias);
  const default_orchestrator =
    typeof src.default_orchestrator === "string" && src.default_orchestrator.trim()
      ? src.default_orchestrator.trim()
      : null;
  const deepseek_model = DEEPSEEK_MODELS.includes(src.deepseek_model) ? src.deepseek_model : "auto";

  const allIds = new Set([...agentIds, ...Object.keys(src.agents ?? {})]);
  const agents = {};
  for (const id of allIds) {
    const a = src.agents?.[id];
    agents[id] = {
      enabled: a && typeof a.enabled === "boolean" ? a.enabled : true,
      disabled_until: cleanIsoOrNull(a?.disabled_until),
      note: typeof a?.note === "string" ? a.note.slice(0, 240) : "",
    };
  }

  const pSrc = src.profiles && typeof src.profiles === "object" ? src.profiles : {};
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

  const eSrc = src.escalation && typeof src.escalation === "object" ? src.escalation : {};
  const escalation = {
    route_around_busy_local: typeof eSrc.route_around_busy_local === "boolean" ? eSrc.route_around_busy_local : true,
    escalate_on_local_failure: typeof eSrc.escalate_on_local_failure === "boolean" ? eSrc.escalate_on_local_failure : true,
    min_acceptance_pct: clampInt(eSrc.min_acceptance_pct, 0, 100, 60),
    min_samples: clampInt(eSrc.min_samples, 1, 100, 5),
    stats_window_days: clampInt(eSrc.stats_window_days, 1, 365, 14),
    use_local_classifier: typeof eSrc.use_local_classifier === "boolean" ? eSrc.use_local_classifier : true,
    classifier_fallback: ["deploy", "deepseek"].includes(eSrc.classifier_fallback) ? eSrc.classifier_fallback : "deterministic",
    classifier_timeout_ms: clampInt(eSrc.classifier_timeout_ms, 500, 60000, 8000),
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

export function loadTuning() {
  const agentIds = loadEnsembleAgents().map((a) => a.id);
  try {
    const raw = JSON.parse(fs.readFileSync(tuningPath(), "utf8"));
    return sanitizeTuning(raw, agentIds);
  } catch {
    return sanitizeTuning({}, agentIds);
  }
}

export function writeTuning(data) {
  const agentIds = loadEnsembleAgents().map((a) => a.id);
  const next = sanitizeTuning(data, agentIds);
  next.updated_at = new Date().toISOString();
  fs.mkdirSync(ensembleHome(), { recursive: true });
  const file = tuningPath();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, file);
  return next;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function isLocalSlotBusy() {
  const file = path.join(ensembleHome(), "locks", "group-local-0.lock");
  try {
    const text = fs.readFileSync(file, "utf8");
    return pidAlive(parseInt(text, 10));
  } catch {
    return false;
  }
}

async function checkCoderHealth() {
  try {
    const res = await fetch(`${CODER_SERVER_URL.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.status === "ok";
  } catch {
    return false;
  }
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

export function computeEnsembleStats({ since, agent } = {}) {
  let content = "";
  try {
    content = fs.readFileSync(callsLogPath(), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const events = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line);
      if ((agent === undefined || evt.agent === agent) && (since === undefined || evt.ts >= since)) {
        events.push(evt);
      }
    } catch {
      // skip malformed
    }
  }
  const finishes = events.filter((e) => e.event === "finish" || e.event === "skipped");
  const groups = new Map();
  const group = (e) => {
    const k = `${e.agent}\u0000${e.model ?? ""}`;
    if (!groups.has(k)) {
      groups.set(k, {
        agent: e.agent,
        model: e.model ?? null,
        calls: 0,
        done: 0,
        durations: [],
        judged: 0,
        accepted: 0,
        partial: 0,
        rejected: 0,
        tokens_in: 0,
        tokens_out: 0,
        cost_usd: 0,
      });
    }
    return groups.get(k);
  };
  const finishByJob = new Map();
  for (const e of finishes) {
    const g = group(e);
    g.calls += 1;
    if (e.status === "done") g.done += 1;
    if (e.event === "finish" && e.duration_ms > 0) g.durations.push(e.duration_ms);
    g.tokens_in += e.tokens_in ?? 0;
    g.tokens_out += e.tokens_out ?? 0;
    g.cost_usd += e.cost_usd ?? 0;
    finishByJob.set(e.job_id, e);
  }
  const verdictByJob = new Map();
  for (const e of events) if (e.event === "verdict") verdictByJob.set(e.job_id, e);
  for (const [jobId, v] of verdictByJob) {
    const g = group(finishByJob.get(jobId) ?? v);
    g.judged += 1;
    if (v.accepted === true) g.accepted += 1;
    else if (v.accepted === "partial") g.partial += 1;
    else g.rejected += 1;
  }
  return [...groups.values()]
    .map((g) => ({
      agent: g.agent,
      model: g.model,
      calls: g.calls,
      done_pct: pct(g.done, g.calls),
      judged: g.judged,
      accepted_pct: pct(g.accepted + 0.5 * g.partial, g.judged),
      partial: g.partial,
      rejected: g.rejected,
      median_duration_ms: median(g.durations),
      tokens_in: g.tokens_in,
      tokens_out: g.tokens_out,
      cost_usd: Math.round(g.cost_usd * 1e6) / 1e6,
    }))
    .sort((a, b) => a.agent.localeCompare(b.agent) || String(a.model ?? "").localeCompare(String(b.model ?? "")));
}

function agentAvail(tuning, id, nowMs = Date.now()) {
  const entry = tuning.agents?.[id];
  if (!entry) return { available: true, reason: "enabled", disabledUntil: null, note: "" };
  const note = entry.note ?? "";
  if (entry.enabled === false) {
    return { available: false, reason: "disabled", disabledUntil: entry.disabled_until ?? null, note };
  }
  if (entry.disabled_until) {
    const ms = Date.parse(entry.disabled_until);
    if (Number.isFinite(ms) && ms > nowMs) {
      return { available: false, reason: "cooldown", disabledUntil: new Date(ms).toISOString(), note };
    }
  }
  return { available: true, reason: "enabled", disabledUntil: null, note };
}

function resolveDeepseekModel(tuning, { tool, role } = {}) {
  const pref = DEEPSEEK_MODELS.includes(tuning?.deepseek_model) ? tuning.deepseek_model : "auto";
  if (pref === "deepseek-v4-pro" || pref === "deepseek-flash") return pref;
  if (tool === "route" || role === "classifier") return "deepseek-flash";
  if (tool === "review" || tool === "council" || tool === "consult") return "deepseek-v4-pro";
  return (tuning?.quality_bias ?? 50) >= 50 ? "deepseek-v4-pro" : "deepseek-flash";
}

function renderGuidePreview(tuning, { localBusy, stats, defaultOrchestrator }) {
  const effOrch = tuning.default_orchestrator || defaultOrchestrator;
  const deployAvail = agentAvail(tuning, "deploy").available;
  const dsLine =
    tuning.deepseek_model === "auto"
      ? `- DeepSeek model: \`auto\` (\`deepseek-v4-pro\` for reviews/councils/consults and Balanced/Quality; currently \`${resolveDeepseekModel(tuning, { tool: "delegate" })}\` for single \`delegate\`, \`deepseek-flash\` for \`route\` classifier${deployAvail ? "; `deepseek-flash` offloads to `deploy` credit" : ""})`
      : `- DeepSeek model: \`${tuning.deepseek_model}\` (pinned; explicit \`model\` param still overrides${tuning.deepseek_model === "deepseek-flash" && deployAvail ? "; offloads to `deploy` credit" : ""})`;
  const unavailable = [];
  for (const id of Object.keys(tuning.agents)) {
    const av = agentAvail(tuning, id);
    if (!av.available) {
      const when = av.disabledUntil ? `until ${av.disabledUntil}` : "disabled manually";
      unavailable.push(`- \`${id}\`: ${when}${av.note ? ` (${av.note})` : ""}`);
    }
  }
  const minSamples = tuning.escalation.min_samples ?? 5;
  const minAcc = tuning.escalation.min_acceptance_pct ?? 60;
  const byAgent = new Map();
  for (const row of stats) {
    if (!row?.agent || row.agent === "ensemble") continue;
    const prev = byAgent.get(row.agent) ?? { judged: 0, acc: 0 };
    if (row.judged > 0 && row.accepted_pct != null) {
      prev.judged += row.judged;
      prev.acc += (row.accepted_pct / 100) * row.judged;
    }
    byAgent.set(row.agent, prev);
  }
  const demoted = [];
  for (const [id, agg] of byAgent) {
    if (agg.judged >= minSamples) {
      const p = Math.round((agg.acc / agg.judged) * 1000) / 10;
      if (p < minAcc) demoted.push(`\`${id}\` (${p}% over ${agg.judged})`);
    }
  }
  return [
    "## Active Tuning Policy",
    "",
    `- Preset: \`${tuning.preset}\` (quality_bias: ${tuning.quality_bias}/100) | Effective default orchestrator: \`${effOrch}\``,
    dsLine,
    `- Local slot (\`local-agent\` / \`local-chat\`): ${localBusy ? "BUSY (prefer `deepseek` for advice/reviews)" : "idle"}`,
    "- Unavailable agents (warn-only; skip automatically unless explicitly required):",
    ...(unavailable.length ? unavailable : ["- none (all configured agents available)"]),
    "- Task profile defaults:",
    `  - \`coding\`: edit order \`${tuning.profiles.coding.edit_order.join(" -> ")}\`; review \`${tuning.profiles.coding.review_agents.join(", ")}\` (min ${tuning.profiles.coding.review_min_providers} providers)`,
    `  - \`review\`: consult/council \`${tuning.profiles.review.consult_agents.join(", ")}\` (${tuning.profiles.review.council_rounds} rounds, min ${tuning.profiles.review.min_providers} providers)`,
    `  - \`writing\`: advisory order \`${tuning.profiles.writing.advisory_order.join(" -> ")}\`; review \`${tuning.profiles.writing.review_agents.join(", ")}\` (min ${tuning.profiles.writing.review_min_providers} providers)`,
    `- Escalation rules: route around busy local=${tuning.escalation.route_around_busy_local}, escalate on local failure=${tuning.escalation.escalate_on_local_failure}, acceptance floor=${minAcc}% (min ${minSamples} judged in ${tuning.escalation.stats_window_days}d)`,
    ...(demoted.length ? [`- Low-acceptance demotions: ${demoted.join(", ")}`] : []),
    "- Call `route` before non-trivial delegations or reviews to get an availability- and stats-aware recommendation.",
  ].join("\n");
}

export async function getTuningPayload() {
  const tuning = loadTuning();
  const agents = loadEnsembleAgents();
  const localBusy = isLocalSlotBusy();
  const coderHealthy = await checkCoderHealth();
  const since = new Date(Date.now() - (tuning.escalation.stats_window_days ?? 14) * 86_400_000).toISOString();
  const stats = computeEnsembleStats({ since });
  const defaultOrchestrator = loadDefaultOrchestrator();

  const availability = {};
  for (const a of agents) {
    availability[a.id] = agentAvail(tuning, a.id);
  }

  return {
    tuning,
    agents,
    status: {
      localSlotBusy: localBusy,
      coderHealthy,
      defaultOrchestrator,
      availability,
    },
    stats,
    guidePreview: renderGuidePreview(tuning, { localBusy, stats, defaultOrchestrator }),
  };
}

export async function saveTuningPayload(body) {
  writeTuning(body);
  return getTuningPayload();
}

export async function applyTuningPreset(preset) {
  const p = PRESETS[preset];
  if (!p) {
    const err = new Error(`Invalid preset "${preset}"`);
    err.statusCode = 400;
    throw err;
  }
  const current = loadTuning();
  writeTuning({
    ...current,
    preset,
    quality_bias: p.quality_bias,
    profiles: structuredClone(p.profiles),
  });
  return getTuningPayload();
}

export async function setAgentCooldown(agentId, patch = {}) {
  const current = loadTuning();
  if (!current.agents[agentId]) {
    const err = new Error(`Unknown agent "${agentId}"`);
    err.statusCode = 404;
    throw err;
  }
  const prev = current.agents[agentId];
  const nextAgent = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    disabled_until: patch.disabled_until !== undefined ? patch.disabled_until : prev.disabled_until,
    note: typeof patch.note === "string" ? patch.note : prev.note,
  };
  writeTuning({
    ...current,
    agents: { ...current.agents, [agentId]: nextAgent },
  });
  return getTuningPayload();
}

const seenDeepseekJobs = new Set();

export function scanEnsembleDeepseekCalls() {
  let content = "";
  try {
    content = fs.readFileSync(callsLogPath(), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return 0;
    throw err;
  }
  let count = 0;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt.event !== "finish" || evt.agent !== "deepseek" || !evt.job_id) continue;
    if (seenDeepseekJobs.has(evt.job_id)) continue;
    seenDeepseekJobs.add(evt.job_id);
    const ts = Date.parse(evt.ts);
    const added = recordDeepSeekUsage({
      sourceId: `ensemble:${evt.job_id}`,
      source: "ensemble",
      ts: Number.isFinite(ts) ? ts : Date.now(),
      model: evt.model || "deepseek-flash",
      inputTokens: Number(evt.tokens_in ?? 0) || 0,
      cacheReadTokens: 0,
      outputTokens: Number(evt.tokens_out ?? 0) || 0,
    });
    if (added) count += 1;
  }
  return count;
}

export function startEnsembleCallsWatcher() {
  try {
    scanEnsembleDeepseekCalls();
  } catch {
    // ignore startup read error
  }
  setInterval(() => {
    try {
      scanEnsembleDeepseekCalls();
    } catch {
      // ignore transient read error
    }
  }, CALLS_POLL_MS);
  registerRefresher(() => {
    scanEnsembleDeepseekCalls();
  });
}
