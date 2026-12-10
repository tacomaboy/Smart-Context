import http from "node:http";
import { URL } from "node:url";
import { append } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

// The local coding model (qwen3-coder-next) runs on its own llama-server rather
// than inside Ollama: Ollama 0.33.1 evicts it after every request (it
// over-predicts memory for hybrid models), and on a 16GB card it cannot share
// the GPU with Smart Context's model under Ollama's scheduler. Requests to
// /coder/* are forwarded there and logged into the same "ollama-requests"
// series as Ollama calls, so the throughput panel still sees them.
const CODER_SERVER_URL = process.env.CODER_SERVER_URL || "";
const target = CODER_SERVER_URL ? new URL(CODER_SERVER_URL) : null;

// llama-server reports `timings` on the non-streaming body and on the final
// SSE chunk of a stream (OpenAI-compatible /v1 and native /completion alike).
function extractStats(obj) {
  const t = obj?.timings;
  if (!t || typeof t.predicted_n !== "number") return null;
  return {
    model: obj.model ?? null,
    totalDurationNs: ((t.prompt_ms ?? 0) + (t.predicted_ms ?? 0)) * 1e6,
    loadDurationNs: 0,
    promptEvalCount: t.prompt_n ?? null,
    promptEvalDurationNs: t.prompt_ms != null ? t.prompt_ms * 1e6 : null,
    evalCount: t.predicted_n,
    evalDurationNs: t.predicted_ms != null ? t.predicted_ms * 1e6 : null,
    tokensPerSecond: t.predicted_per_second ?? null,
  };
}

class TimingsWatcher {
  constructor(onRecord) {
    this.buffer = "";
    this.whole = "";
    this.onRecord = onRecord;
    this.recorded = false;
  }
  push(chunk) {
    const text = chunk.toString("utf8");
    this.whole += text.length < 2_000_000 ? text : "";
    this.buffer += text;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this._try(line.replace(/^data:\s*/, ""));
  }
  end() {
    if (this.buffer) this._try(this.buffer.replace(/^data:\s*/, ""));
    if (!this.recorded) this._try(this.whole); // non-streaming JSON spread over chunks
  }
  _try(text) {
    if (this.recorded) return;
    const trimmed = text.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    try {
      const stats = extractStats(JSON.parse(trimmed));
      if (stats) {
        this.recorded = true;
        this.onRecord(stats);
      }
    } catch {
      // partial or non-JSON line
    }
  }
}

export function coderProxyMiddleware(req, res, path) {
  if (!target) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "CODER_SERVER_URL is not configured" }));
    return;
  }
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
      const watcher = new TimingsWatcher((stats) => {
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
    res.end(JSON.stringify({ error: `coder server error: ${err.message}` }));
  });
  req.pipe(proxyReq);
}
