import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chokidar from "chokidar";
import { append, readLast, readJson, writeJson } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
const STATE_NAME = "codex-watch-state";

// Codex rollout files are enormous compared to Claude Code transcripts -- a
// single session here has hit 847MB, and individual lines (world_state,
// compacted history, tool output) reach 31MB. So this watcher differs from
// claudeCodeWatcher in two deliberate ways:
//   1. It streams files in chunks and tracks byte offsets exactly, instead of
//      slurping the whole file into one Buffer/string, which blows past Node's
//      ~512MB max string length on the big ones.
//   2. It persists those offsets to disk, so a server restart does not re-read
//      a gigabyte of history it has already ingested.
const MAX_LINE_BYTES = 2 * 1024 * 1024;

// A turn's model comes from `turn_context`, which precedes the matching
// `token_usage_record` in the file. Cap the map so a long-lived process does
// not accumulate turn ids forever.
const MAX_TURN_MODELS = 20000;

// Codex appends to a rollout without moving its modified time -- a 1.6MB file
// still carries its creation time -- and chokidar only reports a change when
// mtime moves. So after the first `add`, change events never fire for a
// growing session. Sweeping known files by size catches those appends.
const SWEEP_INTERVAL_MS = Number(process.env.CODEX_SWEEP_INTERVAL_MS || 5000);

function projectFromCwd(cwd) {
  if (!cwd) return null;
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? null;
}

function toMs(value) {
  if (!value) return null;
  // Codex writes rate-limit resets as unix seconds.
  return value < 1e12 ? value * 1000 : value;
}

// Codex reports several INDEPENDENT limit buckets, distinguished by limit_id:
// the main plan allowance ("codex") plus per-model ones ("codex_bengalfox" /
// GPT-5.3-Codex-Spark). They have to stay separate series -- merging them lets
// the newest event win regardless of which bucket it describes, which reads as
// 0% used while the real plan sits at 45%.
//
// The window a bucket reports is not fixed either: "codex" used to send
// primary = 5h plus secondary = weekly, and now sends primary = weekly with no
// secondary. So nothing here assumes a window length; the UI labels each one
// from its own window_minutes.
//
// Reset timestamps drift by a few seconds between otherwise identical events,
// so they stay out of the signature; RATE_HEARTBEAT_MS re-records an unchanged
// bucket instead, which keeps the countdown from going stale during a long
// stretch at the same percentage.
const RATE_HEARTBEAT_MS = 15 * 60 * 1000;

function rateSigOf(r) {
  return [
    r.primaryUsedPercent,
    r.primaryWindowMinutes,
    r.secondaryUsedPercent,
    r.secondaryWindowMinutes,
  ].join("|");
}

function usageRecord({ payload, ts, model, project, originator }) {
  const u = payload.usage ?? payload.turn_token_usage;
  if (!u) return null;
  return {
    ts,
    id: payload.response_id ?? `${payload.thread_id}:${payload.turn_id}`,
    threadId: payload.thread_id ?? null,
    turnId: payload.turn_id ?? null,
    project,
    model,
    originator,
    inputTokens: u.input_tokens ?? 0,
    cachedInputTokens: u.cached_input_tokens ?? 0,
    cacheWriteTokens: u.cache_write_input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    reasoningTokens: u.reasoning_output_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
  };
}

function rateLimitRecord(limits, ts) {
  if (!limits) return null;
  const primary = limits.primary ?? {};
  const secondary = limits.secondary ?? {};
  if (primary.used_percent == null && secondary.used_percent == null) return null;
  return {
    ts,
    limitId: limits.limit_id ?? "codex",
    limitName: limits.limit_name ?? null,
    planType: limits.plan_type ?? null,
    primaryUsedPercent: primary.used_percent ?? null,
    primaryWindowMinutes: primary.window_minutes ?? null,
    primaryResetsAt: toMs(primary.resets_at),
    secondaryUsedPercent: secondary.used_percent ?? null,
    secondaryWindowMinutes: secondary.window_minutes ?? null,
    secondaryResetsAt: toMs(secondary.resets_at),
    creditBalance: limits.credits?.balance ?? null,
    hasCredits: limits.credits?.has_credits ?? null,
    rateLimitReached: limits.rate_limit_reached_type ?? null,
  };
}

