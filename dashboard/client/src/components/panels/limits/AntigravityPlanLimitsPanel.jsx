import { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { DEFAULT_AG_LIMITS, useAntigravityLimits } from "../../../hooks/useAntigravityLimits";
import {
  FIVE_HOUR_MS,
  SEVEN_DAY_MS,
  antigravityLockoutStats,
  antigravityWeightedCost,
  buildAntigravityUtilizationHistory,
  buildGenericBurndown,
  currentWindow,
  formatCost,
  formatCountdown,
  resolveAntigravityCeiling,
} from "../../../lib/burndown";
import { ChartBox } from "../../shared/ChartBox";
import { Meter } from "../../shared/Meter";

export function AntigravityPlanLimitsPanel() {
  const records = useLiveSeries("/dashboard-api/antigravity-usage", "antigravity-usage", 200000);
  const lockouts = useLiveSeries("/dashboard-api/antigravity-rate-limits", "antigravity-rate-limits", 2000);
  const { limits, saveLimits, markLimitHit } = useAntigravityLimits();

  const [calibrating, setCalibrating] = useState(false);
  const [draftLabel, setDraftLabel] = useState("");
  const [draft5h, setDraft5h] = useState("");
  const [draft7d, setDraft7d] = useState("");
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const summary = useMemo(() => {
    const fiveHourResets = lockouts.filter((l) => !l.windowType || l.windowType === "five_hour").map((l) => l.ts);
    const window5h = currentWindow(records, fiveHourResets, FIVE_HOUR_MS, now);
    const window7d = { start: now - SEVEN_DAY_MS, end: now, source: "rolling" };

    const stats5h = antigravityLockoutStats(records, lockouts, FIVE_HOUR_MS, "five_hour");
    const stats7d = antigravityLockoutStats(records, lockouts, SEVEN_DAY_MS, "seven_day");

    const resolved5h = resolveAntigravityCeiling({ rangeKey: "5 hour", limitsConfig: limits, lockoutStats: stats5h });
    const resolved7d = resolveAntigravityCeiling({ rangeKey: "weekly", limitsConfig: limits, lockoutStats: stats7d });

    const burn5h = window5h
      ? buildGenericBurndown(records, window5h, now, antigravityWeightedCost)
      : { total: 0, turns: 0 };
    const burn7d = buildGenericBurndown(records, window7d, now, antigravityWeightedCost);

    const pct5h = resolved5h.ceiling > 0 ? Math.min(100, (burn5h.total / resolved5h.ceiling) * 100) : 0;
    const pct7d = resolved7d.ceiling > 0 ? Math.min(100, (burn7d.total / resolved7d.ceiling) * 100) : 0;

    const history = buildAntigravityUtilizationHistory(records, resolved5h.ceiling, resolved7d.ceiling, now);
    const latestTurnTs = records.reduce((max, r) => Math.max(max, r.ts ?? 0), 0);

    return {
      window5h,
      resolved5h,
      resolved7d,
      burn5h,
      burn7d,
      pct5h,
      pct7d,
      history,
      latestTurnTs,
    };
  }, [records, lockouts, limits, now]);

  function toggleCalibrate() {
    setCalibrating((open) => {
      const next = !open;
      if (next) {
        setDraftLabel(limits.planLabel || "Estimated");
        setDraft5h((summary.resolved5h.ceiling / 1e6).toFixed(1));
        setDraft7d((summary.resolved7d.ceiling / 1e6).toFixed(1));
      }
      return next;
    });
  }

  async function handleSave(e) {
    e.preventDefault();
    const val5h = Number(draft5h);
    const val7d = Number(draft7d);
    await saveLimits({
      planLabel: draftLabel.trim() || "Estimated",
      ...(Number.isFinite(val5h) && val5h > 0
        ? { fiveHourCeiling: Math.round(val5h * 1e6), customFiveHour: true }
        : {}),
      ...(Number.isFinite(val7d) && val7d > 0
        ? { weeklyCeiling: Math.round(val7d * 1e6), customWeekly: true }
        : {}),
    });
    setCalibrating(false);
  }

  async function handleMark5hHit() {
    await markLimitHit("five_hour");
    if (summary.burn5h.total > 0) {
      await saveLimits({
        fiveHourCeiling: Math.max(100_000, Math.round(summary.burn5h.total)),
        customFiveHour: true,
      });
    }
    setCalibrating(false);
  }

  async function handleReset() {
    await saveLimits(DEFAULT_AG_LIMITS);
    setCalibrating(false);
  }

  const fiveHourFoot = summary.window5h
    ? `resets in ${formatCountdown(summary.window5h.end - now)} · ${formatCost(summary.burn5h.total)} / ${formatCost(summary.resolved5h.ceiling)} wt (${summary.resolved5h.source})`
    : `idle · 0 / ${formatCost(summary.resolved5h.ceiling)} wt (${summary.resolved5h.source})`;

  const weeklyFoot = `rolling 7d · ${formatCost(summary.burn7d.total)} / ${formatCost(summary.resolved7d.ceiling)} wt (${summary.resolved7d.source})`;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Estimated plan utilization from local Antigravity transcript burn (Antigravity does not publish live quota
          headers locally).
        </p>
        <div className="panel-toolbar-badges">
          <span className="badge">{limits.planLabel || "Estimated"}</span>
          <button
            type="button"
            className={`panel-action-btn${calibrating ? " active" : ""}`}
            onClick={toggleCalibrate}
          >
            Calibrate
          </button>
        </div>
      </div>

      {calibrating && (
        <form className="calibration-bar" onSubmit={handleSave}>
          <label className="muted" htmlFor="ag-plan-label">
            Plan:
          </label>
          <input
            id="ag-plan-label"
            type="text"
            maxLength={32}
            className="calibration-input"
            style={{ width: 96 }}
            value={draftLabel}
            onChange={(e) => setDraftLabel(e.target.value)}
          />
          <label className="muted" htmlFor="ag-plan-5h">
            5h (M wt):
          </label>
          <input
            id="ag-plan-5h"
            type="number"
            step="0.5"
            min="0.1"
            className="calibration-input"
            value={draft5h}
            onChange={(e) => setDraft5h(e.target.value)}
          />
          <label className="muted" htmlFor="ag-plan-7d">
            7d (M wt):
          </label>
          <input
            id="ag-plan-7d"
            type="number"
            step="1"
            min="0.5"
            className="calibration-input"
            value={draft7d}
            onChange={(e) => setDraft7d(e.target.value)}
          />
          <button type="submit" className="panel-action-btn">
            Save
          </button>
          <button type="button" className="panel-action-btn" onClick={handleMark5hHit}>
            Mark 5h limit hit
          </button>
          <button type="button" className="panel-action-btn" onClick={handleReset}>
            Reset defaults
          </button>
        </form>
      )}

      {records.length === 0 ? (
        <p className="muted">No Antigravity turns recorded yet.</p>
      ) : (
        <div className="limit-block">
          <div className="meter-row">
            <Meter label="5-hour window" percent={summary.pct5h} now={now} footnote={fiveHourFoot} />
            <Meter label="Weekly window" percent={summary.pct7d} now={now} footnote={weeklyFoot} />
          </div>
          {summary.latestTurnTs > 0 && (
            <p className="muted">Last turn {new Date(summary.latestTurnTs).toLocaleString()}</p>
          )}
        </div>
      )}

      {summary.history.length > 1 && (
        <ChartBox height={200}>
          <LineChart data={summary.history}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="label" minTickGap={32} />
            <YAxis domain={[0, 100]} width={40} unit="%" />
            <Tooltip formatter={(v) => `${Number(v).toFixed(1)}%`} />
            <Legend />
            <Line
              type="monotone"
              dataKey="pct5h"
              stroke="var(--tier-antigravity)"
              name="5-hour window"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="pct7d"
              stroke="var(--accent)"
              name="Weekly window"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
          </LineChart>
        </ChartBox>
      )}
    </>
  );
}
