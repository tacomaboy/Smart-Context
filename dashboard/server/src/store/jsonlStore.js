import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, "..", "..", "data");
const TAIL_CHUNK_BYTES = 64 * 1024;
const SAFE_STORE_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_READ_LAST_LIMIT = 200_000;

export function getDataDir() {
  const dir = process.env.DASHBOARD_DATA_DIR ? path.resolve(process.env.DASHBOARD_DATA_DIR) : DEFAULT_DATA_DIR;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function assertSafeStoreName(name) {
  if (typeof name !== "string" || !SAFE_STORE_NAME_RE.test(name)) {
    throw new Error(`invalid store name: ${String(name)}`);
  }
  return name;
}

function filePath(name) {
  return path.join(getDataDir(), `${assertSafeStoreName(name)}.jsonl`);
}

function jsonFilePath(name) {
  return path.join(getDataDir(), `${assertSafeStoreName(name)}.json`);
}

export function append(name, record) {
  const line = JSON.stringify(record) + "\n";
  fs.appendFileSync(filePath(name), line, "utf8");
}

// Reads the last `limit` records from a jsonl file by walking backward from
// EOF in chunks, so multi-hundred-MB history files (like ollama-perf.jsonl)
// never get slurped into a single string just to fetch the newest few hundred
// rows. Raw Buffers are concatenated before UTF-8 decoding so multi-byte
// characters split across chunk boundaries never corrupt.
export function readLast(name, limit = 500) {
  const file = filePath(name);
  const parsed = Number(limit);
  if (!fs.existsSync(file) || !Number.isFinite(parsed) || parsed <= 0) return [];
  const boundedLimit = Math.min(MAX_READ_LAST_LIMIT, Math.max(1, Math.trunc(parsed)));

  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return [];

    // We want at least `boundedLimit + 2` newline bytes (one for a possible
    // trailing newline, plus one before the first line we keep so we don't parse
    // a partial line at the chunk boundary).
    const neededNewlines = boundedLimit + 2;
    const chunks = [];
    let pos = size;
    let newlines = 0;

    while (pos > 0 && newlines < neededNewlines) {
      const len = Math.min(TAIL_CHUNK_BYTES, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      chunks.unshift(buf);
      for (let i = 0; i < len; i++) {
        if (buf[i] === 10) newlines++;
      }
    }

    let text = Buffer.concat(chunks).toString("utf8");
    // If we stopped mid-file, drop the partial leading fragment before the first newline.
    if (pos > 0) {
      const firstNl = text.indexOf("\n");
      if (firstNl !== -1) text = text.slice(firstNl + 1);
    }

    const lines = text.split("\n").filter(Boolean);
    const tail = lines.slice(-boundedLimit);
    const out = [];
    for (const line of tail) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip malformed line (e.g. partial write mid-append)
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

export function readSince(name, sinceTimestampMs) {
  return readLast(name, 100000).filter((r) => (r.ts ?? 0) >= sinceTimestampMs);
}

// Small sidecar state files (not append-only series) -- used by watchers that
// need to remember where they left off between restarts, and for persisted
// dashboard layout configuration.
export function readJson(name, fallback) {
  const file = jsonFilePath(name);
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(name, value, { pretty = false } = {}) {
  const file = jsonFilePath(name);
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), "utf8");
    fs.renameSync(tmp, file); // atomic swap, so a crash mid-write can't truncate it
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}
