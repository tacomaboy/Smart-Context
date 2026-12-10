import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const POLL_MS = Number(process.env.CLAUDE_PLAN_LIMITS_POLL_INTERVAL_MS || 60000);
const BASE = process.env.SMARTCONTEXT_URL || "http://127.0.0.1:4711";

export function startClaudePlanLimitsPoller() {
  let lastTs = readLast("claude-plan-limits", 1)[0]?.ts ?? 0;
  let failing = false;

  async function tick() {
    try {
      const resp = await fetch(`${BASE}/_smartcontext/rate-limits?provider=anthropic&limit=500`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!Array.isArray(data)) throw new Error("Response is not an array");

      for (const row of data) {
        const record = {
          ts: Math.round(row.ts * 1000),
          windows: row.windows ?? {},
          status: row.headers?.["anthropic-ratelimit-unified-status"] ?? null,
        };
        if (record.ts > lastTs) {
          append("claude-plan-limits", record);
          broadcast("claude-plan-limits", record);
          lastTs = record.ts;
        }
      }

      if (failing) {
        console.log("Claude plan limits: Smart Context recovered");
        failing = false;
      }
    } catch (err) {
      if (!failing) {
        console.warn(`Claude plan limits: Smart Context unreachable (${err.message})`);
        failing = true;
      }
    }
  }

  tick();
  const timer = setInterval(tick, POLL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
