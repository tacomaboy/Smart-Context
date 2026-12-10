import http from "node:http";
import { URL } from "node:url";
import { append } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const OLLAMA_HOST = process.env.OLLAMA_HOST || "http://localhost:11434";
const target = new URL(OLLAMA_HOST);

// Extracts the generation-stats fields Ollama attaches to the final NDJSON
// line (streaming) or the single JSON body (non-streaming), and records one
// row per completed request. Both shapes carry the same field names.
function extractStats(obj) {
  if (!obj || obj.done !== true || typeof obj.eval_count !== "number") return null;
  return {
    model: obj.model ?? null,
    totalDurationNs: obj.total_duration ?? null,
    loadDurationNs: obj.load_duration ?? null,
    promptEvalCount: obj.prompt_eval_count ?? null,
    promptEvalDurationNs: obj.prompt_eval_duration ?? null,
    evalCount: obj.eval_count ?? null,
    evalDurationNs: obj.eval_duration ?? null,
    tokensPerSecond:
      obj.eval_count && obj.eval_duration ? obj.eval_count / (obj.eval_duration / 1e9) : null,
  };
}

// Buffers only complete NDJSON lines (not the whole response) so we can spot
// the final `done:true` line without holding large generations in memory.
class LineWatcher {
  constructor(onRecord) {
    this.buffer = "";
    this.onRecord = onRecord;
  }
  push(chunk) {
    this.buffer += chunk.toString("utf8");
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this._tryParse(line);
  }
  end() {
    if (this.buffer) this._tryParse(this.buffer);
  }
  _tryParse(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const obj = JSON.parse(trimmed);
      const stats = extractStats(obj);
      if (stats) this.onRecord(stats);
    } catch {
      // not a JSON line (or a partial one) -- ignore
    }
  }
}

export function ollamaProxyMiddleware(req, res) {
  const path = req.url; // router mount path already stripped by express
  const proxyReq = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      const watcher = new LineWatcher((stats) => {
        const record = { ts: Date.now(), ...stats };
        append("ollama-requests", record);
        broadcast("ollama-request", record);
      });
      proxyRes.on("data", (chunk) => {
        watcher.push(chunk);
        res.write(chunk);
      });
      proxyRes.on("end", () => {
        watcher.end();
        res.end();
      });
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `proxy error: ${err.message}` }));
  });
  req.pipe(proxyReq);
}
