import { exec } from "node:child_process";
import { promisify } from "node:util";
import { readLast, readJson, writeJson } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const execAsync = promisify(exec);

const HOUR_MS = 3_600_000;
const STATE_NAME = "gpu-energy";

// Energy accounting has to be always-on to mean anything. The existing
// gpuMonitor deliberately samples only while Ollama holds a model, which
// covered just 6.9% of the last month here -- integrating that alone would
// under-report a month's kWh by roughly 14x. So this runs on its own timer,
// independent of Ollama, and queries only power.draw to stay cheap.
const SAMPLE_INTERVAL_MS = Number(process.env.GPU_POWER_SAMPLE_INTERVAL_MS || 15_000);

// A pair of samples further apart than this is treated as a gap (server was
// off, machine asleep) and contributes no energy and no coverage, rather than
// pretending the last known wattage held the whole time.
const MAX_GAP_MS = Number(process.env.GPU_POWER_MAX_GAP_MS || 60_000);

const RETAIN_HOURS = 24 * 45; // a bit over a month, so the "month" window is always whole
const RECENT_WINDOW_MS = 2 * HOUR_MS; // raw samples kept for a precise rolling "past hour"

function hourStartOf(ts) {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

async function readPowerW() {
  const { stdout } = await execAsync(
    "nvidia-smi --query-gpu=power.draw --format=csv,noheader,nounits"
  );
  // One line per physical GPU; sum them so multi-GPU boxes report total draw.
  const watts = stdout
    .trim()
    .split("\n")
    .map((line) => parseFloat(line.trim()))
    .filter((w) => Number.isFinite(w));
  if (!watts.length) throw new Error(`unparseable nvidia-smi output: ${stdout.trim()}`);
  return watts.reduce((sum, w) => sum + w, 0);
}

// Adds one measured interval into the hourly buckets, splitting it at hour
// boundaries so a sample pair straddling :00 is attributed to both hours
// rather than landing entirely in one.
function addInterval(hours, t0, t1, avgW) {
  let cursor = t0;
  while (cursor < t1) {
    const bucketStart = hourStartOf(cursor);
    const segmentEnd = Math.min(t1, bucketStart + HOUR_MS);
    const segmentMs = segmentEnd - cursor;
    const bucket = hours[bucketStart] ?? { wh: 0, coveredMs: 0, samples: 0 };
    bucket.wh += (avgW * segmentMs) / HOUR_MS;
    bucket.coveredMs += segmentMs;
    bucket.samples += 1;
    hours[bucketStart] = bucket;
    cursor = segmentEnd;
  }
}

function prune(state, now) {
  const cutoff = hourStartOf(now) - RETAIN_HOURS * HOUR_MS;
  for (const key of Object.keys(state.hours)) {
    if (Number(key) < cutoff) delete state.hours[key];
  }
  state.recent = (state.recent ?? []).filter((s) => s.ts >= now - RECENT_WINDOW_MS);
}

// Replays the utilization monitor's existing history so the panel has
// something to show immediately. Those samples are real power readings with
// real timestamps -- they're just sparse, which the coverage figure exposes
// rather than hides.
function backfill(state) {
  const samples = readLast("gpu-usage", 500_000)
    .filter((s) => Number.isFinite(s.powerW) && Number.isFinite(s.ts))
    .sort((a, b) => a.ts - b.ts);
  if (!samples.length) return 0;

  // Leave the in-progress hour to the live sampler so nothing is counted twice.
  const stopAt = hourStartOf(Date.now());
  let added = 0;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    if (cur.ts >= stopAt) break;
    const dt = cur.ts - prev.ts;
    if (dt <= 0 || dt > MAX_GAP_MS) continue;
    addInterval(state.hours, prev.ts, cur.ts, (prev.powerW + cur.powerW) / 2);
    added++;
  }
  state.backfilledThrough = stopAt;
  return added;
}

