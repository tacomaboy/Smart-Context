import { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { ChartBox } from "../../shared/ChartBox";
import { Meter } from "../../shared/Meter";

const MAIN_LIMIT_ID = "codex";
const LINE_COLORS = ["var(--accent)", "var(--tier-gpt)", "var(--tier-fable)", "var(--tier-opus)"];

function limitLabel(record) {
  if (record.limitId === MAIN_LIMIT_ID) return "Plan allowance";
  return record.limitName ?? record.limitId;
}

function windowLabel(minutes) {
  if (!minutes) return "Limit";
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 7 ? "Weekly" : `${days}-day`;
  }
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

export function CodexRateLimitPanel() {
  const records = useLiveSeries("/dashboard-api/codex-rate-limits", "codex-rate-limits", 5000);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { limits, chartData, planType } = useMemo(() => {
    const sorted = [...records].sort((a, b) => a.ts - b.ts);

    const latestById = new Map();
    for (const r of sorted) latestById.set(r.limitId ?? MAIN_LIMIT_ID, r);
    const limits = [...latestById.values()].sort((a, b) => {
      if (a.limitId === MAIN_LIMIT_ID) return -1;
      if (b.limitId === MAIN_LIMIT_ID) return 1;
      return limitLabel(a).localeCompare(limitLabel(b));
    });

    const rows = sorted.map((r) => ({
      label: new Date(r.ts).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric" }),
      [r.limitId ?? MAIN_LIMIT_ID]: r.primaryUsedPercent,
    }));

    let planType = null;
    for (const r of sorted) if (r.planType) planType = r.planType;

    return { limits, chartData: rows, planType };
  }, [records]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Percentage of the ChatGPT plan allowance used, as reported by Codex. Updates when Codex takes a turn.
        </p>
        {planType && <span className="badge">{planType}</span>}
      </div>

      {limits.length === 0 && <p className="muted">No Codex rate-limit data captured yet.</p>}

      {limits.map((limit) => (
        <div key={limit.limitId ?? MAIN_LIMIT_ID} className="limit-block">
          <div className="limit-title">{limitLabel(limit)}</div>
          <div className="meter-row">
            <Meter
              label={`${windowLabel(limit.primaryWindowMinutes)} window`}
              percent={limit.primaryUsedPercent}
              resetsAt={limit.primaryResetsAt}
              now={now}
            />
            <Meter
              label={`${windowLabel(limit.secondaryWindowMinutes)} window`}
              percent={limit.secondaryUsedPercent}
              resetsAt={limit.secondaryResetsAt}
              now={now}
            />
          </div>
          <p className="muted">
            Last seen {new Date(limit.ts).toLocaleString()}
            {limit.rateLimitReached ? ` -- limit hit (${limit.rateLimitReached})` : ""}
          </p>
        </div>
      ))}

      {chartData.length > 1 && (
        <ChartBox height={200}>
          <LineChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="label" />
            <YAxis domain={[0, 100]} width={40} unit="%" />
            <Tooltip />
            <Legend />
            {limits.map((limit, i) => (
              <Line
                key={limit.limitId ?? MAIN_LIMIT_ID}
                type="monotone"
                dataKey={limit.limitId ?? MAIN_LIMIT_ID}
                stroke={LINE_COLORS[i % LINE_COLORS.length]}
                name={`${limitLabel(limit)} (${windowLabel(limit.primaryWindowMinutes).toLowerCase()})`}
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
