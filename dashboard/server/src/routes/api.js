import express from "express";
import { append, readJson, readLast, writeJson } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";
import { listProviders } from "../providers/registry.js";
import { refreshAll } from "../services/refreshRegistry.js";
import { getEnergySummary } from "../services/gpuEnergyMonitor.js";
import { getDeepSeekBalanceStatus } from "../services/deepseekBalancePoller.js";
import { getSmartContextHealth, getSmartContextSavings } from "../services/smartContextPoller.js";
import {
  getLocalModelControlStatus,
  listInstalledOllamaModels,
  startCoderServer,
  startOllamaModel,
  stopCoderServer,
  stopOllamaModel,
} from "../services/localModelControl.js";
import {
  applyTuningPreset,
  computeEnsembleStats,
  getTuningPayload,
  saveTuningPayload,
  setAgentCooldown,
} from "../services/ensembleTuning.js";

export const apiRouter = express.Router();

const ALLOWED_GRID_COLS = new Set([12, 16, 24]);

export function clampLimit(raw, fallback, max) {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

export function sanitizeLayout(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.tabs) || body.tabs.length === 0) {
    return null;
  }
  const rawCols = Number(body.gridCols);
  const gridCols = ALLOWED_GRID_COLS.has(rawCols) ? rawCols : 12;

  let canvasWidth = "full";
  if (body.canvasWidth !== "full" && body.canvasWidth != null) {
    const w = Number(body.canvasWidth);
    if (Number.isFinite(w)) {
      canvasWidth = Math.min(5120, Math.max(1000, Math.round(w)));
    }
  }

  const tabs = [];
  for (const tab of body.tabs.slice(0, 20)) {
    if (!tab || typeof tab.id !== "string" || typeof tab.label !== "string" || !Array.isArray(tab.items)) {
      return null;
    }
    const items = [];
    for (const item of tab.items.slice(0, 50)) {
      if (!item || typeof item.id !== "string") return null;
      const rawSpan = Number(item.colSpan);
      const colSpan = Number.isFinite(rawSpan) ? Math.min(gridCols, Math.max(2, Math.round(rawSpan))) : gridCols;
      const rawHeight = item.height == null ? null : Number(item.height);
      const height =
        rawHeight != null && Number.isFinite(rawHeight) ? Math.min(1600, Math.max(180, Math.round(rawHeight))) : null;
      items.push({ id: item.id, colSpan, height });
    }
    tabs.push({ id: tab.id, label: tab.label.slice(0, 60), items });
  }
  return {
    version: Number(body.version) || 1,
    activeTab: typeof body.activeTab === "string" ? body.activeTab : tabs[0].id,
    canvasWidth,
    gridCols,
    tabs,
  };
}

apiRouter.get("/providers", (req, res) => {
  res.json({ providers: listProviders() });
});

apiRouter.post("/refresh", async (req, res) => {
  await refreshAll();
  res.json({ ok: true });
});

apiRouter.get("/ollama-perf", (req, res) => {
  res.json(readLast("ollama-perf", clampLimit(req.query.limit, 500, 10_000)));
});

apiRouter.get("/gpu-usage", (req, res) => {
  res.json(readLast("gpu-usage", clampLimit(req.query.limit, 500, 10_000)));
});

apiRouter.get("/ollama-requests", (req, res) => {
  res.json(readLast("ollama-requests", clampLimit(req.query.limit, 500, 50_000)));
});

apiRouter.get("/claude-code-usage", (req, res) => {
  res.json(readLast("claude-code-usage", clampLimit(req.query.limit, 5000, 200_000)));
});

apiRouter.get("/codex-usage", (req, res) => {
  res.json(readLast("codex-usage", clampLimit(req.query.limit, 5000, 200_000)));
});

const DEFAULT_AG_LIMITS = {
  planLabel: "Estimated",
  fiveHourCeiling: 25_000_000,
  weeklyCeiling: 150_000_000,
  customFiveHour: false,
  customWeekly: false,
};

export function sanitizeAntigravityLimits(body) {
  if (!body || typeof body !== "object") return null;
  const rawLabel = typeof body.planLabel === "string" ? body.planLabel.trim() : "";
  const planLabel = (rawLabel || DEFAULT_AG_LIMITS.planLabel).slice(0, 32);

  const raw5h = Number(body.fiveHourCeiling);
  const fiveHourCeiling = Number.isFinite(raw5h)
    ? Math.min(10_000_000_000, Math.max(100_000, Math.round(raw5h)))
    : DEFAULT_AG_LIMITS.fiveHourCeiling;

  const raw7d = Number(body.weeklyCeiling);
  const weeklyCeiling = Number.isFinite(raw7d)
    ? Math.min(50_000_000_000, Math.max(500_000, Math.round(raw7d)))
    : DEFAULT_AG_LIMITS.weeklyCeiling;

  return {
    planLabel,
    fiveHourCeiling,
    weeklyCeiling,
    customFiveHour: !!body.customFiveHour,
    customWeekly: !!body.customWeekly,
  };
}

apiRouter.get("/antigravity-usage", (req, res) => {
  res.json(readLast("antigravity-usage", clampLimit(req.query.limit, 5000, 200_000)));
});

apiRouter.get("/antigravity-rate-limits", (req, res) => {
  res.json(readLast("antigravity-rate-limits", clampLimit(req.query.limit, 2000, 10_000)));
});

