import { useMemo } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { dayKey, formatCount } from "../../../lib/format";
import { ChartBox } from "../../shared/ChartBox";

export function ClaudeCodeUsagePanel() {
  const records = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 200000);

  const { chartData, totals } = useMemo(() => {
    const byDay = new Map();
    const totals = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
    for (const r of records) {
      const key = dayKey(r.ts);
      const day = byDay.get(key) ?? { day: key, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
      day.input += r.inputTokens;
      day.output += r.outputTokens;
      day.cacheCreate += r.cacheCreationTokens;
      day.cacheRead += r.cacheReadTokens;
      byDay.set(key, day);
      totals.input += r.inputTokens;
      totals.output += r.outputTokens;
      totals.cacheCreate += r.cacheCreationTokens;
      totals.cacheRead += r.cacheReadTokens;
    }
    return { chartData: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)), totals };
  }, [records]);

  const cacheHitRatio =
    totals.cacheRead + totals.input > 0
      ? Math.round((totals.cacheRead / (totals.cacheRead + totals.input + totals.cacheCreate)) * 100)
      : 0;

  return (
    <>
      <p className="muted">
        Parsed from local transcripts across all projects in <code>~/.claude/projects</code>.
      </p>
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
          <BarChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="day" />
            <YAxis tickFormatter={formatCount} width={52} />
            <Tooltip formatter={(value) => Number(value).toLocaleString()} />
            <Legend />
            <Bar dataKey="input" stackId="a" fill="var(--accent)" name="Input" isAnimationActive={false} />
            <Bar dataKey="output" stackId="a" fill="var(--accent-2)" name="Output" isAnimationActive={false} />
            <Bar dataKey="cacheCreate" stackId="a" fill="var(--warn)" name="Cache create" isAnimationActive={false} />
            <Bar dataKey="cacheRead" stackId="a" fill="var(--good)" name="Cache read" isAnimationActive={false} />
          </BarChart>
        </ChartBox>
      )}
    </>
  );
}
