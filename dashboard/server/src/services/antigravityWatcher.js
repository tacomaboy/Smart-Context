import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { append, readLast, readJson, writeJson } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";
import { registerRefresher } from "./refreshRegistry.js";

const BRAIN_DIR = process.env.ANTIGRAVITY_BRAIN_DIR
  ? path.resolve(process.env.ANTIGRAVITY_BRAIN_DIR)
  : path.join(os.homedir(), ".gemini", "antigravity", "brain");
const STATE_NAME = "antigravity-watch-state";
const SWEEP_INTERVAL_MS = Number(process.env.ANTIGRAVITY_SWEEP_INTERVAL_MS || 5000);
const MAX_LINE_BYTES = 4 * 1024 * 1024;

// Antigravity stores per-conversation compact JSONL logs at:
//   ~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl
// Each model turn is a PLANNER_RESPONSE entry with disjoint `input_tokens`,
// `cache_read_tokens`, and `output_tokens` counts plus `model` and `created_at`.
function extractUsageRecord(entry, conversationId) {
  if (entry?.type !== "PLANNER_RESPONSE") return null;
  if (entry.step_index == null) return null;

  const inputTokens = Number(entry.input_tokens) || 0;
  const cacheReadTokens = Number(entry.cache_read_tokens) || 0;
  const outputTokens = Number(entry.output_tokens) || 0;
  if (!entry.model && inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
    return null;
  }

  return {
    ts: entry.created_at ? new Date(entry.created_at).getTime() : Date.now(),
    id: `${conversationId}:${entry.step_index}`,
    conversationId,
    stepIndex: entry.step_index,
    model: entry.model ?? null,
    status: entry.status ?? null,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    toolCallCount: Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0,
  };
}

function extractRateLimitRecord(entry, conversationId) {
  if (entry?.step_index == null) return null;
  if (entry.status !== "ERROR" && typeof entry.error !== "string") return null;
  const errText = String(entry.error || "");
  if (!/rate.?limit|quota|429|resource.?exhausted|too many requests|capacity/i.test(errText)) {
    return null;
  }
  return {
    ts: entry.created_at ? new Date(entry.created_at).getTime() : Date.now(),
    id: `${conversationId}:${entry.step_index}:rl`,
    conversationId,
    stepIndex: entry.step_index,
    model: entry.model ?? null,
    windowType: "five_hour",
    error: errText.slice(0, 200),
    source: "transcript",
  };
}

// Streams from `startOffset` to EOF, handing complete lines to `onLine` and
// resolving with the byte offset just past the last complete newline so a
// mid-write trailing line is picked up on the next sweep.
function streamNewLines(filePath, startOffset, onLine) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { start: startOffset });
    let pending = Buffer.alloc(0);
    let consumed = startOffset;
    let overlong = false;

    stream.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        const nl = pending.indexOf(0x0a);
        if (nl === -1) {
          if (pending.length > MAX_LINE_BYTES) {
            consumed += pending.length;
            pending = Buffer.alloc(0);
            overlong = true;
          }
          break;
        }
        const lineBuf = pending.subarray(0, nl);
        pending = pending.subarray(nl + 1);
        consumed += nl + 1;
        if (overlong) {
          overlong = false;
          continue;
        }
        if (lineBuf.length === 0) continue;
        onLine(lineBuf.toString("utf8"));
      }
    });
    stream.on("end", () => resolve(consumed));
    stream.on("error", reject);
  });
}

export function startAntigravityWatcher() {
  const state = readJson(STATE_NAME, { offsets: {} });
  const offsets = new Map(Object.entries(state.offsets ?? {}));
  const seen = new Set(readLast("antigravity-usage", 1_000_000).map((r) => r.id));
  const seenLimits = new Set(readLast("antigravity-rate-limits", 100_000).map((r) => r.id));

  let saveTimer = null;
  function persist() {
    writeJson(STATE_NAME, { offsets: Object.fromEntries(offsets) });
  }
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 2000);
    saveTimer.unref?.();
  }

  function handleLine(conversationId, line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const record = extractUsageRecord(entry, conversationId);
    if (record && !seen.has(record.id)) {
      seen.add(record.id);
      append("antigravity-usage", record);
      broadcast("antigravity-usage", record);
    }

    const rl = extractRateLimitRecord(entry, conversationId);
    if (rl && !seenLimits.has(rl.id)) {
      seenLimits.add(rl.id);
      append("antigravity-rate-limits", rl);
      broadcast("antigravity-rate-limits", rl);
    }
  }

  async function ingest(conversationId, filePath) {
    let size;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      return;
    }
    let start = offsets.get(filePath) ?? 0;
    if (size < start) start = 0;
    if (size <= start) {
      offsets.set(filePath, size);
      return;
    }
    try {
      const end = await streamNewLines(filePath, start, (line) => handleLine(conversationId, line));
      offsets.set(filePath, end);
      scheduleSave();
    } catch (err) {
      console.warn(`[antigravity-watcher] failed reading ${filePath}: ${err.message}`);
    }
  }

  let queue = Promise.resolve();
  const queued = new Set();
  const sweptSize = new Map();

  function enqueue(conversationId, filePath) {
    if (queued.has(filePath)) return;
    queued.add(filePath);
    queue = queue
      .then(() => {
        queued.delete(filePath);
        return ingest(conversationId, filePath);
      })
      .catch(() => {});
  }

  // Sweeping top-level conversation folders avoids registering thousands of OS
  // watches across brain/<id>/steps/ and scratch/ while catching live appends
  // even when Windows delays mtime updates.
  let warnedMissing = false;
  function sweep() {
    let entries;
    try {
      entries = fs.readdirSync(BRAIN_DIR, { withFileTypes: true });
      warnedMissing = false;
    } catch {
      if (!warnedMissing) {
        console.warn(`[antigravity-watcher] brain dir not found: ${BRAIN_DIR}`);
        warnedMissing = true;
      }
      return queue;
    }

    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const conversationId = dirent.name;
      const transcriptPath = path.join(BRAIN_DIR, conversationId, ".system_generated", "logs", "transcript.jsonl");
      let size;
      try {
        size = fs.statSync(transcriptPath).size;
      } catch {
        continue;
      }
      if (size === sweptSize.get(transcriptPath) && size === (offsets.get(transcriptPath) ?? 0)) continue;
      sweptSize.set(transcriptPath, size);
      if (size !== (offsets.get(transcriptPath) ?? 0)) {
        enqueue(conversationId, transcriptPath);
      }
    }
    return queue;
  }

  sweep();
  registerRefresher(() => sweep());

  const sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  return () => {
    clearInterval(sweepTimer);
    if (saveTimer) clearTimeout(saveTimer);
    persist();
  };
}
