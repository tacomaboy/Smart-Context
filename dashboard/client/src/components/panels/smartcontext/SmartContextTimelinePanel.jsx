import { useEffect, useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { formatCount } from "../../../lib/format";
import { contextMetrics } from "../../../lib/smartContext";
import { ChartBox } from "../../shared/ChartBox";

const HOUR_MS = 60 * 60 * 1000;
const MAX_PER_REQUEST_BARS = 250;
const TARGET_SLICES = 200;

const RANGES = {
  "5h": 5 * HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
};

function formatTick(ts, range) {
  const d = new Date(ts);
  if (range === "7d") {
    return d.toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric" });
  }
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function TimelineTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  const isSlice = row.count > 1;
  return (
    <div className="sc-tooltip">
      <div className="sc-tooltip-title">
        {new Date(row.ts).toLocaleString([], {
          month: "numeric",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit",
        })}
      </div>
      {isSlice ? (
        <div className="sc-tooltip-row">
          <span>Slice avg ({row.count} reqs):</span>
          <span>peak {formatCount(row.maxOriginal)}</span>
        </div>
      ) : (
        <>
          <div className="sc-tooltip-row">
            <span>Model:</span>
            <span>{row.model}</span>
          </div>
          <div className="sc-tooltip-row">
            <span>Outcome:</span>
            <span>{row.outcome}</span>
          </div>
        </>
      )}
      <div className="sc-tooltip-row">
        <span>Sent context:</span>
        <span>{formatCount(row.sent)}</span>
      </div>
      <div className="sc-tooltip-row">
        <span>Trimmed:</span>
        <span className="good">{formatCount(row.trimmed)}</span>
      </div>
      <div className="sc-tooltip-row">
        <span>Est. original:</span>
        <span>{formatCount(row.original)}</span>
      </div>
      <div className="sc-tooltip-row">
        <span>% Trimmed:</span>
        <span>{row.pctSaved.toFixed(1)}%</span>
      </div>
    </div>
  );
}

export function SmartContextTimelinePanel() {
  const records = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const [range, setRange] = useState("24h");
  const [modelFilter, setModelFilter] = useState("all");
  const [onlyTrimmed, setOnlyTrimmed] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { models, chartData, summary, downsampled } = useMemo(() => {
    const cutoff = now - RANGES[range];
    const inWindow = records.filter((r) => r.ts >= cutoff).sort((a, b) => a.ts - b.ts);

    const modelSet = new Set();
    for (const r of inWindow) if (r.model) modelSet.add(r.model);
    const models = [...modelSet].sort((a, b) => a.localeCompare(b));

    const matching = [];
    for (const r of inWindow) {
      if (modelFilter !== "all" && r.model !== modelFilter) continue;
      const m = contextMetrics(r);
      if (onlyTrimmed && m.trimmed <= 0) continue;
      matching.push({
        ts: r.ts,
        model: r.model || "unknown",
        outcome: r.outcome || "unknown",
        sent: m.sent,
        trimmed: m.trimmed,
        original: m.original,
        pctSaved: m.pctSaved,
      });
    }

    let sumSent = 0;
    let sumTrimmed = 0;
    let peakOriginal = 0;
    let trimmedCount = 0;
    let sumPctOnTrimmed = 0;
    for (const item of matching) {
      sumSent += item.sent;
      sumTrimmed += item.trimmed;
      if (item.original > peakOriginal) peakOriginal = item.original;
      if (item.trimmed > 0) {
        trimmedCount += 1;
        sumPctOnTrimmed += item.pctSaved;
      }
    }

    const summary = {
      count: matching.length,
      avgSent: matching.length ? Math.round(sumSent / matching.length) : 0,
      peakOriginal,
      totalTrimmed: sumTrimmed,
      trimmedCount,
      avgCutPct: trimmedCount ? sumPctOnTrimmed / trimmedCount : 0,
    };

    let downsampled = false;
    let chartData;

    if (matching.length <= MAX_PER_REQUEST_BARS) {
      chartData = matching.map((item) => ({
        ...item,
        count: 1,
        maxOriginal: item.original,
        label: formatTick(item.ts, range),
      }));
    } else {
      downsampled = true;
      const stride = Math.ceil(matching.length / TARGET_SLICES);
      chartData = [];
      for (let i = 0; i < matching.length; i += stride) {
        const slice = matching.slice(i, i + stride);
        const sSent = slice.reduce((acc, x) => acc + x.sent, 0);
        const sTrim = slice.reduce((acc, x) => acc + x.trimmed, 0);
        const sOrig = slice.reduce((acc, x) => acc + x.original, 0);
        const maxOrig = slice.reduce((mx, x) => Math.max(mx, x.original), 0);
        const avgSent = Math.round(sSent / slice.length);
        const avgTrimmed = Math.round(sTrim / slice.length);
        const avgOrig = Math.round(sOrig / slice.length);
        const midTs = slice[Math.floor(slice.length / 2)].ts;
        chartData.push({
          ts: midTs,
          label: formatTick(midTs, range),
          count: slice.length,
          maxOriginal: maxOrig,
          sent: avgSent,
          trimmed: avgTrimmed,
          original: avgOrig,
          pctSaved: avgOrig > 0 ? (avgTrimmed / avgOrig) * 100 : 0,
        });
      }
    }

    return { models, chartData, summary, downsampled };
  }, [records, range, modelFilter, onlyTrimmed, now]);

  const effectiveModel = modelFilter === "all" || models.includes(modelFilter) ? modelFilter : "all";

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Context size per request over time, stacked as sent context plus trimmed portion.
        </p>
        <div className="range-toggle">
          <select
            className="panel-filter-select"
            aria-label="Filter requests by model"
            value={effectiveModel}
            onChange={(e) => setModelFilter(e.target.value)}
          >
            <option value="all">All models</option>
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={onlyTrimmed ? "active" : ""}
            onClick={() => setOnlyTrimmed((v) => !v)}
            title="Show only requests where SmartContext trimmed tokens"
          >
            trimmed only
          </button>
          {Object.keys(RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
        </div>
      </div>

      {summary.count === 0 ? (
        <p className="muted">No matching requests in the last {range}.</p>
      ) : (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat-value">{summary.count.toLocaleString()}</div>
              <div className="stat-label">Requests shown</div>
              <div className="stat-sub muted">{summary.trimmedCount.toLocaleString()} trimmed</div>
            </div>
            <div className="stat">
              <div className="stat-value">{formatCount(summary.avgSent)}</div>
              <div className="stat-label">Avg sent context</div>
            </div>
            <div className="stat">
              <div className="stat-value">{formatCount(summary.peakOriginal)}</div>
              <div className="stat-label">Peak context</div>
            </div>
            <div className="stat">
              <div className="stat-value">{formatCount(summary.totalTrimmed)}</div>
              <div className="stat-label">Total trimmed</div>
              <div className="stat-sub muted">
                {summary.trimmedCount > 0 ? `avg ${summary.avgCutPct.toFixed(1)}% cut when trimmed` : "no trims"}
              </div>
            </div>
          </div>

          <ChartBox height={250}>
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="label" minTickGap={32} />
              <YAxis tickFormatter={formatCount} width={52} />
              <Tooltip content={<TimelineTooltip />} />
              <Legend />
              <Bar dataKey="sent" stackId="req" fill="var(--accent)" name="Sent context" isAnimationActive={false} />
              <Bar dataKey="trimmed" stackId="req" fill="var(--good)" name="Trimmed" isAnimationActive={false} />
            </BarChart>
          </ChartBox>

          {downsampled && (
            <p className="muted" style={{ marginTop: 6, marginBottom: 0, fontSize: "0.76rem" }}>
              {summary.count.toLocaleString()} requests grouped into {chartData.length} slices (slice averages shown)
              — pick <code>5h</code>, toggle <code>trimmed only</code>, or filter by model for per-request bars.
            </p>
          )}
        </>
      )}
    </>
  );
}