export function summarize(state, now = Date.now()) {
  const hours = state.hours ?? {};
  const recent = state.recent ?? [];

  // Rolling last hour comes from raw samples, since hour-aligned buckets
  // can't express "the last 60 minutes".
  let hourWh = 0;
  let hourCoveredMs = 0;
  const hourCutoff = now - HOUR_MS;
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1];
    const cur = recent[i];
    const dt = cur.ts - prev.ts;
    if (dt <= 0 || dt > MAX_GAP_MS) continue;
    const t0 = Math.max(prev.ts, hourCutoff);
    if (cur.ts <= t0) continue;
    const span = cur.ts - t0;
    hourWh += (((prev.powerW + cur.powerW) / 2) * span) / HOUR_MS;
    hourCoveredMs += span;
  }

  function windowFromBuckets(windowMs) {
    const cutoff = hourStartOf(now) - windowMs + HOUR_MS;
    let wh = 0;
    let coveredMs = 0;
    for (const [key, bucket] of Object.entries(hours)) {
      if (Number(key) < cutoff) continue;
      wh += bucket.wh;
      coveredMs += bucket.coveredMs;
    }
    return { wh, coveredMs, windowMs };
  }

  const day = windowFromBuckets(24 * HOUR_MS);
  const week = windowFromBuckets(7 * 24 * HOUR_MS);
  const month = windowFromBuckets(30 * 24 * HOUR_MS);

  const shape = ({ wh, coveredMs, windowMs }) => ({
    kWh: wh / 1000,
    coverage: Math.min(1, coveredMs / windowMs),
    coveredMinutes: Math.round(coveredMs / 60_000),
  });

  return {
    sampleIntervalMs: SAMPLE_INTERVAL_MS,
    ratePerKwh: Number(process.env.ELECTRICITY_RATE_PER_KWH) || null,
    windows: {
      hour: shape({ wh: hourWh, coveredMs: hourCoveredMs, windowMs: HOUR_MS }),
      day: shape(day),
      week: shape(week),
      month: shape(month),
    },
    hourly: Object.entries(hours)
      .map(([hourStart, b]) => ({
        hourStart: Number(hourStart),
        kWh: b.wh / 1000,
        coverage: Math.min(1, b.coveredMs / HOUR_MS),
      }))
      .sort((a, b) => a.hourStart - b.hourStart)
      .slice(-24 * 31),
  };
}

let liveState = null;

export function getEnergySummary() {
  if (!liveState) return null;
  return summarize(liveState);
}

export function startGpuEnergyMonitor() {
  const state = readJson(STATE_NAME, null) ?? { hours: {}, recent: [], backfilledThrough: null };
  state.hours ??= {};
  state.recent ??= [];

  if (state.backfilledThrough == null) {
    const added = backfill(state);
    console.log(`[gpu-energy] backfilled ${added} intervals from existing gpu-usage history`);
  }
  liveState = state;

  let last = null;
  let warnedOnce = false;
  let dirty = false;

  async function tick() {
    let powerW;
    try {
      powerW = await readPowerW();
    } catch (err) {
      if (!warnedOnce) {
        console.warn("[gpu-energy] nvidia-smi failed (won't log again):", err.message || err);
        warnedOnce = true;
      }
      last = null; // don't bridge an interval across a failed read
      return;
    }

    const now = Date.now();
    if (last) {
      const dt = now - last.ts;
      if (dt > 0 && dt <= MAX_GAP_MS) {
        addInterval(state.hours, last.ts, now, (last.powerW + powerW) / 2);
        dirty = true;
      }
    }
    last = { ts: now, powerW };
    state.recent.push(last);
    prune(state, now);
    if (dirty) broadcast("gpu-energy", summarize(state, now));
  }

  const timer = setInterval(tick, SAMPLE_INTERVAL_MS);
  timer.unref?.();
  tick();

  // Persisting on every sample would rewrite the state file 4x a minute for
  // no benefit; a minute of lost accounting after a hard kill is acceptable.
  const saveTimer = setInterval(() => {
    if (!dirty) return;
    dirty = false;
    writeJson(STATE_NAME, state);
  }, 60_000);
  saveTimer.unref?.();

  return () => {
    clearInterval(timer);
    clearInterval(saveTimer);
    writeJson(STATE_NAME, state);
  };
}
