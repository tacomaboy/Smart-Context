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

const BUCKET_MS = 30 * 60 * 1000;
const WINDOW_BUCKETS = 16; // 8 hours, scrolls forward as time passes
const MODES = ["share", "count"];
const GRANULARITIES = ["model", "tier"];

function bucketStart(ts) {
  return Math.floor(ts / BUCKET_MS) * BUCKET_MS;
}

function formatBucketLabel(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function ModelUsagePanel() {
  const claudeRecords = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 20000);
  const codexRecords = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 20000);
  const antigravityRecords = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 20000);
  const deepseekRecords = useLiveSeries("/dashboard-api/deepseek-usage", "deepseek-usage", 20000);
  const ollamaRecords = useLiveSeries("/dashboard-api/ollama-requests", "ollama-request", 5000);
  const [mode, setMode] = usePersistedState("model-usage.mode", "share", MODES);
  const [granularity, setGranularity] = usePersistedState("model-usage.granularity", "model", GRANULARITIES);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { chartData, series } = useMemo(() => {
    const windowStart = bucketStart(now) - (WINDOW_BUCKETS - 1) * BUCKET_MS;
    const buckets = new Map();
    const seenKeys = new Set();
    const useModel = granularity === "model";

    function add(ts, seriesKey) {
      if (ts < windowStart) return;
      const key = bucketStart(ts);
      const bucket = buckets.get(key) ?? {};
      bucket[seriesKey] = (bucket[seriesKey] ?? 0) + 1;
      buckets.set(key, bucket);
      seenKeys.add(seriesKey);
    }

    for (const r of claudeRecords) add(r.ts, useModel ? formatModelLabel(r.model, "Claude") : tierForClaudeModel(r.model));
    for (const r of codexRecords) add(r.ts, useModel ? formatModelLabel(r.model, "Codex") : tierForCodexModel(r.model));
    for (const r of antigravityRecords) add(r.ts, useModel ? formatModelLabel(r.model, "Antigravity") : tierForAntigravityModel(r.model));
    for (const r of deepseekRecords) add(r.ts, useModel ? formatModelLabel(r.model, "deepseek-flash") : tierForDeepSeekModel(r.model));
    for (const r of ollamaRecords) add(r.ts, useModel ? formatModelLabel(r.model, "Ollama") : "Ollama");

    const windowEnd = bucketStart(now);
    const rows = [];
    for (let i = WINDOW_BUCKETS - 1; i >= 0; i--) {
      const key = windowEnd - i * BUCKET_MS;
      rows.push({ key, label: formatBucketLabel(key), ...(buckets.get(key) ?? {}) });
    }
    return {
      chartData: rows,
      series: useModel ? buildModelSeries(seenKeys) : TIERS,
    };
  }, [claudeRecords, codexRecords, antigravityRecords, deepseekRecords, ollamaRecords, granularity, now]);

  const seriesKeys = useMemo(() => series.map((s) => s.key), [series]);
  const hasAnyData = chartData.some((row) => seriesKeys.some((k) => row[k] > 0));
  const displayData = useMemo(() => toShare(chartData, mode, seriesKeys), [chartData, mode, seriesKeys]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Turns per 30-minute window over the last 8 hours across Claude Code, Codex, Antigravity, DeepSeek, and Ollama.
        </p>
        <div className="range-toggle">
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
      {!hasAnyData && <p className="muted">No activity in the current window yet.</p>}
      <ChartBox height={250}>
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
