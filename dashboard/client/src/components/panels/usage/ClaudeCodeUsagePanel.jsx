import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import { dayKey, formatCount } from "../../../lib/format";
import { buildModelSeries, formatModelLabel } from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

const VIEWS = ["model", "tokens"];

export function ClaudeCodeUsagePanel() {
  const records = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 200000);
  const [view, setView] = usePersistedState("claude-code-usage.view", "model", VIEWS);

  const { chartData, modelChartData, modelSeries, byModel, totals } = useMemo(() => {
    const byDay = new Map();
    const byDayModel = new Map();
    const modelMap = new Map();
    const seenModels = new Set();
    const totals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };

    for (const r of records) {
      const key = dayKey(r.ts);
      const day = byDay.get(key) ?? { day: key, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
      day.input += r.inputTokens;
      day.output += r.outputTokens;
      day.cacheCreate += r.cacheCreationTokens;
      day.cacheRead += r.cacheReadTokens;
      byDay.set(key, day);

      const label = formatModelLabel(r.model, "Claude");
      seenModels.add(label);
      const dayModel = byDayModel.get(key) ?? { day: key };
      const totalTok = (r.inputTokens ?? 0) + (r.outputTokens ?? 0) + (r.cacheCreationTokens ?? 0) + (r.cacheReadTokens ?? 0);
      dayModel[label] = (dayModel[label] ?? 0) + totalTok;
      byDayModel.set(key, dayModel);

      const rawName = r.model || "unknown";
      const m = modelMap.get(rawName) ?? { model: rawName, label, turns: 0, input: 0, cacheCreate: 0, cacheRead: 0, output: 0 };
      m.turns += 1;
      m.input += r.inputTokens;
      m.cacheCreate += r.cacheCreationTokens;
      m.cacheRead += r.cacheReadTokens;
      m.output += r.outputTokens;
      modelMap.set(rawName, m);

      totals.input += r.inputTokens;
      totals.output += r.outputTokens;
      totals.cacheCreate += r.cacheCreationTokens;
      totals.cacheRead += r.cacheReadTokens;
    }

    return {
      chartData: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelChartData: [...byDayModel.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelSeries: buildModelSeries(seenModels),
      byModel: [...modelMap.values()].sort((a, b) => b.turns - a.turns),
      totals,
    };
  }, [records]);

  const cacheHitRatio =
    totals.cacheRead + totals.input > 0
      ? Math.round((totals.cacheRead / (totals.cacheRead + totals.input + totals.cacheCreate)) * 100)
      : 0;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Parsed from local transcripts across all projects in <code>~/.claude/projects</code>.
        </p>
        <div className="range-toggle">
          <button className={view === "model" ? "active" : ""} onClick={() => setView("model")}>
            by model
          </button>
          <button className={view === "tokens" ? "active" : ""} onClick={() => setView("tokens")}>
            by token
          </button>
        </div>
      </div>
      <div className="stat-row">
        <div className="stat">
          <div className="stat-value">{formatCount(totals.input)}</div>
          <div className="stat-label">Input tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.output)}</div>
          <div className="stat-label">Output tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.cacheRead)}</div>
          <div className="stat-label">Cache read tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{cacheHitRatio}%</div>
          <div className="stat-label">Cache hit ratio</div>
        </div>
      </div>
      {chartData.length > 0 && (
        <ChartBox height={220}>
          <BarChart data={view === "model" ? modelChartData : chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="day" />
            <YAxis tickFormatter={formatCount} width={52} />
            <Tooltip formatter={(value) => Number(value).toLocaleString()} />
            <Legend />
            {view === "model" ? (
              modelSeries.map((s) => (
                <Bar key={s.key} dataKey={s.key} stackId="a" fill={s.color} name={s.key} isAnimationActive={false} />
              ))
            ) : (
              <>
                <Bar dataKey="input" stackId="a" fill="var(--accent)" name="Input" isAnimationActive={false} />
                <Bar dataKey="output" stackId="a" fill="var(--accent-2)" name="Output" isAnimationActive={false} />
                <Bar dataKey="cacheCreate" stackId="a" fill="var(--warn)" name="Cache create" isAnimationActive={false} />
                <Bar dataKey="cacheRead" stackId="a" fill="var(--good)" name="Cache read" isAnimationActive={false} />
              </>
            )}
          </BarChart>
        </ChartBox>
      )}
      {byModel.length > 0 && (
        <table className="data-table">
          <thead>
            <tr>
              <th>Model</th>
              <th>Turns</th>
              <th>Input</th>
              <th>Cache read</th>
              <th>Output</th>
            </tr>
          </thead>
          <tbody>
            {byModel.map((m) => (
              <tr key={m.model}>
                <td>
                  <code title={m.model}>{m.label}</code>
                </td>
                <td>{m.turns.toLocaleString()}</td>
                <td>{formatCount(m.input)}</td>
                <td>{formatCount(m.cacheRead)}</td>
                <td>{formatCount(m.output)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
