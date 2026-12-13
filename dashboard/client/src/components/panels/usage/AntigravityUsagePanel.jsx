import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import { dayKey, formatCount } from "../../../lib/format";
import { buildModelSeries, formatModelLabel } from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

const VIEWS = ["model", "tokens"];

export function AntigravityUsagePanel() {
  const records = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 200000);
  const [view, setView] = usePersistedState("antigravity-usage.view", "model", VIEWS);

  const { chartData, modelChartData, modelSeries, totals, byModel, conversationCount } = useMemo(() => {
    const byDay = new Map();
    const byDayModel = new Map();
    const modelMap = new Map();
    const seenModels = new Set();
    const conversations = new Set();
    const totals = { input: 0, cacheRead: 0, output: 0, turns: 0, toolCalls: 0 };

    for (const r of records) {
      if (r.conversationId) conversations.add(r.conversationId);
      const input = r.inputTokens ?? 0;
      const cacheRead = r.cacheReadTokens ?? 0;
      const output = r.outputTokens ?? 0;
      const tools = r.toolCallCount ?? 0;

      const key = dayKey(r.ts);
      const day = byDay.get(key) ?? { day: key, input: 0, cacheRead: 0, output: 0 };
      day.input += input;
      day.cacheRead += cacheRead;
      day.output += output;
      byDay.set(key, day);

      const label = formatModelLabel(r.model, "Antigravity");
      seenModels.add(label);
      const dayModel = byDayModel.get(key) ?? { day: key };
      dayModel[label] = (dayModel[label] ?? 0) + input + cacheRead + output;
      byDayModel.set(key, dayModel);

      const modelName = r.model || "unknown";
      const m = modelMap.get(modelName) ?? {
        model: modelName,
        label,
        turns: 0,
        input: 0,
        cacheRead: 0,
        output: 0,
      };
      m.turns += 1;
      m.input += input;
      m.cacheRead += cacheRead;
      m.output += output;
      modelMap.set(modelName, m);

      totals.input += input;
      totals.cacheRead += cacheRead;
      totals.output += output;
      totals.turns += 1;
      totals.toolCalls += tools;
    }

    return {
      chartData: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelChartData: [...byDayModel.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelSeries: buildModelSeries(seenModels),
      totals,
      byModel: [...modelMap.values()].sort((a, b) => b.turns - a.turns),
      conversationCount: conversations.size,
    };
  }, [records]);

  const cacheHitRatio =
    totals.cacheRead + totals.input > 0
      ? Math.round((totals.cacheRead / (totals.cacheRead + totals.input)) * 100)
      : 0;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Parsed from local Antigravity conversation transcripts in <code>~/.gemini/antigravity/brain</code>.
          Input and cache-read counts are disjoint, so the stack sums to total tokens processed.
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
          <div className="stat-value">{formatCount(totals.cacheRead)}</div>
          <div className="stat-label">Cache read tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{cacheHitRatio}%</div>
          <div className="stat-label">Cache hit ratio</div>
        </div>
        <div className="stat">
          <div className="stat-value">{totals.turns.toLocaleString()}</div>
          <div className="stat-label">
            Turns ({conversationCount} {conversationCount === 1 ? "session" : "sessions"})
          </div>
        </div>
      </div>

      {records.length === 0 && (
        <p className="muted">No Antigravity turns recorded yet. Run a conversation in Antigravity to see it here.</p>
      )}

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
                <Bar dataKey="input" stackId="a" fill="var(--tier-antigravity)" name="Input" isAnimationActive={false} />
                <Bar dataKey="cacheRead" stackId="a" fill="var(--good)" name="Cache read" isAnimationActive={false} />
                <Bar dataKey="output" stackId="a" fill="var(--accent-2)" name="Output" isAnimationActive={false} />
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
