import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";
import { registerRefresher } from "./refreshRegistry.js";

const API_KEY = (process.env.DEEPSEEK_API_KEY || "").trim();
const API_BASE = (process.env.DEEPSEEK_API_BASE || "https://api.deepseek.com").replace(/\/+$/, "");
const POLL_MS = Number(process.env.DEEPSEEK_BALANCE_POLL_INTERVAL_MS || 300_000);
const HEARTBEAT_MS = 30 * 60 * 1000;

export function getPeakWindowStatus(now = Date.now()) {
  const d = new Date(now);
  const day = d.getUTCDay(); // 0 = Sun, 1 = Mon .. 5 = Fri, 6 = Sat
  const hour = d.getUTCHours();
  const isWeekday = day >= 1 && day <= 5;
  const isPeak = isWeekday && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return isPeak
    ? { isPeak: true, label: "Peak pricing", discountPct: 0 }
    : { isPeak: false, label: "Off-peak (50% off)", discountPct: 50 };
}

let latestSnapshot = readLast("deepseek-balance", 1)[0] ?? null;
let lastError = null;
let failing = false;

export function getDeepSeekBalanceStatus() {
  return {
    configured: Boolean(API_KEY),
    latest: latestSnapshot,
    peakStatus: getPeakWindowStatus(),
    error: lastError,
  };
}

export function parseBalancePayload(json) {
  const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : [];
  const picked = infos.find((b) => String(b?.currency || "").toUpperCase() === "USD") ?? infos[0] ?? null;
  if (!picked) return null;
  const toNum = (v) => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    ts: Date.now(),
    isAvailable: json?.is_available !== false,
    currency: String(picked.currency || "USD").toUpperCase(),
    totalBalance: toNum(picked.total_balance),
    toppedUpBalance: toNum(picked.topped_up_balance),
    grantedBalance: toNum(picked.granted_balance),
  };
}

export function startDeepSeekBalancePoller() {
  if (!API_KEY) {
    return () => {};
  }

  async function pollOnce() {
    try {
      const resp = await fetch(`${API_BASE}/user/balance`, {
        headers: { Authorization: `Bearer ${API_KEY}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const snapshot = parseBalancePayload(json);
      if (!snapshot) throw new Error("Response contained no balance_infos");

      const changed =
        !latestSnapshot ||
        latestSnapshot.totalBalance !== snapshot.totalBalance ||
        latestSnapshot.toppedUpBalance !== snapshot.toppedUpBalance ||
        latestSnapshot.grantedBalance !== snapshot.grantedBalance ||
        latestSnapshot.isAvailable !== snapshot.isAvailable ||
        snapshot.ts - (latestSnapshot.ts ?? 0) >= HEARTBEAT_MS;

      latestSnapshot = snapshot;
      lastError = null;
      if (changed) {
        append("deepseek-balance", snapshot);
      }
      broadcast("deepseek-balance", getDeepSeekBalanceStatus());

      if (failing) {
        console.log("DeepSeek balance: recovered");
        failing = false;
      }
    } catch (err) {
      lastError = String(err.message || err);
      broadcast("deepseek-balance", getDeepSeekBalanceStatus());
      if (!failing) {
        console.warn(`DeepSeek balance: unreachable (${lastError})`);
        failing = true;
      }
    }
  }

  registerRefresher("deepseek-balance", pollOnce);
  pollOnce();
  const timer = setInterval(pollOnce, POLL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
