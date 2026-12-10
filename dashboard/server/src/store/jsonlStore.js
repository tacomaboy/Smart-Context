import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "..", "..", "data");
const TAIL_CHUNK_BYTES = 64 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });

function filePath(name) {
  return path.join(DATA_DIR, `${name}.jsonl`);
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
  if (!fs.existsSync(file) || limit <= 0) return [];

  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return [];

    // We want at least `limit + 2` newline bytes (one for a possible trailing
    // newline, plus one before the first line we keep so we don't parse a
    // partial line at the chunk boundary).
    const neededNewlines = limit + 2;
    const chunks = [];
    let pos = size;
    let newlines = 0;

    while (pos > 0 && newlines < neededNewlines) {
      const len = Math.min(TAIL_CHUNK_BYTES, pos);
      pos -= len;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, pos);
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      chunks.push(slice);
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === 0x0a) newlines++;
      }
    }

    chunks.reverse();
    let text = Buffer.concat(chunks).toString("utf8");
    // If we stopped mid-file, drop the partial leading fragment before the first newline.
    if (pos > 0) {
      const firstNl = text.indexOf("\n");
      if (firstNl !== -1) text = text.slice(firstNl + 1);
    }

    const lines = text.split("\n").filter(Boolean);
    const tail = lines.slice(-limit);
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
  const file = path.join(DATA_DIR, `${name}.json`);
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(name, value, { pretty = false } = {}) {
  const file = path.join(DATA_DIR, `${name}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), "utf8");
  fs.renameSync(tmp, file); // atomic swap, so a crash mid-write can't truncate it
}
