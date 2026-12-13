import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import { dayKey, formatCount } from "../../../lib/format";
import { buildModelSeries, formatModelLabel } from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

const VIEWS = ["model", "tokens"];

function rateForModel(model) {
  const m = (model || "").toLowerCase();
  if (m.includes("pro") || m.includes("v4-pro")) {
    return { input: 0.66 / 1e6, cacheRead: 0.066 / 1e6, output: 1.98 / 1e6 };
  }
  if (m.includes("reasoner")) {
    return { input: 0.55 / 1e6, cacheRead: 0.055 / 1e6, output: 2.19 / 1e6 };
  }
  return { input: 0.15 / 1e6, cacheRead: 0.003 / 1e6, output: 0.6 / 1e6 };
}

export function DeepSeekUsagePanel() {
  const records = useLiveSeries("/dashboard-api/deepseek-usage", "deepseek-usage", 200000);
  const [view, setView] = usePersistedState("deepseek-usage.view", "model", VIEWS);

  const { chartData, modelChartData, modelSeries, totals, byModel, estUsd } = useMemo(() => {
    const byDay = new Map();
    const byDayModel = new Map();
    const modelMap = new Map();
    const seenModels = new Set();
    const totals = { input: 0, cacheRead: 0, output: 0, turns: 0 };
    let estUsd = 0;

    for (const r of records) {
      const input = r.inputTokens ?? 0;
      const cacheRead = r.cacheReadTokens ?? 0;
      const output = r.outputTokens ?? 0;
      const rates = rateForModel(r.model);
      estUsd += input * rates.input + cacheRead * rates.cacheRead + output * rates.output;

      const key = dayKey(r.ts);
      const day = byDay.get(key) ?? { day: key, input: 0, cacheRead: 0, output: 0 };
      day.input += input;
      day.cacheRead += cacheRead;
      day.output += output;
      byDay.set(key, day);

      const label = formatModelLabel(r.model, "deepseek-flash");
      seenModels.add(label);
      const dayModel = byDayModel.get(key) ?? { day: key };
      dayModel[label] = (dayModel[label] ?? 0) + input + cacheRead + output;
      byDayModel.set(key, dayModel);

      const modelName = r.model || "deepseek";
      const m = modelMap.get(modelName) ?? { model: modelName, label, turns: 0, input: 0, cacheRead: 0, output: 0 };
      m.turns += 1;
      m.input += input;
      m.cacheRead += cacheRead;
      m.output += output;
      modelMap.set(modelName, m);

      totals.input += input;
      totals.cacheRead += cacheRead;
      totals.output += output;
      totals.turns += 1;
    }

    return {
      chartData: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelChartData: [...byDayModel.values()].sort((a, b) => a.day.localeCompare(b.day)),
      modelSeries: buildModelSeries(seenModels),
      totals,
      byModel: [...modelMap.values()].sort((a, b) => b.turns - a.turns),
      estUsd,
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
          Captured from Smart Context (<code>/deepseek/v1/messages</code> &amp; <code>/deepseek/v1/chat/completions</code>),
          Claude Code transcripts, and Ensemble MCP (<code>~/.ensemble/calls.jsonl</code>).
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
          <div className="stat-label">Uncached input</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.cacheRead)}</div>
          <div className="stat-label">Cache hits</div>
        </div>
        <div className="stat">
          <div className="stat-value">{formatCount(totals.output)}</div>
          <div className="stat-label">Output tokens</div>
        </div>
        <div className="stat">
          <div className="stat-value">{cacheHitRatio}%</div>
          <div className="stat-label">Cache hit ratio</div>
        </div>
        <div className="stat">
          <div className="stat-value">${estUsd.toFixed(2)}</div>
          <div className="stat-label">Est. token cost</div>
          <div className="stat-sub muted">{totals.turns.toLocaleString()} turns</div>
        </div>
      </div>

      {records.length === 0 && (
        <p className="muted">
          No DeepSeek turns recorded yet. Point Claude Code at{" "}
          <code>ANTHROPIC_BASE_URL=http://127.0.0.1:4711/deepseek</code> or OpenAI clients at{" "}
          <code>http://127.0.0.1:4711/deepseek/v1</code>.
        </p>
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
                <Bar dataKey="input" stackId="a" fill="var(--tier-deepseek)" name="Uncached input" isAnimationActive={false} />
                <Bar dataKey="cacheRead" stackId="a" fill="var(--good)" name="Cache hit" isAnimationActive={false} />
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
              <th>Uncached input</th>
              <th>Cache hit</th>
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
