import { useEffect, useState } from "react";
import { useEnsembleTuning } from "../../../hooks/useEnsembleTuning";

function parseList(str, fallback) {
  const parts = String(str ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : fallback;
}

export function EnsembleRulesPanel() {
  const { payload, loading, saving, saveTuning } = useEnsembleTuning();
  const tuning = payload?.tuning;

  const [codingEdit, setCodingEdit] = useState("");
  const [codingRev, setCodingRev] = useState("");
  const [reviewAgents, setReviewAgents] = useState("");
  const [writingAdv, setWritingAdv] = useState("");
  const [writingRev, setWritingRev] = useState("");

  useEffect(() => {
    if (!tuning?.profiles) return;
    setCodingEdit(tuning.profiles.coding.edit_order.join(", "));
    setCodingRev(tuning.profiles.coding.review_agents.join(", "));
    setReviewAgents(tuning.profiles.review.consult_agents.join(", "));
    setWritingAdv(tuning.profiles.writing.advisory_order.join(", "));
    setWritingRev(tuning.profiles.writing.review_agents.join(", "));
  }, [tuning]);

  if (loading && !tuning) return <p className="muted">Loading routing rules...</p>;
  if (!tuning) return <p className="muted">No tuning data available.</p>;

  const esc = tuning.escalation;

  function saveProfilePatch(patch) {
    saveTuning({ ...tuning, profiles: { ...tuning.profiles, ...patch } });
  }

  function saveEscPatch(patch) {
    saveTuning({ ...tuning, escalation: { ...esc, ...patch } });
  }

  return (
    <div className="tuning-rules-grid">
      <div className="tuning-section">
        <h3>Task Profile Biases</h3>

        <div className="tuning-profile-row">
          <div className="tuning-profile-label">
            <strong>Coding edits</strong>
            <span className="muted">Edit agent order &amp; code review providers</span>
          </div>
          <div className="tuning-profile-inputs">
            <label className="tuning-field">
              <span className="muted">Edit order</span>
              <input
                type="text"
                className="tuning-text-input"
                value={codingEdit}
                onChange={(e) => setCodingEdit(e.target.value)}
                onBlur={() =>
                  saveProfilePatch({
                    coding: { ...tuning.profiles.coding, edit_order: parseList(codingEdit, tuning.profiles.coding.edit_order) },
                  })
                }
              />
            </label>
            <label className="tuning-field">
              <span className="muted">Review agents</span>
              <input
                type="text"
                className="tuning-text-input"
                value={codingRev}
                onChange={(e) => setCodingRev(e.target.value)}
                onBlur={() =>
                  saveProfilePatch({
                    coding: { ...tuning.profiles.coding, review_agents: parseList(codingRev, tuning.profiles.coding.review_agents) },
                  })
                }
              />
            </label>
          </div>
        </div>

        <div className="tuning-profile-row">
          <div className="tuning-profile-label">
            <strong>Reviews &amp; Decisions</strong>
            <span className="muted">Multi-provider consult/council defaults</span>
          </div>
          <div className="tuning-profile-inputs">
            <label className="tuning-field">
              <span className="muted">Agents</span>
              <input
                type="text"
                className="tuning-text-input"
                value={reviewAgents}
                onChange={(e) => setReviewAgents(e.target.value)}
                onBlur={() =>
                  saveProfilePatch({
                    review: { ...tuning.profiles.review, consult_agents: parseList(reviewAgents, tuning.profiles.review.consult_agents) },
                  })
                }
              />
            </label>
            <label className="tuning-field tuning-field-narrow">
              <span className="muted">Council rounds</span>
              <select
                className="model-select"
                value={tuning.profiles.review.council_rounds}
                disabled={saving}
                onChange={(e) =>
                  saveProfilePatch({
                    review: { ...tuning.profiles.review, council_rounds: Number(e.target.value) },
                  })
                }
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
              </select>
            </label>
            <label className="tuning-field tuning-field-narrow">
              <span className="muted">Min providers</span>
              <select
                className="model-select"
                value={tuning.profiles.review.min_providers}
                disabled={saving}
                onChange={(e) =>
                  saveProfilePatch({
                    review: { ...tuning.profiles.review, min_providers: Number(e.target.value) },
                  })
                }
              >
                <option value={1}>1</option>
                <option value={2}>2</option>
                <option value={3}>3</option>
              </select>
            </label>
          </div>
        </div>

        <div className="tuning-profile-row">
          <div className="tuning-profile-label">
            <strong>Writing / Job Search</strong>
            <span className="muted">Second opinions &amp; tone/content review</span>
          </div>
          <div className="tuning-profile-inputs">
            <label className="tuning-field">
              <span className="muted">Advisory order</span>
              <input
                type="text"
                className="tuning-text-input"
                value={writingAdv}
                onChange={(e) => setWritingAdv(e.target.value)}
                onBlur={() =>
                  saveProfilePatch({
                    writing: { ...tuning.profiles.writing, advisory_order: parseList(writingAdv, tuning.profiles.writing.advisory_order) },
                  })
                }
              />
            </label>
            <label className="tuning-field">
              <span className="muted">Review agents</span>
              <input
                type="text"
                className="tuning-text-input"
                value={writingRev}
                onChange={(e) => setWritingRev(e.target.value)}
                onBlur={() =>
                  saveProfilePatch({
                    writing: { ...tuning.profiles.writing, review_agents: parseList(writingRev, tuning.profiles.writing.review_agents) },
                  })
                }
              />
            </label>
          </div>
        </div>
      </div>

      <div className="tuning-section">
        <h3>Escalation &amp; Classifier Rules</h3>

        <label className="tuning-toggle">
          <input
            type="checkbox"
            checked={esc.route_around_busy_local}
            disabled={saving}
            onChange={(e) => saveEscPatch({ route_around_busy_local: e.target.checked })}
          />
          <span>Route advice &amp; review calls to DeepSeek when the local slot is busy</span>
        </label>

        <label className="tuning-toggle">
          <input
            type="checkbox"
            checked={esc.escalate_on_local_failure}
            disabled={saving}
            onChange={(e) => saveEscPatch({ escalate_on_local_failure: e.target.checked })}
          />
          <span>Escalate past local-agent on failure or high-stakes complexity</span>
        </label>

        <label className="tuning-toggle">
          <input
            type="checkbox"
            checked={esc.use_local_classifier}
            disabled={saving}
            onChange={(e) => saveEscPatch({ use_local_classifier: e.target.checked })}
          />
          <span>Use local-chat structured JSON classifier in <code>route</code> when idle</span>
        </label>

        <div className="tuning-inline-row">
          <label className="tuning-field">
            <span className="muted">Classifier fallback (when local is busy/down)</span>
            <select
              className="model-select"
              value={esc.classifier_fallback}
              disabled={saving || !esc.use_local_classifier}
              onChange={(e) => saveEscPatch({ classifier_fallback: e.target.value })}
            >
              <option value="deterministic">Deterministic (default, free)</option>
              <option value="deploy">Deploy GLM-5.3-Flash (~$0.00003/call, credit)</option>
              <option value="deepseek">DeepSeek (~$0.0001/call)</option>
            </select>
          </label>

          <label className="tuning-field tuning-field-narrow">
            <span className="muted">Min acceptance %</span>
            <input
              type="number"
              min={0}
              max={100}
              className="calibration-input"
              value={esc.min_acceptance_pct}
              disabled={saving}
              onChange={(e) => saveEscPatch({ min_acceptance_pct: Number(e.target.value) })}
            />
          </label>

          <label className="tuning-field tuning-field-narrow">
            <span className="muted">Min judged</span>
            <input
              type="number"
              min={1}
              max={100}
              className="calibration-input"
              value={esc.min_samples}
              disabled={saving}
              onChange={(e) => saveEscPatch({ min_samples: Number(e.target.value) })}
            />
          </label>

          <label className="tuning-field tuning-field-narrow">
            <span className="muted">Window (days)</span>
            <input
              type="number"
              min={1}
              max={365}
              className="calibration-input"
              value={esc.stats_window_days}
              disabled={saving}
              onChange={(e) => saveEscPatch({ stats_window_days: Number(e.target.value) })}
            />
          </label>

          <label className="tuning-field tuning-field-narrow">
            <span className="muted">Classifier timeout (ms)</span>
            <input
              type="number"
              min={500}
              max={60000}
              step={500}
              className="calibration-input"
              value={esc.classifier_timeout_ms}
              disabled={saving}
              onChange={(e) => saveEscPatch({ classifier_timeout_ms: Number(e.target.value) })}
            />
          </label>
        </div>
      </div>
    </div>
  );
}
