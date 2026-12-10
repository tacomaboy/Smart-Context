import { useEffect, useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import {
  TIERS,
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

export function UsageBurnRatePanel() {
  const claudeRecords = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 50000);
  const codexRecords = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 50000);
  const antigravityRecords = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 50000);
  const deepseekRecords = useLiveSeries("/dashboard-api/deepseek-usage", "deepseek-usage", 50000);
  const ollamaRecords = useLiveSeries("/dashboard-api/ollama-requests", "ollama-request", 20000);
  const [range, setRange] = usePersistedState("usage-burn-rate.range", "24h", RANGE_KEYS);
  const [mode, setMode] = usePersistedState("usage-burn-rate.mode", "share", MODES);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { bucketMs, buckets, labelFn } = RANGES[range];

  const { chartData, totalTurns, localShare } = useMemo(() => {
    const windowStart = now - buckets * bucketMs;
    const claudeInWindow = claudeRecords.filter((r) => r.ts >= windowStart);
    const codexInWindow = codexRecords.filter((r) => r.ts >= windowStart);
    const antigravityInWindow = antigravityRecords.filter((r) => r.ts >= windowStart);
    const deepseekInWindow = deepseekRecords.filter((r) => r.ts >= windowStart);
    const ollamaInWindow = ollamaRecords.filter((r) => r.ts >= windowStart);

    const bucketed = new Map();
    function addTurn(ts, tier) {
      const key = Math.floor(ts / bucketMs) * bucketMs;
      const bucket = bucketed.get(key) ?? {};
      bucket[tier] = (bucket[tier] ?? 0) + 1;
      bucketed.set(key, bucket);
    }
    for (const r of claudeInWindow) addTurn(r.ts, tierForClaudeModel(r.model));
    for (const r of codexInWindow) addTurn(r.ts, tierForCodexModel(r.model));
    for (const r of antigravityInWindow) addTurn(r.ts, tierForAntigravityModel(r.model));
    for (const r of deepseekInWindow) addTurn(r.ts, tierForDeepSeekModel(r.model));
    for (const r of ollamaInWindow) addTurn(r.ts, "Ollama");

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
    };
  }, [claudeRecords, codexRecords, antigravityRecords, deepseekRecords, ollamaRecords, now, bucketMs, buckets, labelFn]);

  const busiest = chartData.reduce(
    (max, row) => {
      const total = TIERS.reduce((sum, t) => sum + (row[t.key] ?? 0), 0);
      return total > max.total ? { label: row.label, total } : max;
    },
    { label: null, total: 0 },
  );

  const displayData = useMemo(() => toShare(chartData, mode), [chartData, mode]);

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
          {TIERS.map((t) => (
            <Bar key={t.key} dataKey={t.key} stackId="a" fill={t.color} name={t.key} isAnimationActive={false} />
          ))}
        </BarChart>
      </ChartBox>
    </>
  );
}
