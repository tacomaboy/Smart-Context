import { useEffect, useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import {
  TIERS,
  buildModelSeries,
  formatModelLabel,
  tierForClaudeModel,
  tierForCodexModel,
  tierForAntigravityModel,
  tierForDeepSeekModel,
  toShare,
  shareTooltip,
} from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const RANGES = {
  "24h": { bucketMs: HOUR_MS, buckets: 24, labelFn: (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric" }) },
  "7d": { bucketMs: DAY_MS, buckets: 7, labelFn: (ts) => new Date(ts).toLocaleDateString([], { weekday: "short" }) },
};
const RANGE_KEYS = Object.keys(RANGES);
const MODES = ["share", "count"];
const GRANULARITIES = ["model", "tier"];

export function UsageBurnRatePanel() {
  const claudeRecords = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 50000);
  const codexRecords = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 50000);
  const antigravityRecords = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 50000);
  const deepseekRecords = useLiveSeries("/dashboard-api/deepseek-usage", "deepseek-usage", 50000);
  const ollamaRecords = useLiveSeries("/dashboard-api/ollama-requests", "ollama-request", 20000);
  const [range, setRange] = usePersistedState("usage-burn-rate.range", "24h", RANGE_KEYS);
  const [mode, setMode] = usePersistedState("usage-burn-rate.mode", "share", MODES);
  const [granularity, setGranularity] = usePersistedState("usage-burn-rate.granularity", "model", GRANULARITIES);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { bucketMs, buckets, labelFn } = RANGES[range];

  const { chartData, totalTurns, localShare, series } = useMemo(() => {
    const windowStart = now - buckets * bucketMs;
    const claudeInWindow = claudeRecords.filter((r) => r.ts >= windowStart);
    const codexInWindow = codexRecords.filter((r) => r.ts >= windowStart);
    const antigravityInWindow = antigravityRecords.filter((r) => r.ts >= windowStart);
    const deepseekInWindow = deepseekRecords.filter((r) => r.ts >= windowStart);
    const ollamaInWindow = ollamaRecords.filter((r) => r.ts >= windowStart);

    const bucketed = new Map();
    const seenKeys = new Set();
    function addTurn(ts, seriesKey) {
      const key = Math.floor(ts / bucketMs) * bucketMs;
      const bucket = bucketed.get(key) ?? {};
      bucket[seriesKey] = (bucket[seriesKey] ?? 0) + 1;
      bucketed.set(key, bucket);
      seenKeys.add(seriesKey);
    }
    const useModel = granularity === "model";
    for (const r of claudeInWindow) addTurn(r.ts, useModel ? formatModelLabel(r.model, "Claude") : tierForClaudeModel(r.model));
    for (const r of codexInWindow) addTurn(r.ts, useModel ? formatModelLabel(r.model, "Codex") : tierForCodexModel(r.model));
    for (const r of antigravityInWindow) addTurn(r.ts, useModel ? formatModelLabel(r.model, "Antigravity") : tierForAntigravityModel(r.model));
    for (const r of deepseekInWindow) addTurn(r.ts, useModel ? formatModelLabel(r.model, "deepseek-flash") : tierForDeepSeekModel(r.model));
    for (const r of ollamaInWindow) addTurn(r.ts, useModel ? formatModelLabel(r.model, "Ollama") : "Ollama");

    const windowEndBucket = Math.floor(now / bucketMs) * bucketMs;
    const rows = [];
    for (let i = buckets - 1; i >= 0; i--) {
      const key = windowEndBucket - i * bucketMs;
      rows.push({ key, label: labelFn(key), ...(bucketed.get(key) ?? {}) });
    }
    const total =
      claudeInWindow.length +
      codexInWindow.length +
      antigravityInWindow.length +
      deepseekInWindow.length +
      ollamaInWindow.length;
    return {
      chartData: rows,
      totalTurns: total,
      localShare: total ? Math.round((ollamaInWindow.length / total) * 100) : 0,
      series: useModel ? buildModelSeries(seenKeys) : TIERS,
    };
  }, [claudeRecords, codexRecords, antigravityRecords, deepseekRecords, ollamaRecords, granularity, now, bucketMs, buckets, labelFn]);

  const seriesKeys = useMemo(() => series.map((s) => s.key), [series]);

  const busiest = chartData.reduce(
    (max, row) => {
      const total = seriesKeys.reduce((sum, k) => sum + (row[k] ?? 0), 0);
      return total > max.total ? { label: row.label, total } : max;
    },
    { label: null, total: 0 },
  );

  const displayData = useMemo(() => toShare(chartData, mode, seriesKeys), [chartData, mode, seriesKeys]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Claude Code, Codex, Antigravity, DeepSeek, and Ollama turns per {range === "24h" ? "hour" : "day"}.
        </p>
        <div className="range-toggle">
          {Object.keys(RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
          <button className={granularity === "model" ? "active" : ""} onClick={() => setGranularity("model")}>
            models
          </button>
          <button className={granularity === "tier" ? "active" : ""} onClick={() => setGranularity("tier")}>
            tiers
          </button>
          <button className={mode === "share" ? "active" : ""} onClick={() => setMode("share")}>
            share
          </button>
          <button className={mode === "count" ? "active" : ""} onClick={() => setMode("count")}>
            count
          </button>
        </div>
      </div>
      <div className="stat-row">
        <div className="stat">
          <div className="stat-value">{totalTurns.toLocaleString()}</div>
          <div className="stat-label">Turns in window</div>
        </div>
        <div className="stat">
          <div className="stat-value">{localShare}%</div>
          <div className="stat-label">Ran on local Ollama</div>
        </div>
        <div className="stat">
          <div className="stat-value">{busiest.label ?? "--"}</div>
          <div className="stat-label">Busiest {range === "24h" ? "hour" : "day"}</div>
        </div>
      </div>
      <ChartBox height={240}>
        <BarChart data={displayData}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
          <XAxis dataKey="label" />
          <YAxis
            allowDecimals={false}
            width={44}
            domain={mode === "share" ? [0, 100] : undefined}
            unit={mode === "share" ? "%" : undefined}
          />
          <Tooltip formatter={shareTooltip(mode)} />
          <Legend />
          {series.map((s) => (
            <Bar key={s.key} dataKey={s.key} stackId="a" fill={s.color} name={s.key} isAnimationActive={false} />
          ))}
        </BarChart>
      </ChartBox>
    </>
  );
}
