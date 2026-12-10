import { useEffect, useMemo, useState } from "react";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import {
  BURNDOWN_RANGES,
  codexSeriesForWindow,
  formatCountdown,
  impactSuffix,
  mergeOnX,
  paceSeries,
  pctThroughWindow,
} from "../../../lib/burndown";
import { computeWithoutSmartContext } from "../../../lib/smartContext";
import { BurndownChart } from "./BurndownChart";

export function CodexBurndownPanel() {
  const codexUsage = useLiveSeries("/dashboard-api/codex-usage", "codex-usage", 100000);
  const codexLimits = useLiveSeries("/dashboard-api/codex-rate-limits", "codex-rate-limits", 5000);
  const scRecords = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const [range, setRange] = useState("5 hour");
  const [showWithoutSc, setShowWithoutSc] = useState(true);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { minutes } = BURNDOWN_RANGES[range];

  const codexLastSeen = useMemo(
    () => codexLimits.reduce((max, r) => Math.max(max, r.ts ?? 0), 0),
    [codexLimits],
  );
  const codexActive = codexLastSeen > 0 && now - codexLastSeen < 60 * 60 * 1000;

  const codex = useMemo(() => {
    const series = codexSeriesForWindow(codexLimits, minutes, now);
    if (!series) return null;
    const actualPoints = series.points.map((p) => ({
      ts: p.ts,
      remaining: Math.max(0, 100 - p.used),
    }));
    const rows = actualPoints.map((p) => ({
      x: pctThroughWindow(p.ts, series.window),
      remaining: p.remaining,
    }));
    const scImpact = series.expired
      ? null
      : computeWithoutSmartContext({
          provider: "codex",
          window: series.window,
          actualPoints,
          usageRecords: codexUsage,
          scRecords,
          ceiling: null,
        });
    const withoutRows = (scImpact?.series ?? []).map((p) => ({
      x: pctThroughWindow(p.ts, series.window),
      withoutSc: p.withoutSc,
    }));
    return { ...series, rows: mergeOnX(rows, paceSeries(), withoutRows), scImpact };
  }, [codexLimits, codexUsage, scRecords, minutes, now]);

  const codexEmptyReason = useMemo(() => {
    const lastForWindow = codex?.lastReportedAt ?? null;
    if (codexActive && (!lastForWindow || codexLastSeen - lastForWindow > 6 * 3_600_000)) {
      return lastForWindow
        ? `Codex is running and reporting its other limits, but has not published a ${range} limit since ${new Date(lastForWindow).toLocaleDateString()}. This plan currently exposes only the weekly window.`
        : `Codex is running, but has never published a ${range} limit. This plan currently exposes only the weekly window.`;
    }
    if (codex) {
      return `No data for the current ${range} window. Codex only reports while it runs, and the window it last described (${codex.limitName ?? codex.limitId}) expired ${formatCountdown(now - codex.window.end)} ago. Run something through Codex to refresh it.`;
    }
    return `Codex has not reported a ${range} window.`;
  }, [codex, codexActive, codexLastSeen, range, now]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          ChatGPT (Codex) {range} quota vs. even-pace diagonal.
        </p>
        <div className="range-toggle">
          <button
            type="button"
            className={showWithoutSc ? "active" : ""}
            onClick={() => setShowWithoutSc((v) => !v)}
            title="Toggle projected burndown without SmartContext pruning"
          >
            w/o SmartContext
          </button>
          {Object.keys(BURNDOWN_RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
        </div>
      </div>

      {codex && !codex.expired ? (
        <BurndownChart
          subtitle={
            `Exact from Codex${codex.limitId !== "codex" ? ` (${codex.limitName ?? codex.limitId})` : ""}. Resets in ${formatCountdown(codex.window.end - now)}.` +
            impactSuffix(codex.scImpact, showWithoutSc, "uncached 1.0x / replay 0.1x")
          }
          rows={codex.rows}
          window={codex.window}
          dangerBand={null}
          scImpact={codex.scImpact}
          showWithoutSc={showWithoutSc}
          now={now}
          lineColor="var(--tier-gpt)"
          emptyNote="Not enough Codex activity in this window yet."
        />
      ) : (
        <>
          <div className="burndown-summary-row">
            <span className="muted burndown-sub" style={{ margin: 0, flex: "1 1 220px" }}>
              {codexEmptyReason}
            </span>
            <span className="burndown-remaining">--</span>
          </div>
        </>
      )}
    </>
  );
}
