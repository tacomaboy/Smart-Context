import { LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid, ReferenceArea } from "recharts";
import { axisLabel, pctThroughWindow } from "../../../lib/burndown";
import { formatCount } from "../../../lib/format";
import { ChartBox } from "../../shared/ChartBox";

export function BurndownChart({
  subtitle,
  rows,
  window,
  dangerBand,
  scImpact,
  showWithoutSc,
  now,
  emptyNote,
  lineColor = "var(--accent)",
  remainingLabel,
}) {
  const remainingNow = [...rows].reverse().find((r) => r.remaining != null)?.remaining;
  const elapsedPct = Math.min(100, Math.max(0, pctThroughWindow(now, window)));
  const showImpactLine = showWithoutSc && scImpact?.series?.length > 0;
  const displayRemaining =
    remainingLabel ?? (remainingNow == null ? "--" : `${Math.max(0, Math.round(remainingNow))}% left`);

  return (
    <>
      <div className="burndown-summary-row">
        <div className="muted burndown-sub" style={{ margin: 0, flex: "1 1 220px" }}>
          {subtitle}
        </div>
        <div className="burndown-head-right">
          {showWithoutSc && scImpact && scImpact.savedPctPoints >= 0.1 && (
            <span
              className="impact-pill"
              title={`SmartContext trimmed/replayed ${formatCount(scImpact.totalSavedTokens)} tokens in this window`}
            >
              +{scImpact.savedPctPoints.toFixed(1)}% saved{scImpact.wouldHitLimit ? " · avoided limit" : ""}
            </span>
          )}
          <span className="burndown-remaining">{displayRemaining}</span>
        </div>
      </div>

      {rows.length < 2 ? (
        <p className="muted">{emptyNote}</p>
      ) : (
        <ChartBox height={220}>
          <LineChart data={rows}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            {dangerBand && (
              <ReferenceArea
                y1={dangerBand.low}
                y2={dangerBand.high}
                fill="var(--bad)"
                fillOpacity={0.14}
                stroke="none"
              />
            )}
            <ReferenceArea x1={elapsedPct} x2={100} fill="var(--border)" fillOpacity={0.25} stroke="none" />
            <XAxis
              dataKey="x"
              type="number"
              domain={[0, 100]}
              ticks={[0, 25, 50, 75, 100]}
              tickFormatter={(v) => axisLabel(v, window)}
            />
            <YAxis domain={[0, 100]} width={44} unit="%" />
            <Tooltip
              formatter={(value, name) => [`${Number(value).toFixed(1)}%`, name]}
              labelFormatter={(v) => axisLabel(v, window)}
            />
            <Legend />
            <Line
              type="linear"
              dataKey="pace"
              stroke="var(--text-muted)"
              strokeDasharray="4 4"
              name="Even pace"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            <Line
              type="stepAfter"
              dataKey="remaining"
              stroke={lineColor}
              strokeWidth={2}
              name="Remaining"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            {showImpactLine && (
              <Line
                type="stepAfter"
                dataKey="withoutSc"
                stroke="var(--warn)"
                strokeWidth={2}
                strokeDasharray="5 3"
                name="Est. w/o SmartContext"
                dot={false}
                connectNulls
                isAnimationActive={false}
              />
            )}
          </LineChart>
        </ChartBox>
      )}
    </>
  );
}
