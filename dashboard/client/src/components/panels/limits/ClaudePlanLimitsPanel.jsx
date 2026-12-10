import { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { currentPlan, formatTier } from "../../../lib/burndown";
import { ChartBox } from "../../shared/ChartBox";
import { Meter } from "../../shared/Meter";

const LINE_COLORS = ["var(--accent)", "var(--tier-gpt)", "var(--tier-fable)", "var(--tier-opus)"];
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function windowLabel(key) {
  if (key === "5h") return "5-hour window";
  if (key === "7d") return "Weekly window";
  const sub = /^7d_(.+)$/.exec(key);
  if (sub) return `Weekly (${sub[1].replace(/_/g, " ")})`;
  return key.replace(/_/g, " ");
}

function rank(key) {
  if (key === "5h") return 0;
  if (key === "7d") return 1;
  return 2;
}

function sortKeys(keys) {
  return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function windowKeysOf(record) {
  const windows = record.windows ?? {};
  return sortKeys(
    Object.keys(windows).filter((k) => {
      const u = windows[k]?.utilization;
      return typeof u === "number" && Number.isFinite(u);
    }),
  );
}

export function ClaudePlanLimitsPanel() {
  const records = useLiveSeries("/dashboard-api/claude-plan-limits", "claude-plan-limits", 2000);
  const planRecords = useLiveSeries("/dashboard-api/claude-plan", "claude-plan", 1000);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { latest, chartData, chartKeys, planLabel } = useMemo(() => {
    const sorted = [...records].sort((a, b) => a.ts - b.ts);
    const latest = sorted[sorted.length - 1] ?? null;

    const cutoff = Date.now() - SEVEN_DAYS_MS;
    const recent = sorted.filter((r) => r.ts >= cutoff);

    const keySet = new Set();
    for (const r of recent) for (const k of windowKeysOf(r)) keySet.add(k);

    const chartData = recent.map((r) => {
      const row = {
        label: new Date(r.ts).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric" }),
      };
      for (const k of windowKeysOf(r)) row[k] = r.windows[k].utilization * 100;
      return row;
    });

    const planLabel = planRecords.length ? formatTier(currentPlan(planRecords)?.tier) : null;
    return { latest, chartData, chartKeys: sortKeys([...keySet]), planLabel };
  }, [records, planRecords]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Plan utilization captured from Anthropic response headers via Smart Context. Expired windows show as reset
          until traffic passes through again.
        </p>
        {planLabel && <span className="badge">{planLabel}</span>}
      </div>

      {!latest && (
        <p className="muted">
          No Claude plan readings yet. They appear after Claude traffic runs through Smart Context.
        </p>
      )}

      {latest && (
        <div className="limit-block">
          <div className="meter-row">
            {windowKeysOf(latest).map((k) => {
              const resetsAt = latest.windows[k].resets_at;
              return (
                <Meter
                  key={k}
                  label={windowLabel(k)}
                  percent={latest.windows[k].utilization * 100}
                  resetsAt={resetsAt}
                  now={now}
                  resetNotice={
                    resetsAt
                      ? `Reset ${new Date(resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}; no reading since.`
                      : undefined
                  }
                />
              );
            })}
          </div>
          <p className="muted">Last reading {new Date(latest.ts).toLocaleString()}</p>
        </div>
      )}

      {chartData.length > 1 && (
        <ChartBox height={200}>
          <LineChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="label" />
            <YAxis domain={[0, 100]} width={40} unit="%" />
            <Tooltip />
            <Legend />
            {chartKeys.map((k, i) => (
              <Line
                key={k}
                type="monotone"
                dataKey={k}
                stroke={LINE_COLORS[i % LINE_COLORS.length]}
                name={windowLabel(k)}
                dot={false}
                connectNulls
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ChartBox>
      )}
    </>
  );
}
