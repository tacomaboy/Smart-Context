import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { dayKey, formatCount } from "../../../lib/format";
import { ChartBox } from "../../shared/ChartBox";

export function CodexUsagePanel() {
  const records = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 200000);

  // Codex nests its token counts: cached_input is part of input, and
  // reasoning_output is part of output (verified across every record on this
  // machine -- total_tokens always equals input + output exactly). So the
  // stack splits each pair into its two disjoint halves instead of stacking
  // the totals alongside their own subsets, which would double-count.
  const { chartData, totals } = useMemo(() => {
    const byDay = new Map();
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
      totals.input += freshInput;
      totals.cachedInput += r.cachedInputTokens;
      totals.output += visibleOutput;
      totals.reasoning += r.reasoningTokens;
    }
    return { chartData: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)), totals };
  }, [records]);

  const cacheHitRatio =
    totals.input + totals.cachedInput > 0
      ? Math.round((totals.cachedInput / (totals.input + totals.cachedInput)) * 100)
      : 0;

  return (
    <>
      <p className="muted">
        Parsed from local Codex desktop transcripts in <code>~/.codex/sessions</code>. Input excludes the cached
        portion and output excludes reasoning, so the stack sums to total tokens billed.
      </p>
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
          <BarChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="day" />
            <YAxis tickFormatter={formatCount} width={52} />
            <Tooltip formatter={(value) => Number(value).toLocaleString()} />
            <Legend />
            <Bar dataKey="input" stackId="a" fill="var(--accent)" name="Input" isAnimationActive={false} />
            <Bar dataKey="cachedInput" stackId="a" fill="var(--good)" name="Cached input" isAnimationActive={false} />
            <Bar dataKey="output" stackId="a" fill="var(--accent-2)" name="Output" isAnimationActive={false} />
            <Bar dataKey="reasoning" stackId="a" fill="var(--warn)" name="Reasoning" isAnimationActive={false} />
          </BarChart>
        </ChartBox>
      )}
    </>
  );
}
