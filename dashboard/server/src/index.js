import "dotenv/config";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { apiRouter } from "./routes/api.js";
import { localhostOriginGuard, securityHeadersMiddleware } from "./middleware/security.js";
import { initWsHub } from "./wsHub.js";
import { startOllamaPoller } from "./services/ollamaPoller.js";
import { ollamaProxyMiddleware } from "./services/ollamaProxy.js";
import { coderProxyMiddleware } from "./services/coderProxy.js";
import { startClaudeCodeWatcher } from "./services/claudeCodeWatcher.js";
import { startCodexWatcher } from "./services/codexWatcher.js";
import { startAntigravityWatcher } from "./services/antigravityWatcher.js";
import { startClaudePlanWatcher } from "./services/claudePlanWatcher.js";
import { startClaudePlanLimitsPoller } from "./services/claudePlanLimitsPoller.js";
import { startSmartContextPoller } from "./services/smartContextPoller.js";
import { startDeepSeekBalancePoller } from "./services/deepseekBalancePoller.js";
import { startGpuEnergyMonitor } from "./services/gpuEnergyMonitor.js";
import { startEnsembleCallsWatcher } from "./services/ensembleTuning.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4700);
const HOST = process.env.HOST || "127.0.0.1";
const DASHBOARD_API_PREFIX = "/dashboard-api";
// Ollama's real namespaces: its native API under /api/* and its
// OpenAI-compatible API under /v1/*. Everything else on this server belongs
// to the dashboard itself (its own API, or the built frontend), so only
// these prefixes get forwarded through the proxy.
const OLLAMA_PREFIXES = ["/api", "/v1"];

const app = express();
app.use(securityHeadersMiddleware);

// Must run before express.json(): the proxy needs the raw request stream,
// not a parsed/consumed body.
// The local coding model's own llama-server (see services/coderProxy.js).
app.use((req, res, next) => {
  if (req.path !== "/coder" && !req.path.startsWith("/coder/")) return next();
  coderProxyMiddleware(req, res, req.url.slice("/coder".length) || "/");
});

app.use((req, res, next) => {
  const isOllamaRoute = OLLAMA_PREFIXES.some((p) => req.path === p || req.path.startsWith(`${p}/`));
  if (!isOllamaRoute) return next();
  ollamaProxyMiddleware(req, res);
});

app.use(express.json({ limit: "1mb" }));
app.use(DASHBOARD_API_PREFIX, localhostOriginGuard, apiRouter);

// Serve the built frontend (client/dist) if present, so a single process
// can host both the API and the UI on one port -- what the Windows autostart
// task runs, instead of needing a separate Vite dev server.
const clientDist = path.resolve(__dirname, "..", "..", "client", "dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get(/.*/, (req, res) => res.sendFile(path.join(clientDist, "index.html")));
}

const server = http.createServer(app);
initWsHub(server);

startOllamaPoller();
startClaudeCodeWatcher();
startCodexWatcher();
startAntigravityWatcher();
startClaudePlanWatcher();
startClaudePlanLimitsPoller();
startSmartContextPoller();
startDeepSeekBalancePoller();
startGpuEnergyMonitor();
startEnsembleCallsWatcher();

server.listen(PORT, HOST, () => {
  console.log(`LLM Usage Dash server listening on http://${HOST}:${PORT}`);
  console.log(`Point OLLAMA_HOST at this server (http://${HOST}:${PORT}) to track real Ollama usage.`);
});