apiRouter.post("/antigravity-rate-limits", (req, res) => {
  const ts = Date.now();
  const windowType = req.body?.windowType === "seven_day" ? "seven_day" : "five_hour";
  const record = {
    ts,
    id: `manual:${ts}`,
    conversationId: null,
    stepIndex: null,
    model: null,
    windowType,
    error: "Marked manually",
    source: "manual",
  };
  append("antigravity-rate-limits", record);
  broadcast("antigravity-rate-limits", record);
  res.status(201).json({ ok: true, record });
});

apiRouter.get("/antigravity-limits", (req, res) => {
  res.json(readJson("antigravity-limits", DEFAULT_AG_LIMITS));
});

apiRouter.put("/antigravity-limits", (req, res) => {
  const sanitized = sanitizeAntigravityLimits(req.body);
  if (!sanitized) return res.status(400).json({ error: "invalid antigravity limits payload" });
  writeJson("antigravity-limits", sanitized, { pretty: true });
  broadcast("antigravity-limits", sanitized);
  res.json({ ok: true, limits: sanitized });
});

apiRouter.get("/layout", (req, res) => {
  res.json({ layout: readJson("layout", null) });
});

apiRouter.put("/layout", (req, res) => {
  const sanitized = sanitizeLayout(req.body);
  if (!sanitized) return res.status(400).json({ error: "invalid layout payload" });
  writeJson("layout", sanitized, { pretty: true });
  res.json({ ok: true, layout: sanitized });
});

apiRouter.delete("/layout", (req, res) => {
  writeJson("layout", null);
  res.json({ ok: true });
});

apiRouter.get("/codex-rate-limits", (req, res) => {
  res.json(readLast("codex-rate-limits", clampLimit(req.query.limit, 2000, 10_000)));
});

apiRouter.get("/gpu-energy", (req, res) => {
  const summary = getEnergySummary();
  if (!summary) return res.status(503).json({ error: "energy monitor not started" });
  res.json(summary);
});

apiRouter.get("/claude-rate-limits", (req, res) => {
  res.json(readLast("claude-rate-limits", clampLimit(req.query.limit, 2000, 10_000)));
});

apiRouter.get("/claude-plan", (req, res) => {
  res.json(readLast("claude-plan", clampLimit(req.query.limit, 1000, 10_000)));
});

apiRouter.get("/claude-plan-limits", (req, res) => {
  res.json(readLast("claude-plan-limits", clampLimit(req.query.limit, 2000, 10_000)));
});

apiRouter.get("/smartcontext-requests", (req, res) => {
  res.json(readLast("smartcontext-requests", clampLimit(req.query.limit, 5000, 50_000)));
});

apiRouter.get("/smartcontext-health", (req, res) => {
  res.json(getSmartContextHealth());
});

apiRouter.get("/smartcontext-savings", (req, res) => {
  res.json(getSmartContextSavings() ?? {});
});

apiRouter.get("/deepseek-usage", (req, res) => {
  res.json(readLast("deepseek-usage", clampLimit(req.query.limit, 20000, 200_000)));
});

apiRouter.get("/deepseek-balance", (req, res) => {
  res.json({
    ...getDeepSeekBalanceStatus(),
    history: readLast("deepseek-balance", clampLimit(req.query.limit, 2000, 10_000)),
  });
});

apiRouter.get("/local-models/status", (req, res) => {
  res.json(getLocalModelControlStatus());
});

apiRouter.get("/local-models/installed", async (req, res) => {
  res.json(await listInstalledOllamaModels());
});

apiRouter.post("/local-models/ollama/start", (req, res) => {
  try {
    const result = startOllamaModel(req.body?.model, {
      unloadOthers: !!req.body?.unloadOthers,
      syncSmartContext: req.body?.syncSmartContext !== false,
    });
    if (result.busy) return res.status(409).json(result);
    res.status(202).json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

apiRouter.post("/local-models/ollama/stop", (req, res) => {
  try {
    const result = stopOllamaModel(req.body?.model);
    if (result.busy) return res.status(409).json(result);
    res.status(202).json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

apiRouter.post("/local-models/coder/start", (req, res) => {
  try {
    const result = startCoderServer(req.body?.model, { restart: !!req.body?.restart });
    if (result.busy) return res.status(409).json(result);
    if (result.missingScript) return res.status(404).json(result);
    res.status(202).json(result);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

apiRouter.post("/local-models/coder/stop", (req, res) => {
  const result = stopCoderServer();
  if (result.busy) return res.status(409).json(result);
  res.status(202).json(result);
});

apiRouter.get("/ensemble/tuning", async (req, res) => {
  try {
    res.json(await getTuningPayload());
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

apiRouter.put("/ensemble/tuning", async (req, res) => {
  try {
    const payload = await saveTuningPayload(req.body);
    broadcast("ensemble-tuning", payload);
    res.json(payload);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: String(err.message || err) });
  }
});

apiRouter.post("/ensemble/tuning/preset", async (req, res) => {
  try {
    const payload = await applyTuningPreset(req.body?.preset);
    broadcast("ensemble-tuning", payload);
    res.json(payload);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: String(err.message || err) });
  }
});

apiRouter.post("/ensemble/tuning/agent/:id/cooldown", async (req, res) => {
  try {
    const payload = await setAgentCooldown(req.params.id, req.body ?? {});
    broadcast("ensemble-tuning", payload);
    res.json(payload);
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: String(err.message || err) });
  }
});

apiRouter.get("/ensemble/stats", (req, res) => {
  try {
    const since = typeof req.query.since === "string" ? req.query.since : undefined;
    const agent = typeof req.query.agent === "string" ? req.query.agent : undefined;
    res.json({ stats: computeEnsembleStats({ since, agent }) });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});
