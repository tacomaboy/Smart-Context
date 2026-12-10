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

const BUCKET_MS = 30 * 60 * 1000;
const WINDOW_BUCKETS = 16; // 8 hours, scrolls forward as time passes
const MODES = ["share", "count"];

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
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const chartData = useMemo(() => {
    const buckets = new Map();

    for (const r of claudeRecords) {
      const key = bucketStart(r.ts);
      const bucket = buckets.get(key) ?? {};
      const tier = tierForClaudeModel(r.model);
      bucket[tier] = (bucket[tier] ?? 0) + 1;
      buckets.set(key, bucket);
    }
    for (const r of codexRecords) {
      const key = bucketStart(r.ts);
      const bucket = buckets.get(key) ?? {};
      const tier = tierForCodexModel(r.model);
      bucket[tier] = (bucket[tier] ?? 0) + 1;
      buckets.set(key, bucket);
    }
    for (const r of antigravityRecords) {
      const key = bucketStart(r.ts);
      const bucket = buckets.get(key) ?? {};
      const tier = tierForAntigravityModel(r.model);
      bucket[tier] = (bucket[tier] ?? 0) + 1;
      buckets.set(key, bucket);
    }
    for (const r of deepseekRecords) {
      const key = bucketStart(r.ts);
      const bucket = buckets.get(key) ?? {};
      const tier = tierForDeepSeekModel(r.model);
      bucket[tier] = (bucket[tier] ?? 0) + 1;
      buckets.set(key, bucket);
    }
    for (const r of ollamaRecords) {
      const key = bucketStart(r.ts);
      const bucket = buckets.get(key) ?? {};
      bucket.Ollama = (bucket.Ollama ?? 0) + 1;
      buckets.set(key, bucket);
    }

    const windowEnd = bucketStart(now);
    const rows = [];
    for (let i = WINDOW_BUCKETS - 1; i >= 0; i--) {
      const key = windowEnd - i * BUCKET_MS;
      rows.push({ key, label: formatBucketLabel(key), ...(buckets.get(key) ?? {}) });
    }
    return rows;
  }, [claudeRecords, codexRecords, antigravityRecords, deepseekRecords, ollamaRecords, now]);

  const hasAnyData = chartData.some((row) => TIERS.some((t) => row[t.key] > 0));
  const displayData = useMemo(() => toShare(chartData, mode), [chartData, mode]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Turns per 30-minute window over the last 8 hours across Claude Code, Codex, Antigravity, DeepSeek, and Ollama.
        </p>
        <div className="range-toggle">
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
          {TIERS.map((t) => (
            <Bar key={t.key} dataKey={t.key} stackId="a" fill={t.color} name={t.key} isAnimationActive={false} />
          ))}
        </BarChart>
      </ChartBox>
    </>
  );
}
