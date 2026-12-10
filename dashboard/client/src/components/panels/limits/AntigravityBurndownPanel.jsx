import { useEffect, useMemo, useState } from "react";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { DEFAULT_AG_LIMITS, useAntigravityLimits } from "../../../hooks/useAntigravityLimits";
import {
  BURNDOWN_RANGES,
  SEVEN_DAY_MS,
  antigravityLockoutStats,
  antigravityWeightedCost,
  buildGenericBurndown,
  currentWindow,
  formatCost,
  formatCountdown,
  impactSuffix,
  mergeOnX,
  paceSeries,
  pctThroughWindow,
  resolveAntigravityCeiling,
} from "../../../lib/burndown";
import { computeWithoutSmartContext } from "../../../lib/smartContext";
import { BurndownChart } from "./BurndownChart";

export function AntigravityBurndownPanel() {
  const records = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 200000);
  const lockouts = useLiveSeries("/dashboard-api/antigravity-rate-limits", "antigravity-rate-limits", 2000);
  const scRecords = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const { limits, saveLimits, markLimitHit } = useAntigravityLimits();

  const [range, setRange] = useState("5 hour");
  const [showWithoutSc, setShowWithoutSc] = useState(true);
  const [calibrating, setCalibrating] = useState(false);
  const [draftMillions, setDraftMillions] = useState("");
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { ms } = BURNDOWN_RANGES[range];
  const windowType = range === "weekly" ? "seven_day" : "five_hour";

  const ag = useMemo(() => {
    const window =
      range === "weekly"
        ? { start: now - SEVEN_DAY_MS, end: now, source: "rolling" }
        : currentWindow(
            records,
            lockouts.filter((l) => !l.windowType || l.windowType === "five_hour").map((l) => l.ts),
            ms,
            now,
          );
    if (!window) return null;

    const stats = antigravityLockoutStats(records, lockouts, ms, windowType);
    const resolved = resolveAntigravityCeiling({ rangeKey: range, limitsConfig: limits, lockoutStats: stats });
    const { points, total, turns } = buildGenericBurndown(records, window, now, antigravityWeightedCost);
    if (turns === 0) return null;

    const actualPoints = points.map((p) => ({
      ts: p.ts,
      remaining: Math.max(0, 100 - (p.cost / resolved.ceiling) * 100),
    }));
    if (actualPoints.length > 0 && actualPoints[0].ts > window.start) {
      actualPoints.unshift({ ts: window.start, remaining: 100 });
    }

    const rows = actualPoints.map((p) => ({
      x: pctThroughWindow(p.ts, window),
      remaining: p.remaining,
    }));

    const scImpact = computeWithoutSmartContext({
      provider: "antigravity",
      window,
      actualPoints,
      usageRecords: records,
      scRecords,
      ceiling: resolved.ceiling,
    });
    const withoutRows = scImpact.series.map((p) => ({
      x: pctThroughWindow(p.ts, window),
      withoutSc: p.withoutSc,
    }));

    return {
      window,
      rows: mergeOnX(rows, paceSeries(), withoutRows),
      resolved,
      stats,
      total,
      turns,
      scImpact,
    };
  }, [records, lockouts, scRecords, limits, range, ms, windowType, now]);

  function toggleCalibration() {
    setCalibrating((open) => {
      const nextOpen = !open;
      if (nextOpen) {
        const currentCeil =
          ag?.resolved?.ceiling ?? (range === "weekly" ? limits.weeklyCeiling : limits.fiveHourCeiling);
        setDraftMillions((currentCeil / 1e6).toFixed(1));
      }
      return nextOpen;
    });
  }

  async function applyCeiling(e) {
    e.preventDefault();
    const val = Number(draftMillions);
    if (!Number.isFinite(val) || val <= 0) return;
    const ceiling = Math.round(val * 1e6);
    if (range === "weekly") {
      await saveLimits({ weeklyCeiling: ceiling, customWeekly: true });
    } else {
      await saveLimits({ fiveHourCeiling: ceiling, customFiveHour: true });
    }
    setCalibrating(false);
  }

  async function handleMarkLimitHit() {
    await markLimitHit(windowType);
    if (ag && ag.total > 0) {
      const ceiling = Math.max(100_000, Math.round(ag.total));
      if (range === "weekly") {
        await saveLimits({ weeklyCeiling: ceiling, customWeekly: true });
      } else {
        await saveLimits({ fiveHourCeiling: ceiling, customFiveHour: true });
      }
    }
    setCalibrating(false);
  }

  async function handleResetDefault() {
    if (range === "weekly") {
      await saveLimits({ weeklyCeiling: DEFAULT_AG_LIMITS.weeklyCeiling, customWeekly: false });
    } else {
      await saveLimits({ fiveHourCeiling: DEFAULT_AG_LIMITS.fiveHourCeiling, customFiveHour: false });
    }
    setCalibrating(false);
  }

  const ceilingSourceNote = !ag
    ? ""
    : ag.resolved.source === "custom"
      ? `Calibrated ceiling ${formatCost(ag.resolved.ceiling)} wt`
      : ag.resolved.source === "lockouts"
        ? `Est. from ${ag.stats?.samples ?? 1} lockout${ag.stats?.samples === 1 ? "" : "s"} (median ${formatCost(ag.resolved.ceiling)} wt)`
        : `Est. ${limits.planLabel || "baseline"} ceiling ${formatCost(ag.resolved.ceiling)} wt`;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Antigravity {range} quota vs. even-pace diagonal.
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
          <button
            type="button"
            className={calibrating ? "active" : ""}
            onClick={toggleCalibration}
            title="Calibrate ceiling or record a rate-limit hit"
          >
            Calibrate
          </button>
          {Object.keys(BURNDOWN_RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
        </div>
      </div>

      {calibrating && (
        <form className="calibration-bar" onSubmit={applyCeiling}>
          <label className="muted" htmlFor="ag-burndown-ceiling">
            {range} ceiling (M wt):
          </label>
          <input
            id="ag-burndown-ceiling"
            type="number"
            step="0.5"
            min="0.1"
            className="calibration-input"
            value={draftMillions}
            onChange={(e) => setDraftMillions(e.target.value)}
          />
          <button type="submit" className="panel-action-btn">
            Apply
          </button>
          <button type="button" className="panel-action-btn" onClick={handleMarkLimitHit}>
            Mark limit hit
          </button>
          <button type="button" className="panel-action-btn" onClick={handleResetDefault}>
            Reset default
          </button>
        </form>
      )}

      {ag ? (
        <BurndownChart
          subtitle={
            `${ceilingSourceNote} (${formatCost(ag.total)} wt used across ${ag.turns} turns).` +
            (range === "5 hour" ? ` Resets in ${formatCountdown(ag.window.end - now)}.` : " Rolling 7-day window.") +
            impactSuffix(ag.scImpact, showWithoutSc, "uncached 1.0x / replay 0.1x")
          }
          rows={ag.rows}
          window={ag.window}
          dangerBand={ag.resolved.band}
          scImpact={ag.scImpact}
          showWithoutSc={showWithoutSc}
          now={now}
          lineColor="var(--tier-antigravity)"
          emptyNote="Not enough Antigravity activity in this window yet."
        />
      ) : (
        <p className="muted">No Antigravity activity in the current {range} window.</p>
      )}
    </>
  );
}
