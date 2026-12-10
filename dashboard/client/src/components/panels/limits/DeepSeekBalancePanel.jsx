import { useEffect, useMemo, useState } from "react";
import { AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";
import { subscribe } from "../../../lib/wsClient";
import { ChartBox } from "../../shared/ChartBox";

const DAY_MS = 24 * 60 * 60 * 1000;

function computePeakStatus(now) {
  const d = new Date(now);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  const isWeekday = day >= 1 && day <= 5;
  const isPeak = isWeekday && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return isPeak
    ? { isPeak: true, label: "Peak pricing" }
    : { isPeak: false, label: "Off-peak (50% off)" };
}

function spendOverWindow(history, windowMs, now) {
  if (!history.length) return null;
  const cutoff = now - windowMs;
  const inWindow = history.filter((h) => h.ts >= cutoff);
  if (inWindow.length < 2) return null;
  let spend = 0;
  for (let i = 1; i < inWindow.length; i++) {
    const delta = (inWindow[i - 1].totalBalance ?? 0) - (inWindow[i].totalBalance ?? 0);
    if (delta > 0) spend += delta;
  }
  return spend;
}

export function DeepSeekBalancePanel() {
  const [status, setStatus] = useState(null);
  const [history, setHistory] = useState([]);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/deepseek-balance")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setStatus(data);
        if (Array.isArray(data.history)) setHistory(data.history);
      })
      .catch(() => {});

    const unsubscribe = subscribe("deepseek-balance", (payload) => {
      if (!payload) return;
      setStatus((prev) => ({ ...(prev ?? {}), ...payload }));
      if (payload.latest) {
        setHistory((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.ts === payload.latest.ts) return prev;
          return [...prev, payload.latest].slice(-2000);
        });
      }
    });

    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => {
      cancelled = true;
      unsubscribe();
      clearInterval(timer);
    };
  }, []);

  const peakStatus = status?.peakStatus ?? computePeakStatus(now);
  const latest = status?.latest ?? history[history.length - 1] ?? null;
  const currency = latest?.currency === "USD" || !latest?.currency ? "$" : `${latest.currency} `;

  const { spend24h, spend7d, runwayDays, chartData } = useMemo(() => {
    const sorted = [...history].sort((a, b) => a.ts - b.ts);
    const s24 = spendOverWindow(sorted, DAY_MS, now);
    const s7 = spendOverWindow(sorted, 7 * DAY_MS, now);
    const dailyRate = s24 != null && s24 > 0 ? s24 : s7 != null && s7 > 0 ? s7 / 7 : null;
    const runway =
      dailyRate && latest && typeof latest.totalBalance === "number"
        ? latest.totalBalance / dailyRate
        : null;
    const recent = sorted.filter((h) => h.ts >= now - 7 * DAY_MS);
    const rows = recent.map((h) => ({
      label: new Date(h.ts).toLocaleString([], { month: "numeric", day: "numeric", hour: "numeric" }),
      balance: Number((h.totalBalance ?? 0).toFixed(4)),
    }));
    return { spend24h: s24, spend7d: s7, runwayDays: runway, chartData: rows };
  }, [history, latest, now]);

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Prepaid DeepSeek API balance polled from <code>/user/balance</code>. Pay-per-token only (no fixed quota reset).
        </p>
        <span className={`badge ${peakStatus.isPeak ? "warn" : "good"}`}>{peakStatus.label}</span>
      </div>

      {status && !status.configured && (
        <p className="muted">
          Set <code>DEEPSEEK_API_KEY</code> in <code>dashboard/server/.env</code> to track prepaid balance, daily
          spend, and runway.
        </p>
      )}

      {status?.error && <p className="bad">Balance check failed: {status.error}</p>}

      {latest && (
        <div className="stat-row">
          <div className="stat">
            <div className="stat-value">
              {currency}
              {latest.totalBalance.toFixed(2)}
            </div>
            <div className="stat-label">Balance remaining</div>
            <div className="stat-sub muted">
              {currency}
              {latest.toppedUpBalance.toFixed(2)} paid &middot; {currency}
              {latest.grantedBalance.toFixed(2)} grant
            </div>
          </div>
          <div className="stat">
            <div className="stat-value">{spend24h != null ? `${currency}${spend24h.toFixed(2)}` : "--"}</div>
            <div className="stat-label">24h spend</div>
          </div>
          <div className="stat">
            <div className="stat-value">{spend7d != null ? `${currency}${spend7d.toFixed(2)}` : "--"}</div>
            <div className="stat-label">7d spend</div>
          </div>
          <div className="stat">
            <div className="stat-value">{runwayDays != null ? `${runwayDays.toFixed(1)}d` : "--"}</div>
            <div className="stat-label">Est. runway</div>
          </div>
        </div>
      )}

      {chartData.length >= 2 && (
        <ChartBox height={200}>
          <AreaChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="label" interval="preserveStartEnd" minTickGap={40} />
            <YAxis width={56} tickFormatter={(v) => `${currency}${Number(v).toFixed(2)}`} />
            <Tooltip formatter={(value) => `${currency}${Number(value).toFixed(4)}`} />
            <Area
              type="monotone"
              dataKey="balance"
              name="Balance"
              stroke="var(--tier-deepseek)"
              fill="var(--tier-deepseek)"
              fillOpacity={0.22}
              isAnimationActive={false}
            />
          </AreaChart>
        </ChartBox>
      )}
    </>
  );
}