// Reads from `startOffset` to EOF, handing complete lines to `onLine` and
// resolving with the byte offset just past the last *complete* line -- a
// partial trailing line (Codex still mid-append) is left for the next pass.
function streamNewLines(filePath, startOffset, onLine) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { start: startOffset });
    let pending = Buffer.alloc(0);
    let consumed = startOffset;
    let overlong = false; // current line blew the cap; drop it without stringifying

    stream.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      for (;;) {
        const nl = pending.indexOf(0x0a);
        if (nl === -1) {
          if (pending.length > MAX_LINE_BYTES) {
            // Skip ahead without materializing a giant string.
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
          overlong = false; // tail end of a line we already gave up on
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

export function startCodexWatcher() {
  if (!fs.existsSync(SESSIONS_DIR)) {
    console.warn(`[codex-watcher] sessions dir not found: ${SESSIONS_DIR}`);
    return () => {};
  }

  const state = readJson(STATE_NAME, { offsets: {}, threadModels: {}, fileMeta: {} });
  const offsets = new Map(Object.entries(state.offsets ?? {}));
  const threadModels = new Map(Object.entries(state.threadModels ?? {}));
  const fileMeta = new Map(Object.entries(state.fileMeta ?? {})); // filePath -> {project, originator}
  const turnModels = new Map();
  const turnProjects = new Map();

  const seenUsage = new Set(readLast("codex-usage", 1_000_000).map((r) => r.id));

  // limitId -> { sig, ts } of the most recent record already stored for that
  // bucket, so a restart doesn't re-append everything it had already seen.
  const rateState = new Map();
  for (const r of readLast("codex-rate-limits", 100_000)) {
    const id = r.limitId ?? "codex";
    const prev = rateState.get(id);
    if (!prev || r.ts > prev.ts) rateState.set(id, { sig: rateSigOf(r), ts: r.ts });
  }

  let saveTimer = null;
  function persist() {
    writeJson(STATE_NAME, {
      offsets: Object.fromEntries(offsets),
      threadModels: Object.fromEntries(threadModels),
      fileMeta: Object.fromEntries(fileMeta),
    });
  }
  function scheduleSave() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      persist();
    }, 2000);
    saveTimer.unref?.();
  }

  function rememberTurn(turnId, model, cwd) {
    if (!turnId) return;
    if (turnModels.size >= MAX_TURN_MODELS) {
      const oldest = turnModels.keys().next().value;
      turnModels.delete(oldest);
      turnProjects.delete(oldest);
    }
    if (model) turnModels.set(turnId, model);
    if (cwd) turnProjects.set(turnId, projectFromCwd(cwd));
  }

  function handleLine(filePath, line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const ts = entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now();
    const payload = entry.payload ?? {};
    const meta = fileMeta.get(filePath) ?? {};

    switch (entry.type) {
      case "session_meta":
        fileMeta.set(filePath, {
          project: projectFromCwd(payload.cwd),
          originator: payload.originator ?? null,
        });
        return;

      case "turn_context":
        rememberTurn(payload.turn_id, payload.model, payload.cwd);
        return;

      case "token_usage_record": {
        const model = turnModels.get(payload.turn_id) ?? threadModels.get(payload.thread_id) ?? null;
        const project = turnProjects.get(payload.turn_id) ?? meta.project ?? null;
        const record = usageRecord({ payload, ts, model, project, originator: meta.originator ?? null });
        if (!record || seenUsage.has(record.id)) return;
        seenUsage.add(record.id);
        append("codex-usage", record);
        broadcast("codex-usage", record);
        return;
      }

      case "event_msg": {
        if (payload.type === "thread_settings_applied") {
          const model = payload.thread_settings?.model;
          if (payload.thread_id && model) threadModels.set(payload.thread_id, model);
          return;
        }
        if (payload.type === "token_count") {
          const record = rateLimitRecord(payload.rate_limits, ts);
          if (!record) return;
          const sig = rateSigOf(record);
          const prev = rateState.get(record.limitId);
          // Codex repeats an unchanged bucket on every turn; keep only changes
          // plus an occasional heartbeat so reset countdowns stay current.
          if (prev && prev.sig === sig && Math.abs(ts - prev.ts) < RATE_HEARTBEAT_MS) return;
          rateState.set(record.limitId, { sig, ts });
          append("codex-rate-limits", record);
          broadcast("codex-rate-limits", record);
        }
        return;
      }

      default:
    }
  }

  async function ingest(filePath) {
    let size;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      return; // file vanished between the watch event and now
    }
    let start = offsets.get(filePath) ?? 0;
    if (size < start) start = 0; // file was replaced or truncated
    if (size <= start) {
      offsets.set(filePath, size);
      return;
    }
    try {
      const end = await streamNewLines(filePath, start, (line) => handleLine(filePath, line));
      offsets.set(filePath, end);
      scheduleSave();
    } catch (err) {
      console.warn(`[codex-watcher] failed reading ${filePath}: ${err.message}`);
    }
  }

  // Serialize ingests so the initial scan of ~1GB of history does not open
  // dozens of read streams at once.
  let queue = Promise.resolve();
  const queued = new Set(); // files waiting in the queue, so a sweep and a change event don't queue the same file twice
  function enqueue(filePath) {
    if (!filePath.endsWith(".jsonl")) return;
    if (queued.has(filePath)) return;
    queued.add(filePath);
    // Delete when the ingest starts, so appends that land mid-read can queue another pass.
    queue = queue.then(() => {
      queued.delete(filePath);
      return ingest(filePath);
    }).catch(() => {});
  }

  const liveFiles = new Set();
  const sweptSize = new Map(); // file -> size seen at last sweep

  const watcher = chokidar.watch(SESSIONS_DIR, {
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 100 },
  });
  watcher.on("add", (p) => {
    liveFiles.add(p);
    enqueue(p);
  });
  watcher.on("change", enqueue);
  watcher.on("unlink", (p) => {
    liveFiles.delete(p);
    sweptSize.delete(p);
  });
  // Without an error listener, chokidar's error event crashes the whole server.
  watcher.on("error", (err) => console.warn(`[codex-watcher] watch error: ${err.message}`));

  // The sweptSize check means a file that stopped growing with a partial last
  // line is not re-read every tick.
  const sweepTimer = setInterval(() => {
    for (const p of liveFiles) {
      let size;
      try {
        size = fs.statSync(p).size;
      } catch {
        continue;
      }
      if (size === sweptSize.get(p)) continue;
      sweptSize.set(p, size);
      if (size !== (offsets.get(p) ?? 0)) enqueue(p);
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  return () => {
    clearInterval(sweepTimer);
    if (saveTimer) clearTimeout(saveTimer);
    persist();
    return watcher.close();
  };
}
