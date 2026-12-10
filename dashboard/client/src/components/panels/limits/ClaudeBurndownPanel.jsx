import { useEffect, useMemo, useState } from "react";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import {
  BURNDOWN_RANGES,
  currentWindow,
  currentWeeklyWindow,
  buildBurndown,
  lockoutStats,
  formatCountdown,
  currentPlan,
  formatTier,
  impactSuffix,
  mergeOnX,
  paceSeries,
  pctThroughWindow,
} from "../../../lib/burndown";
import { computeWithoutSmartContext } from "../../../lib/smartContext";
import { BurndownChart } from "./BurndownChart";

export function ClaudeBurndownPanel() {
  const claudeUsage = useLiveSeries("/dashboard-api/claude-code-usage", "claude-code-usage", 200000);
  const claudeLimits = useLiveSeries("/dashboard-api/claude-rate-limits", "claude-rate-limits", 2000);
  const claudePlan = useLiveSeries("/dashboard-api/claude-plan", "claude-plan", 1000);
  const claudeReadings = useLiveSeries("/dashboard-api/claude-plan-limits", "claude-plan-limits", 5000);
  const scRecords = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const plan = useMemo(() => currentPlan(claudePlan), [claudePlan]);
  const [range, setRange] = useState("5 hour");
  const [showWithoutSc, setShowWithoutSc] = useState(true);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const { ms, claudeType } = BURNDOWN_RANGES[range];

  const claude = useMemo(() => {
    const key = claudeType === "seven_day" ? "7d" : "5h";
    const live = claudeReadings
      .map((r) => ({ ts: r.ts, w: r.windows?.[key] }))
      .filter((r) => typeof r.w?.utilization === "number" && r.w.resets_at > now);
    if (live.length) {
      const end = Math.max(...live.map((r) => r.w.resets_at));
      const inWindow = live.filter((r) => Math.abs(r.w.resets_at - end) < 120_000).sort((a, b) => a.ts - b.ts);
      const window = { start: end - ms, end, source: "reported" };
      const actualPoints = inWindow.map((r) => ({
        ts: r.ts,
        remaining: Math.max(0, 100 - r.w.utilization * 100),
      }));
      const rows = actualPoints.map((p) => ({
        x: pctThroughWindow(p.ts, window),
        remaining: p.remaining,
      }));
      const scImpact = computeWithoutSmartContext({
        provider: "claude",
        window,
        actualPoints,
        usageRecords: claudeUsage,
        scRecords,
        ceiling: null,
      });
      const withoutRows = scImpact.series.map((p) => ({
        x: pctThroughWindow(p.ts, window),
        withoutSc: p.withoutSc,
      }));
      const last = inWindow[inWindow.length - 1];
      return {
        window,
        rows: mergeOnX(rows, paceSeries(), withoutRows),
        band: null,
        stats: null,
        exact: true,
        lastReadingAt: last.ts,
        scImpact,
      };
    }

    const resets = claudeLimits.filter((l) => l.limitType === claudeType).map((l) => l.resetsAt).filter(Boolean);
    const window =
      claudeType === "seven_day" ? currentWeeklyWindow(resets, now) : currentWindow(claudeUsage, resets, ms, now);
    if (!window) return null;

    const planLockouts = claudeLimits.filter(
      (l) => l.limitType === claudeType && (!plan || l.resetsAt - ms >= plan.since),
    );
    const stats = lockoutStats(claudeUsage, planLockouts, ms);
    const { points, total, turns } = buildBurndown(claudeUsage, window, now);
    const ceiling = stats?.median ?? null;
    const actualPoints = ceiling
      ? points.map((p) => ({
          ts: p.ts,
          remaining: Math.max(0, 100 - (p.cost / ceiling) * 100),
        }))
      : [];
    const rows = actualPoints.map((p) => ({
      x: pctThroughWindow(p.ts, window),
      remaining: p.remaining,
    }));
    const scImpact = computeWithoutSmartContext({
      provider: "claude",
      window,
      actualPoints,
      usageRecords: claudeUsage,
      scRecords,
      ceiling,
    });
    const withoutRows = scImpact.series.map((p) => ({
      x: pctThroughWindow(p.ts, window),
      withoutSc: p.withoutSc,
    }));
    const band = stats
      ? {
          low: Math.max(0, 100 - (stats.max / stats.median) * 100),
          high: Math.max(0, 100 - (stats.min / stats.median) * 100),
        }
      : null;
    return {
      window,
      rows: mergeOnX(rows, paceSeries(), withoutRows),
      band,
      stats,
      total,
      turns,
      ceiling,
      scImpact,
    };
  }, [claudeUsage, claudeLimits, claudeReadings, scRecords, claudeType, ms, now, plan]);

  const planNote = plan
    ? ` on ${formatTier(plan.tier)} (since ${new Date(plan.since).toLocaleDateString()})`
    : "";

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Claude {range} quota vs. even-pace diagonal.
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

      {claude ? (
        <BurndownChart
          subtitle={
            (claude.exact
              ? `Exact from Anthropic headers via Smart Context (last ${new Date(claude.lastReadingAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}). Resets in ${formatCountdown(claude.window.end - now)}.`
              : claude.stats
                ? `Est. against ${claude.stats.samples} past lockout${claude.stats.samples === 1 ? "" : "s"}${planNote}. Resets in ${formatCountdown(claude.window.end - now)} (${claude.window.source}).`
                : `No lockouts recorded${planNote} yet. Resets in ${formatCountdown(claude.window.end - now)} (${claude.window.source}).`) +
            impactSuffix(claude.scImpact, showWithoutSc, "cache-write 1.25x / replay 0.1x")
          }
          rows={claude.rows}
          window={claude.window}
          dangerBand={claude.band}
          scImpact={claude.scImpact}
          showWithoutSc={showWithoutSc}
          now={now}
          lineColor="var(--tier-sonnet)"
          emptyNote="Not enough Claude activity in this window yet."
        />
      ) : (
        <p className="muted">No Claude activity in the current {range} window.</p>
      )}
    </>
  );
}
