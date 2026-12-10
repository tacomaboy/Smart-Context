import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chokidar from "chokidar";
import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";
import { isDeepSeekModel } from "../providers/registry.js";
import { recordDeepSeekUsage } from "./deepseekUsageStore.js";

const PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

function projectNameFromPath(filePath) {
  const rel = path.relative(PROJECTS_DIR, filePath);
  return rel.split(path.sep)[0];
}

// Claude only writes quota state when a request is actually rejected -- there
// is no running percentage anywhere, unlike Codex. What a 429 does give us is
// the exact window boundary (`resetsAt`) and which window was hit, which is
// enough to reconstruct the 5-hour / 7-day windows the burndown charts use.
function extractQuotaRecord(entry, filePath) {
  const quota = entry?.quotaLimits;
  if (!entry.uuid || !quota?.rateLimitType) return null;
  return {
    ts: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
    uuid: entry.uuid,
    project: projectNameFromPath(filePath),
    limitType: quota.rateLimitType, // "five_hour" | "seven_day"
    status: quota.status ?? null,
    resetsAt: quota.resetsAt ? quota.resetsAt * 1000 : null,
    overageStatus: quota.overageStatus ?? null,
  };
}

function extractUsageRecord(entry, filePath) {
  const usage = entry?.message?.usage;
  if (!entry.uuid || !usage) return null;
  return {
    ts: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
    uuid: entry.uuid,
    sessionId: entry.sessionId ?? null,
    project: projectNameFromPath(filePath),
    model: entry.message.model ?? null,
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
  };
}

export function startClaudeCodeWatcher() {
  if (!fs.existsSync(PROJECTS_DIR)) {
    console.warn(`[claude-code-watcher] projects dir not found: ${PROJECTS_DIR}`);
    return () => {};
  }

  const seen = new Set(readLast("claude-code-usage", 1_000_000).map((r) => r.uuid));
  const seenQuota = new Set(readLast("claude-rate-limits", 100_000).map((r) => r.uuid));
  const offsets = new Map(); // filePath -> bytes already read

  function ingestNewLines(filePath, text) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      const record = extractUsageRecord(entry, filePath);
      if (record && !seen.has(record.uuid)) {
        seen.add(record.uuid);
        if (isDeepSeekModel(record.model)) {
          recordDeepSeekUsage({
            sourceId: `cc-${record.uuid}`,
            source: "claude-code",
            ts: record.ts,
            model: record.model,
            inputTokens: record.inputTokens,
            cacheReadTokens: record.cacheReadTokens,
            outputTokens: record.outputTokens,
          });
        } else {
          append("claude-code-usage", record);
          broadcast("claude-code-usage", record);
        }
      }

      const quota = extractQuotaRecord(entry, filePath);
      if (quota && !seenQuota.has(quota.uuid)) {
        seenQuota.add(quota.uuid);
        append("claude-rate-limits", quota);
        broadcast("claude-rate-limits", quota);
      }
    }
  }

  function readFrom(filePath, start, size) {
    if (size <= start) {
      offsets.set(filePath, size);
      return;
    }
    const fd = fs.openSync(filePath, "r");
    try {
      const length = size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      ingestNewLines(filePath, buf.toString("utf8"));
      offsets.set(filePath, size);
    } finally {
      fs.closeSync(fd);
    }
  }

  // chokidar v4 dropped glob support -- watch the directory (recursive by
  // default) and filter to .jsonl files ourselves instead of passing a glob.
  const watcher = chokidar.watch(PROJECTS_DIR, {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
  });

  watcher.on("add", (filePath) => {
    if (!filePath.endsWith(".jsonl")) return;
    const size = fs.statSync(filePath).size;
    readFrom(filePath, 0, size);
  });

  watcher.on("change", (filePath) => {
    if (!filePath.endsWith(".jsonl")) return;
    const size = fs.statSync(filePath).size;
    const start = offsets.get(filePath) ?? 0;
    readFrom(filePath, start, size);
  });

  // Without this, chokidar's error event (e.g. EBUSY on a transcript another
  // process has locked) is unhandled and takes the whole server down.
  watcher.on("error", (err) => console.warn(`[claude-watcher] watch error: ${err.message}`));

  return () => watcher.close();
}
