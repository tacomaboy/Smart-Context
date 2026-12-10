import { useEffect, useMemo, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { subscribe } from "../../../lib/wsClient";
import { ChartBox } from "../../shared/ChartBox";

function gpuColor(pct) {
  if (pct >= 95) return "var(--good)";
  if (pct >= 50) return "var(--warn)";
  return "var(--bad)";
}

function formatBytes(bytes) {
  if (!bytes) return "0 GB";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function formatModelOption(m) {
  if (!m.size) return m.name;
  return `${m.name} (${(m.size / 1024 ** 3).toFixed(1)} GB)`;
}

const ROLE_LABEL = {
  "smart-context": "Smart Context trimming",
  coding: "Coding agents (ollama-coder)",
  ollama: "Ollama",
};

function ModelCard({
  m,
  lastCall,
  opState,
  ollamaReachable,
  coderCanStart,
  selectableModels,
  selectedModel,
  onSelectModel,
  onAction,
}) {
  const isCoder = m.source === "llama-server";
  const isLoaded = m.loaded !== false && m.reachable;
  const isBusy = opState?.state === "starting" || opState?.state === "stopping";
  const actionError = opState?.state === "error" ? opState.error : null;
  const hasSelector = Array.isArray(selectableModels) && selectableModels.length > 0;
  const effectiveSelected = selectedModel || m.name;
  const isDifferentSelection = hasSelector && effectiveSelected && effectiveSelected !== m.name;

  return (
    <div className="model-card">
      <div className="model-card-head">
        <div className="model-card-title">
          {m.name}
          <span className="muted"> &middot; {ROLE_LABEL[m.role] ?? m.role}</span>
        </div>

        <div className="model-card-controls">
          {hasSelector && (
            <select
              className="model-select"
              aria-label={`Select model for ${isCoder ? "CPU coding server" : "Ollama"}`}
              value={effectiveSelected}
              disabled={isBusy}
              onChange={(e) => onSelectModel(e.target.value)}
            >
              {selectableModels.map((opt) => (
                <option key={opt.name} value={opt.name}>
                  {formatModelOption(opt)}
                </option>
              ))}
            </select>
          )}

          {isCoder ? (
            isLoaded ? (
              <>
                {isDifferentSelection && (
                  <button
                    type="button"
                    className="model-ctrl-btn start"
                    disabled={isBusy || !coderCanStart}
                    title={!coderCanStart ? "Set CODER_START_SCRIPT in dashboard/server/.env" : undefined}
                    onClick={() => onAction("switch-coder", effectiveSelected)}
                  >
                    {opState?.state === "starting" ? "Switching..." : "Switch"}
                  </button>
                )}
                <button
                  type="button"
                  className="model-ctrl-btn stop"
                  disabled={isBusy}
                  onClick={() => onAction("stop-coder", m.name)}
                >
                  {opState?.state === "stopping" ? "Stopping..." : "Stop"}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="model-ctrl-btn start"
                disabled={isBusy || !coderCanStart}
                title={!coderCanStart ? "Set CODER_START_SCRIPT in dashboard/server/.env" : undefined}
                onClick={() => onAction("start-coder", effectiveSelected)}
              >
                {opState?.state === "starting" ? "Starting..." : "Start"}
              </button>
            )
          ) : isLoaded ? (
            <>
              {isDifferentSelection && (
                <button
                  type="button"
                  className="model-ctrl-btn start"
                  disabled={isBusy || !ollamaReachable}
                  onClick={() => onAction("switch-ollama", effectiveSelected)}
                >
                  {opState?.state === "starting" ? "Switching..." : "Switch"}
                </button>
              )}
              <button
                type="button"
                className="model-ctrl-btn stop"
                disabled={isBusy}
                onClick={() => onAction("stop-ollama", m.name)}
              >
                {opState?.state === "stopping" ? "Unloading..." : "Unload"}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="model-ctrl-btn start"
              disabled={isBusy || !ollamaReachable}
              onClick={() => onAction("start-ollama", effectiveSelected)}
            >
              {opState?.state === "starting" ? "Loading..." : "Load"}
            </button>
          )}
        </div>
      </div>

      {isCoder && !m.reachable && (
        <div className="model-card-meta muted">
          Stopped (CPU llama-server on port 11436). Pick a model and click Start to launch.
        </div>
      )}

      {!isCoder && !isLoaded && (
        <div className="model-card-meta muted">
          {ollamaReachable
            ? "Not loaded (VRAM free — Smart Context loads on demand, or pick a model and click Load)."
            : "Ollama daemon unreachable."}
        </div>
      )}

      {isLoaded && (
        <>
          {m.cpuByDesign ? (
            <div className="model-card-meta">
              CPU only, from system RAM (by design) &middot; {formatBytes(m.sizeTotal)}
            </div>
          ) : (
            <>
              <div className="gpu-bar-track">
                <div className="gpu-bar-fill" style={{ width: `${m.gpuPercent}%`, background: gpuColor(m.gpuPercent) }} />
              </div>
              <div className="model-card-meta">
                {m.gpuPercent}% GPU &middot; {formatBytes(m.sizeVram)} / {formatBytes(m.sizeTotal)}
                {m.gpuPercent < 95 && <span className="bad"> (spilled to CPU -- slower)</span>}
              </div>
            </>
          )}
          <div className="model-card-meta">
            {m.busy === true && <span className="good">working now &middot; </span>}
            {m.busy === false && <span className="muted">idle &middot; </span>}
            {m.contextLength ? `context ${m.contextLength}` : ""}
            {lastCall?.tokensPerSecond
              ? ` · last call ${lastCall.tokensPerSecond.toFixed(1)} tok/s (${new Date(lastCall.ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})`
              : ""}
          </div>
        </>
      )}

      {actionError && <div className="model-card-meta bad">{actionError}</div>}
    </div>
  );
}

export function OllamaPerfPanel() {
  const snapshots = useLiveSeries("/dashboard-api/ollama-perf", "ollama-perf", 300);
  const requests = useLiveSeries("/dashboard-api/ollama-requests", "ollama-request", 500);
  const [controlStatus, setControlStatus] = useState(null);
  const [installedModels, setInstalledModels] = useState([]);
  const [selectedOllamaModel, setSelectedOllamaModel] = useState(null);
  const [selectedCoderModel, setSelectedCoderModel] = useState(null);
  const [localError, setLocalError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/local-models/status")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data) setControlStatus(data);
      })
      .catch(() => {});
    const unsubscribe = subscribe("local-model-control", (data) => {
      if (data) {
        setLocalError(null);
        setControlStatus(data);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const latest = snapshots[snapshots.length - 1];
  const ollamaReachable = !!latest?.reachable;

  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/local-models/installed")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.ok && Array.isArray(data.models)) {
          setInstalledModels(data.models);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ollamaReachable]);

  const lastCallByModel = useMemo(() => {
    const out = {};
    for (const r of requests) {
      if (!r.model) continue;
      if (!out[r.model] || r.ts > out[r.model].ts) out[r.model] = r;
    }
    return out;
  }, [requests]);

  const chartData = snapshots
    .filter((s) => s.reachable && s.models?.length)
    .map((s) => ({
      time: new Date(s.ts).toLocaleTimeString(),
      gpuPercent: s.models[0]?.gpuPercent ?? 0,
    }));

  const smartContextModel = latest?.smartContextModel || controlStatus?.smartContextModel || "gemma4:12b";
  const loadedOllama = useMemo(
    () => (latest?.reachable ? (latest.models ?? []) : []),
    [latest],
  );

  const ollamaOptions = useMemo(() => {
    const map = new Map();
    for (const m of installedModels) map.set(m.name, m);
    if (!map.has(smartContextModel)) map.set(smartContextModel, { name: smartContextModel, size: 0 });
    for (const m of loadedOllama) {
      if (!map.has(m.name)) map.set(m.name, { name: m.name, size: m.sizeTotal ?? 0 });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [installedModels, loadedOllama, smartContextModel]);

  const coderOptions = useMemo(() => {
    const map = new Map();
    for (const m of installedModels) {
      if (m.name.endsWith(":latest")) map.set(m.name, m);
    }
    const fallbackName = "qwen3-coder-next:latest";
    if (!map.has(fallbackName)) map.set(fallbackName, { name: fallbackName, size: 0 });
    if (latest?.coder?.reachable && latest.coder.name && !map.has(latest.coder.name)) {
      map.set(latest.coder.name, { name: latest.coder.name, size: latest.coder.sizeTotal ?? 0 });
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [installedModels, latest?.coder]);

  const cards = [];
  if (latest) {
    if (loadedOllama.length > 0) {
      cards.push(...loadedOllama);
    } else {
      cards.push({
        name: smartContextModel,
        role: "smart-context",
        source: "ollama",
        reachable: !!latest.reachable,
        loaded: false,
      });
    }
    if (latest.coder) cards.push(latest.coder);
  }

  const primaryOllamaCardName = cards.find((c) => c.source === "ollama")?.name;
  const activeOllamaSelection = selectedOllamaModel ?? primaryOllamaCardName ?? smartContextModel;
  const defaultCoderName = latest?.coder?.reachable ? latest.coder.name : "qwen3-coder-next:latest";
  const activeCoderSelection = selectedCoderModel ?? defaultCoderName;

  async function handleModelAction(action, modelName) {
    setLocalError(null);
    let url;
    let body;
    if (action === "start-ollama") {
      url = "/dashboard-api/local-models/ollama/start";
      body = { model: modelName, syncSmartContext: true };
    } else if (action === "switch-ollama") {
      url = "/dashboard-api/local-models/ollama/start";
      body = { model: modelName, unloadOthers: true, syncSmartContext: true };
    } else if (action === "stop-ollama") {
      url = "/dashboard-api/local-models/ollama/stop";
      body = { model: modelName };
    } else if (action === "start-coder") {
      url = "/dashboard-api/local-models/coder/start";
      body = { model: modelName };
    } else if (action === "switch-coder") {
      url = "/dashboard-api/local-models/coder/start";
      body = { model: modelName, restart: true };
    } else if (action === "stop-coder") {
      url = "/dashboard-api/local-models/coder/stop";
    } else {
      return;
    }

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await res.json().catch(() => null);
      if (json?.status) setControlStatus(json.status);
      if (!res.ok) {
        setLocalError(json?.error || `HTTP ${res.status}`);
      } else if (action === "start-ollama" || action === "switch-ollama") {
        setSelectedOllamaModel(null);
      } else if (action === "start-coder" || action === "switch-coder") {
        setSelectedCoderModel(null);
      }
    } catch (err) {
      setLocalError(String(err.message || err));
    }
  }

  function opForCard(m) {
    if (m.source === "llama-server") return controlStatus?.ops?.coder;
    const op = controlStatus?.ops?.ollama;
    if (!op) return null;
    if (!op.model || op.model === m.name || m.name === primaryOllamaCardName) return op;
    return null;
  }

  return (
    <>
      {!latest && <p className="muted">Waiting for first poll...</p>}
      {latest && !latest.reachable && <p className="bad">Ollama unreachable: {latest.error}</p>}
      {localError && <p className="bad">{localError}</p>}
      {cards.length > 0 && (
        <div className="model-cards">
          {cards.map((m) => {
            const isPrimaryOllama = m.source === "ollama" && m.name === primaryOllamaCardName;
            const isCoder = m.source === "llama-server";
            const baseName = m.name ? m.name.replace(/:latest$/, "") : "";
            const lastCall =
              (m.name &&
                (lastCallByModel[m.name] ??
                  lastCallByModel[baseName] ??
                  lastCallByModel[`${baseName}:latest`])) ||
              null;
            return (
              <ModelCard
                key={`${m.source}:${m.name}`}
                m={m}
                lastCall={lastCall}
                opState={opForCard(m)}
                ollamaReachable={!!latest?.reachable}
                coderCanStart={!!controlStatus?.coderStartScriptConfigured}
                selectableModels={isCoder ? coderOptions : isPrimaryOllama ? ollamaOptions : null}
                selectedModel={isCoder ? activeCoderSelection : isPrimaryOllama ? activeOllamaSelection : m.name}
                onSelectModel={isCoder ? setSelectedCoderModel : setSelectedOllamaModel}
                onAction={handleModelAction}
              />
            );
          })}
        </div>
      )}
      {chartData.length > 1 && (
        <>
          <div className="muted" style={{ marginBottom: 6 }}>
            GPU share of the Ollama model over time
          </div>
          <ChartBox height={160}>
            <LineChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="time" hide />
              <YAxis domain={[0, 100]} width={36} />
              <Tooltip />
              <Line type="monotone" dataKey="gpuPercent" stroke="var(--accent)" dot={false} isAnimationActive={false} />
            </LineChart>
          </ChartBox>
        </>
      )}
    </>
  );
}
