import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { broadcast } from "../wsHub.js";
import { getSmartContextModelName, pollOllamaNow } from "./ollamaPoller.js";
import { pollSmartContextHealthNow } from "./smartContextPoller.js";

const execFileAsync = promisify(execFile);

const OLLAMA_HOST = process.env.OLLAMA_HOST || "http://localhost:11434";
const SMARTCONTEXT_URL = process.env.SMARTCONTEXT_URL || "http://127.0.0.1:4711";
const RAW_KEEP_ALIVE = process.env.OLLAMA_LOAD_KEEP_ALIVE;
const OLLAMA_LOAD_KEEP_ALIVE =
  RAW_KEEP_ALIVE == null || RAW_KEEP_ALIVE === "" || RAW_KEEP_ALIVE === "-1" ? -1 : RAW_KEEP_ALIVE;

const CODER_SERVER_URL = process.env.CODER_SERVER_URL || "";
const CODER_PORT = (() => {
  if (!CODER_SERVER_URL) return null;
  try {
    const p = Number(new URL(CODER_SERVER_URL).port || 11436);
    return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 11436;
  } catch {
    return 11436;
  }
})();

const CODER_START_SCRIPT = process.env.CODER_START_SCRIPT
  ? path.resolve(process.env.CODER_START_SCRIPT)
  : null;

const ops = {
  ollama: { state: "idle", model: null, error: null, updatedAt: null },
  coder: { state: "idle", model: null, error: null, updatedAt: null },
};

function isBusy(target) {
  const s = ops[target].state;
  return s === "starting" || s === "stopping";
}

function setOp(target, patch) {
  ops[target] = { ...ops[target], ...patch, updatedAt: Date.now() };
  broadcast("local-model-control", getLocalModelControlStatus());
}

export function validateModelName(raw, fallback) {
  if (raw == null || raw === "") return fallback ?? getSmartContextModelName();
  if (typeof raw !== "string") {
    const err = new Error("model must be a string");
    err.statusCode = 400;
    throw err;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes("..") ||
    trimmed.endsWith("/") ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(trimmed)
  ) {
    const err = new Error("invalid model name");
    err.statusCode = 400;
    throw err;
  }
  return trimmed;
}

export async function listInstalledOllamaModels() {
  try {
    const resp = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}`);
    const data = await resp.json();
    const models = (Array.isArray(data?.models) ? data.models : [])
      .map((m) => ({
        name: m.name,
        size: m.size ?? 0,
        family: m.details?.family ?? null,
        parameterSize: m.details?.parameter_size ?? null,
        quantization: m.details?.quantization_level ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], error: String(err.message || err) };
  }
}

export function getLocalModelControlStatus() {
  return {
    smartContextModel: getSmartContextModelName(),
    coderEnabled: !!CODER_SERVER_URL,
    coderStartScriptConfigured: !!CODER_START_SCRIPT,
    coderStartScriptExists: !!(CODER_START_SCRIPT && fs.existsSync(CODER_START_SCRIPT)),
    ops: {
      ollama: { ...ops.ollama },
      coder: { ...ops.coder },
    },
  };
}

async function unloadOtherOllamaModels(keepModel) {
  try {
    const psResp = await fetch(`${OLLAMA_HOST}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!psResp.ok) return;
    const ps = await psResp.json();
    const others = (ps?.models ?? []).map((m) => m.name).filter((name) => name && name !== keepModel);
    for (const other of others) {
      await fetch(`${OLLAMA_HOST}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: other, prompt: "", stream: false, keep_alive: 0 }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
    }
  } catch {
    // ignore pre-unload failures; the main load will still run
  }
}

async function syncSmartContextLocalModel(model) {
  try {
    await fetch(`${SMARTCONTEXT_URL}/_smartcontext/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ local_model: model }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Smart Context may be offline or an older build; fail gracefully
  }
  await pollSmartContextHealthNow();
}

export function startOllamaModel(rawModel, { unloadOthers = false, syncSmartContext = true } = {}) {
  const model = validateModelName(rawModel);
  if (isBusy("ollama")) {
    return { ok: false, busy: true, status: getLocalModelControlStatus() };
  }
  setOp("ollama", { state: "starting", model, error: null });

  (async () => {
    try {
      if (unloadOthers) await unloadOtherOllamaModels(model);
      const resp = await fetch(`${OLLAMA_HOST}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: "",
          stream: false,
          keep_alive: OLLAMA_LOAD_KEEP_ALIVE,
        }),
        signal: AbortSignal.timeout(180_000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(text.trim() || `Ollama HTTP ${resp.status}`);
      }
      if (syncSmartContext) {
        await syncSmartContextLocalModel(model);
      }
      setOp("ollama", { state: "idle", model, error: null });
    } catch (err) {
      setOp("ollama", { state: "error", model, error: String(err.message || err) });
    } finally {
      await pollOllamaNow();
    }
  })();

  return { ok: true, status: getLocalModelControlStatus() };
}

export function stopOllamaModel(rawModel) {
  const model = validateModelName(rawModel);
  if (isBusy("ollama")) {
    return { ok: false, busy: true, status: getLocalModelControlStatus() };
  }
  setOp("ollama", { state: "stopping", model, error: null });

  (async () => {
    try {
      const resp = await fetch(`${OLLAMA_HOST}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: "",
          stream: false,
          keep_alive: 0,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(text.trim() || `Ollama HTTP ${resp.status}`);
      }
      setOp("ollama", { state: "idle", model, error: null });
    } catch (err) {
      setOp("ollama", { state: "error", model, error: String(err.message || err) });
    } finally {
      await pollOllamaNow();
    }
  })();

  return { ok: true, status: getLocalModelControlStatus() };
}

