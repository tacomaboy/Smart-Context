import { useEffect, useState } from "react";
import { useEnsembleTuning } from "../../../hooks/useEnsembleTuning";

const PRESET_INFO = [
  { id: "savings", label: "Savings", hint: "Local-agent + DeepSeek first; escalate only on failure" },
  { id: "balanced", label: "Balanced", hint: "Routine on local, tricky edits on Codex/Claude, 2-provider reviews" },
  { id: "quality", label: "Quality", hint: "Codex/Claude directly + 3-provider council & reviews" },
];

export function EnsemblePresetPanel() {
  const { payload, loading, saving, error, saveTuning, applyPreset } = useEnsembleTuning();
  const [draftBias, setDraftBias] = useState(null);
  const [showPreview, setShowPreview] = useState(false);

  const tuning = payload?.tuning;
  const serverBias = tuning?.quality_bias ?? 50;

  useEffect(() => {
    setDraftBias(null);
  }, [serverBias, tuning?.preset]);

  if (loading && !tuning) {
    return <p className="muted">Loading tuning settings...</p>;
  }
  if (!tuning) {
    return <p className="bad">Could not load tuning settings{error ? `: ${error}` : ""}.</p>;
  }

  const displayBias = draftBias ?? serverBias;
  const orchestrators = (payload?.agents ?? []).filter((a) => a.hostsMcp);
  const sysDefault = payload?.status?.defaultOrchestrator ?? "claude";

  function commitBias(nextBias) {
    setDraftBias(null);
    if (nextBias === serverBias && tuning.preset === "custom") return;
    saveTuning({ ...tuning, preset: "custom", quality_bias: nextBias });
  }

  return (
    <div className="tuning-panel">
      <div className="tuning-preset-row" role="group" aria-label="Routing preset">
        {PRESET_INFO.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`tuning-preset-btn ${tuning.preset === p.id ? "active" : ""}`}
            disabled={saving}
            title={p.hint}
            onClick={() => applyPreset(p.id)}
          >
            <span className="tuning-preset-name">{p.label}</span>
            <span className="tuning-preset-hint">{p.hint}</span>
          </button>
        ))}
      </div>

      <div className="tuning-slider-block">
        <div className="tuning-slider-labels">
          <span>Cost Savings (0)</span>
          <strong>
            {tuning.preset === "custom" ? "Custom" : tuning.preset} &middot; {displayBias}/100
          </strong>
          <span>Max Quality (100)</span>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          value={displayBias}
          className="tuning-slider"
          aria-label="Quality vs Cost Savings dial"
          onChange={(e) => setDraftBias(Number(e.target.value))}
          onMouseUp={(e) => commitBias(Number(e.currentTarget.value))}
          onTouchEnd={(e) => commitBias(Number(e.currentTarget.value))}
          onKeyUp={(e) => commitBias(Number(e.currentTarget.value))}
        />
      </div>

      <div className="tuning-inline-row">
        <label className="tuning-field">
          <span className="muted">Default orchestrator</span>
          <select
            className="model-select"
            value={tuning.default_orchestrator ?? ""}
            disabled={saving}
            onChange={(e) => saveTuning({ ...tuning, default_orchestrator: e.target.value || null })}
          >
            <option value="">Config default ({sysDefault})</option>
            {orchestrators.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id}
              </option>
            ))}
          </select>
        </label>

        <label className="tuning-field">
          <span className="muted">DeepSeek model</span>
          <select
            className="model-select"
            value={tuning.deepseek_model ?? "auto"}
            disabled={saving}
            onChange={(e) => saveTuning({ ...tuning, deepseek_model: e.target.value })}
          >
            <option value="auto">Auto (Pro for Balanced/Quality &amp; reviews, Flash for Savings)</option>
            <option value="deepseek-v4-pro">Always Pro (deepseek-v4-pro)</option>
            <option value="deepseek-flash">Always Flash (deepseek-flash)</option>
          </select>
        </label>

        <button
          type="button"
          className="panel-action-btn"
          onClick={() => setShowPreview((v) => !v)}
        >
          {showPreview ? "Hide guide policy" : "Preview guide policy"}
        </button>
      </div>

      {error && <p className="bad tuning-error">{error}</p>}

      {showPreview && (
        <pre className="tuning-guide-preview">{payload?.guidePreview ?? ""}</pre>
      )}
    </div>
  );
}
