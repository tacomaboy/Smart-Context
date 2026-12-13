import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import { dayKey, formatCount } from "../../../lib/format";
import { buildModelSeries, formatModelLabel } from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

const VIEWS = ["model", "tokens"];

export function CodexUsagePanel() {
  const records = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 200000);
  const [view, setView] = usePersistedState("codex-usage.view", "model", VIEWS);

  // Codex nests its token counts: cached_input is part of input, and
  // reasoning_output is part of output (verified across every record on this
  // machine -- total_tokens always equals input + output exactly). So the
  // stack splits each pair into its two disjoint halves instead of stacking
  // the totals alongside their own subsets, which would double-count.
  const { chartData, modelChartData, modelSeries, byModel, totals } = useMemo(() => {
    const byDay = new Map();
    const byDayModel = new Map();
    const modelMap = new Map();
    const seenModels = new Set();
    const totals = { input: 0, cachedInput: 0, output: 0, reasoning: 0 };

    for (const r of records) {
      const key = dayKey(r.ts);
      const day = byDay.get(key) ?? { day: key, input: 0, cachedInput: 0, output: 0, reasoning: 0 };
      const freshInput = Math.max(0, r.inputTokens - r.cachedInputTokens);
      const visibleOutput = Math.max(0, r.outputTokens - r.reasoningTokens);
      day.input += freshInput;
      day.cachedInput += r.cachedInputTokens;
      day.output += visibleOutput;
      day.reasoning += r.reasoningTokens;
      byDay.set(key, day);

      const label = formatModelLabel(r.model, "Codex");
      seenModels.add(label);
      const dayModel = byDayModel.get(key) ?? { day: key };
      dayModel[label] = (dayModel[label] ?? 0) + (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
      byDayModel.set(key, dayModel);

      const rawName = r.model || "unknown";
      const m = modelMap.get(rawName) ?? { model: rawName, label, turns: 0, input: 0, cachedInput: 0, output: 0 };
      m.turns += 1;
      m.input += freshInput;
      m.cachedInput += r.cachedInputTokens;
      m.output += r.outputTokens;
      modelMap.set(rawName, m);

      totals.input += freshInput;
      totals.cachedInput += r.cachedInputTokens;
      totals.output += visibleOutput;
      totals.reasoning += r.reasoningTokens;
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
    totals.input + totals.cachedInput > 0
      ? Math.round((totals.cachedInput / (totals.input + totals.cachedInput)) * 100)
      : 0;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Parsed from local Codex desktop transcripts in <code>~/.codex/sessions</code>. Input excludes the cached
          portion and output excludes reasoning, so the stack sums to total tokens billed.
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
          <div className="stat-label">Fresh input tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.output)}</div>
          <div className="stat-label">Output tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.reasoning)}</div>
          <div className="stat-label">Reasoning tokens</div>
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
                <Bar dataKey="cachedInput" stackId="a" fill="var(--good)" name="Cached input" isAnimationActive={false} />
                <Bar dataKey="output" stackId="a" fill="var(--accent-2)" name="Output" isAnimationActive={false} />
                <Bar dataKey="reasoning" stackId="a" fill="var(--warn)" name="Reasoning" isAnimationActive={false} />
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
              <th>Fresh input</th>
              <th>Cached input</th>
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
                <td>{formatCount(m.cachedInput)}</td>
                <td>{formatCount(m.output)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