function coderStopCommand() {
  return (
    `$pids = Get-NetTCPConnection -LocalPort ${CODER_PORT} -State Listen -ErrorAction SilentlyContinue | ` +
    `Select-Object -ExpandProperty OwningProcess -Unique; ` +
    `foreach ($p in $pids) { if ($p -gt 0) { ` +
    `$proc = Get-Process -Id $p -ErrorAction SilentlyContinue; ` +
    `if ($proc -and $proc.ProcessName -like '*llama-server*') { Stop-Process -Id $p -Force } } }`
  );
}

async function waitForCoderDown() {
  if (!CODER_SERVER_URL) return;
  for (let i = 0; i < 5; i++) {
    try {
      const resp = await fetch(`${CODER_SERVER_URL}/health`, { signal: AbortSignal.timeout(600) });
      if (!resp.ok) return;
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

export function startCoderServer(rawModel, { restart = false } = {}) {
  const validated = validateModelName(rawModel, "qwen3-coder-next:latest");
  const baseModel = validated.replace(/:latest$/, "");
  if (baseModel.includes(":")) {
    const err = new Error("CODER_START_SCRIPT only supports :latest model tags");
    err.statusCode = 400;
    throw err;
  }
  const fullModel = `${baseModel}:latest`;

  if (isBusy("coder")) {
    return { ok: false, busy: true, status: getLocalModelControlStatus() };
  }
  if (!CODER_SERVER_URL || !CODER_START_SCRIPT) {
    const error = "Set CODER_SERVER_URL and CODER_START_SCRIPT in dashboard/server/.env to enable CPU llama-server controls.";
    return { ok: false, missingScript: true, error, status: getLocalModelControlStatus() };
  }
  if (!CODER_START_SCRIPT.toLowerCase().endsWith(".ps1")) {
    const error = "Configured CODER_START_SCRIPT must be a .ps1 PowerShell script.";
    setOp("coder", { state: "error", model: fullModel, error });
    return { ok: false, missingScript: true, error, status: getLocalModelControlStatus() };
  }
  if (!fs.existsSync(CODER_START_SCRIPT)) {
    const error = "Configured CODER_START_SCRIPT does not exist on disk.";
    setOp("coder", { state: "error", model: fullModel, error });
    return { ok: false, missingScript: true, error, status: getLocalModelControlStatus() };
  }

  setOp("coder", { state: "starting", model: fullModel, error: null });

  (async () => {
    try {
      if (restart) {
        await execFileAsync("powershell.exe", ["-NoProfile", "-Command", coderStopCommand()], {
          timeout: 15_000,
          windowsHide: true,
        });
        await waitForCoderDown();
      }
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", CODER_START_SCRIPT, "-Model", baseModel],
        { timeout: 260_000, windowsHide: true },
      );
      setOp("coder", { state: "idle", model: fullModel, error: null });
    } catch (err) {
      const detail = (err.stderr || err.stdout || err.message || String(err)).trim();
      setOp("coder", { state: "error", model: fullModel, error: detail.slice(0, 300) });
    } finally {
      await pollOllamaNow();
    }
  })();

  return { ok: true, status: getLocalModelControlStatus() };
}

export function stopCoderServer() {
  if (isBusy("coder")) {
    return { ok: false, busy: true, status: getLocalModelControlStatus() };
  }
  if (!CODER_SERVER_URL || !CODER_PORT) {
    return {
      ok: false,
      error: "CODER_SERVER_URL is not configured.",
      status: getLocalModelControlStatus(),
    };
  }
  setOp("coder", { state: "stopping", error: null });

  (async () => {
    try {
      await execFileAsync("powershell.exe", ["-NoProfile", "-Command", coderStopCommand()], {
        timeout: 15_000,
        windowsHide: true,
      });
      await waitForCoderDown();
      setOp("coder", { state: "idle", error: null });
    } catch (err) {
      const detail = (err.stderr || err.stdout || err.message || String(err)).trim();
      setOp("coder", { state: "error", error: detail.slice(0, 300) });
    } finally {
      await pollOllamaNow();
    }
  })();

  return { ok: true, status: getLocalModelControlStatus() };
}
