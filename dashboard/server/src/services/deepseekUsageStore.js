import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const MAX_RECENT = 5000;
const DEDUPE_WINDOW_MS = 30_000;

let initialized = false;
const seenIds = new Set();
let recent = [];

export function _resetForTests() {
  initialized = false;
  seenIds.clear();
  recent = [];
}

function ensureInitialized() {
  if (initialized) return;
  initialized = true;
  const existing = readLast("deepseek-usage", MAX_RECENT);
  recent = existing;
  for (const r of existing) {
    if (r?.sourceId) seenIds.add(r.sourceId);
  }
}

export function recordDeepSeekUsage(entry) {
  if (!entry || !entry.sourceId) return false;
  ensureInitialized();

  if (seenIds.has(entry.sourceId)) return false;
  seenIds.add(entry.sourceId);

  const ts = Number(entry.ts) || Date.now();
  const inputTokens = Number(entry.inputTokens) || 0;
  const cacheReadTokens = Number(entry.cacheReadTokens) || 0;
  const outputTokens = Number(entry.outputTokens) || 0;
  const promptTotal = inputTokens + cacheReadTokens;
  const source = entry.source || "unknown";

  // Dedupe when the same turn arrives via both Claude Code transcript watcher
  // and SmartContext proxy logs with nearly identical timestamp and token totals.
  const duplicate = recent.some(
    (r) =>
      r.source !== source &&
      Math.abs((r.ts ?? 0) - ts) <= DEDUPE_WINDOW_MS &&
      (outputTokens <= 0 || r.outputTokens === outputTokens) &&
      (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) === promptTotal,
  );
  if (duplicate) return false;

  const record = {
    ts,
    sourceId: entry.sourceId,
    source,
    model: entry.model || "deepseek",
    inputTokens,
    cacheReadTokens,
    outputTokens,
  };

  recent.push(record);
  if (recent.length > MAX_RECENT) recent = recent.slice(-MAX_RECENT);
  append("deepseek-usage", record);
  broadcast("deepseek-usage", record);
  return true;
}
