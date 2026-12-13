import { useEffect, useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { formatCount } from "../../../lib/format";
import { formatModelLabel } from "../../../lib/modelTiers";
import { contextMetrics, providerForRecord } from "../../../lib/smartContext";
import { ChartBox } from "../../shared/ChartBox";

const HOUR_MS = 60 * 60 * 1000;

const RANGES = {
  "5h": 5 * HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
};

const METRICS = {
  avg: "avg",
  peak: "peak",
  total: "total",
};

function ModelContextTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  const totalDisplayed = row.sent + row.trimmed;
  return (
    <div className="sc-tooltip">
      <div className="sc-tooltip-title">{row.model}</div>
      <div className="sc-tooltip-row">
        <span>Requests:</span>
        <span>
          {row.requests.toLocaleString()} ({row.trimmedReqs.toLocaleString()} trimmed)
        </span>
      </div>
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
        <span>{formatCount(totalDisplayed)}</span>
      </div>
      <div className="sc-tooltip-row">
        <span>% Saved:</span>
        <span>{row.pctSaved.toFixed(1)}%</span>
      </div>
    </div>
  );
}

export function SmartContextModelsPanel() {
  const records = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const [range, setRange] = useState("24h");
  const [metric, setMetric] = useState(METRICS.avg);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const rows = useMemo(() => {
    const cutoff = now - RANGES[range];
    const byModel = new Map();

    for (const r of records) {
      if (r.ts < cutoff) continue;
      const model = r.model || "unknown";
      const m = contextMetrics(r);
      const entry = byModel.get(model) ?? {
        model,
        provider: providerForRecord(r),
        requests: 0,
        trimmedReqs: 0,
        totalSent: 0,
        totalTrimmed: 0,
        totalOriginal: 0,
        peakSent: 0,
        peakTrimmed: 0,
        peakOriginal: 0,
      };

      entry.requests += 1;
      if (m.trimmed > 0) entry.trimmedReqs += 1;
      entry.totalSent += m.sent;
      entry.totalTrimmed += m.trimmed;
      entry.totalOriginal += m.original;
      if (m.original > entry.peakOriginal) {
        entry.peakOriginal = m.original;
        entry.peakSent = m.sent;
        entry.peakTrimmed = m.trimmed;
      }
      byModel.set(model, entry);
    }

    return [...byModel.values()]
      .map((e) => {
        const avgSent = e.requests ? Math.round(e.totalSent / e.requests) : 0;
        const avgTrimmed = e.requests ? Math.round(e.totalTrimmed / e.requests) : 0;
        const pctSaved = e.totalOriginal > 0 ? (e.totalTrimmed / e.totalOriginal) * 100 : 0;
        const sent =
          metric === METRICS.avg ? avgSent : metric === METRICS.peak ? e.peakSent : e.totalSent;
        const trimmed =
          metric === METRICS.avg ? avgTrimmed : metric === METRICS.peak ? e.peakTrimmed : e.totalTrimmed;
        return {
          ...e,
          label: formatModelLabel(e.model, e.model),
          avgSent,
          avgTrimmed,
          pctSaved,
          sent,
          trimmed,
        };
      })
      .sort((a, b) => b.totalOriginal - a.totalOriginal);
  }, [records, range, metric, now]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Context size sent vs. trimmed per active model over the selected window.
        </p>
        <div className="range-toggle">
          {Object.keys(RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
          {Object.keys(METRICS).map((key) => (
            <button key={key} className={key === metric ? "active" : ""} onClick={() => setMetric(key)}>
              {key}
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="muted">No active models through Smart Context in the last {range}.</p>
      ) : (
        <>
          <ChartBox height={Math.max(220, rows.length * 40 + 44)}>
            <BarChart data={rows} layout="vertical" margin={{ left: 8, right: 16 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis type="number" tickFormatter={formatCount} />
              <YAxis type="category" dataKey="label" width={145} tick={{ fontSize: 12 }} />
              <Tooltip content={<ModelContextTooltip />} />
              <Legend />
              <Bar dataKey="sent" stackId="ctx" fill="var(--accent)" name="Sent context" isAnimationActive={false} />
              <Bar dataKey="trimmed" stackId="ctx" fill="var(--good)" name="Trimmed" isAnimationActive={false} />
            </BarChart>
          </ChartBox>

          <table className="data-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Requests</th>
                <th>Avg context</th>
                <th>Peak context</th>
                <th>Total trimmed</th>
                <th>% Saved</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.model}>
                  <td>
                    <code>{r.model}</code>
                  </td>
                  <td>
                    {r.requests.toLocaleString()}
                    {r.trimmedReqs > 0 ? (
                      <span className="muted"> ({r.trimmedReqs} trimmed)</span>
                    ) : null}
                  </td>
                  <td>{formatCount(r.avgSent)}</td>
                  <td>{formatCount(r.peakOriginal)}</td>
                  <td className={r.totalTrimmed > 0 ? "good" : "muted"}>{formatCount(r.totalTrimmed)}</td>
                  <td>{r.pctSaved > 0 ? `${r.pctSaved.toFixed(1)}%` : "0%"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
