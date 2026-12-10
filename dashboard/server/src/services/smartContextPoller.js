import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";
import { detectProvider } from "../providers/registry.js";
import { recordDeepSeekUsage } from "./deepseekUsageStore.js";

const POLL_MS = Number(process.env.SMARTCONTEXT_POLL_INTERVAL_MS || 30000);
const BASE = process.env.SMARTCONTEXT_URL || "http://127.0.0.1:4711";
const SAVINGS_POLL_MS = Number(process.env.SMARTCONTEXT_SAVINGS_POLL_INTERVAL_MS || 600000);

let latestHealth = { ok: false };
let latestSavings = null;
let triggerHealthPoll = null;

export function getSmartContextHealth() {
  return latestHealth;
}

export function getSmartContextSavings() {
  return latestSavings;
}

export async function pollSmartContextHealthNow() {
  if (triggerHealthPoll) await triggerHealthPoll();
}

// Derived from the free-text `note`, which is then discarded: only the
// category is ever stored, never the text itself.
function deriveOutcome(status, note) {
  const n = String(note || "").toLowerCase();
  if (status >= 400) return "upstream-error";
  if (n.includes("prune error")) return "error";
  if (n.includes("filtered")) return "trimmed";
  if (n.includes("replayed")) return "replayed";
  if (n.includes("local model unavailable") || n.includes("kept everything")) return "passed-through";
  if (n.includes("shadow")) return "measured";
  return "nothing-to-trim";
}

// Explicit allowlist of fields. latest_user_turn, note and every other
// free-text field on the source row must never be copied across.
function toRecord(row) {
  const model = row.model;
  return {
    id: row.id,
    ts: Math.round(row.ts * 1000),
    provider: detectProvider({ model, note: row.note }),
    model,
    mode: row.mode,
    status: row.status,
    estBefore: row.est_tokens_before,
    estAfter: row.est_tokens_after,
    blocksFiltered: row.blocks_filtered,
    localModelUsed: !!row.local_model_used,
    latencyMs: row.latency_local_ms,
    inputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    outputTokens: row.output_tokens,
    outcome: deriveOutcome(row.status, row.note),
  };
}

async function pollSavings() {
  try {
    const resp = await fetch(`${BASE}/_smartcontext/savings-estimate`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return;
    latestSavings = await resp.json();
  } catch {
    // silent failures
  }
}

export function startSmartContextPoller() {
  let lastId = readLast("smartcontext-requests", 1)[0]?.id ?? 0;
  let failing = false;

  async function pollRequests() {
    const resp = await fetch(`${BASE}/_smartcontext/requests?limit=1000`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (!Array.isArray(data?.requests)) throw new Error("Response has no requests array");

    const fresh = data.requests.filter((r) => r.id > lastId).sort((a, b) => a.id - b.id);
    for (const row of fresh) {
      const record = toRecord(row);
      append("smartcontext-requests", record);
      broadcast("smartcontext-requests", record);
      if (
        record.provider === "deepseek" &&
        (record.inputTokens || record.cacheReadTokens || record.outputTokens || record.status === 200)
      ) {
        recordDeepSeekUsage({
          sourceId: `sc-${record.id}`,
          source: "smartcontext",
          ts: record.ts,
          model: record.model || "deepseek",
          inputTokens: record.inputTokens ?? 0,
          cacheReadTokens: record.cacheReadTokens ?? 0,
          outputTokens: record.outputTokens ?? 0,
        });
      }
      lastId = row.id;
    }
  }

  async function pollHealth() {
    let next;
    try {
      // Longer than the requests call: health also asks Ollama for its model
      // list, which stalls for seconds while Ollama is loading a large model.
      const resp = await fetch(`${BASE}/_smartcontext/health`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const h = await resp.json();
      next = {
        ts: Date.now(),
        ok: !!h.ok,
        mode: h.mode,
        localModel: h.local_model,
        localModelAvailable: h.local_model_available,
      };
    } catch (err) {
      next = { ts: Date.now(), ok: false };
      latestHealth = settle(latestHealth, next);
      throw err;
    }
    latestHealth = settle(latestHealth, next);
  }

  function settle(prev, next) {
    const changed =
      prev.ok !== next.ok ||
      prev.mode !== next.mode ||
      prev.localModel !== next.localModel ||
      prev.localModelAvailable !== next.localModelAvailable;
    if (changed) broadcast("smartcontext-health", next);
    return next;
  }

  async function tick() {
    // Independent: a slow health check (Ollama busy) must not stop the
    // request log from being collected.
    const results = await Promise.allSettled([pollHealth(), pollRequests()]);
    const failure = results.find((r) => r.status === "rejected");
    try {
      if (failure) throw failure.reason;

      if (failing) {
        console.log("Smart Context: recovered");
        failing = false;
      }
    } catch (err) {
      if (!failing) {
        console.warn(`Smart Context: unreachable (${err.message})`);
        failing = true;
      }
    }
  }

  triggerHealthPoll = () => pollHealth().catch(() => {});

  tick();
  const timer = setInterval(tick, POLL_MS);
  timer.unref?.();
  pollSavings();
  const savingsTimer = setInterval(pollSavings, SAVINGS_POLL_MS);
  savingsTimer.unref?.();
  return () => {
    clearInterval(timer);
    clearInterval(savingsTimer);
    if (triggerHealthPoll) triggerHealthPoll = null;
  };
}
