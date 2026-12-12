import { useState } from "react";
import { useEnsembleTuning } from "../../../hooks/useEnsembleTuning";

function formatUsd(n) {
  if (!n) return "$0";
  return `$${n.toFixed(n < 0.01 ? 4 : 2)}`;
}

function toLocalInputValue(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function summarizeAgentStats(stats, agentId) {
  const rows = (stats ?? []).filter((r) => r.agent === agentId);
  if (!rows.length) return null;
  let calls = 0;
  let doneWeighted = 0;
  let judged = 0;
  let accWeighted = 0;
  let cost = 0;
  const durations = [];
  for (const r of rows) {
    calls += r.calls ?? 0;
    doneWeighted += ((r.done_pct ?? 0) / 100) * (r.calls ?? 0);
    if (r.judged > 0 && r.accepted_pct != null) {
      judged += r.judged;
      accWeighted += (r.accepted_pct / 100) * r.judged;
    }
    cost += r.cost_usd ?? 0;
    if (r.median_duration_ms != null) durations.push(r.median_duration_ms);
  }
  return {
    calls,
    donePct: calls ? Math.round((doneWeighted / calls) * 100) : null,
    accPct: judged ? Math.round((accWeighted / judged) * 100) : null,
    judged,
    medianMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
    cost,
  };
}

export function EnsembleAgentsPanel() {
  const { payload, loading, saving, setAgentCooldown } = useEnsembleTuning();
  const [notes, setNotes] = useState({});
  const [customDates, setCustomDates] = useState({});

  const tuning = payload?.tuning;
  if (loading && !tuning) return <p className="muted">Loading agent availability...</p>;
  if (!tuning) return <p className="muted">No tuning data available.</p>;

  const agents = payload?.agents ?? [];
  const status = payload?.status ?? {};
  const stats = payload?.stats ?? [];

  function setCooldownHours(agentId, hours) {
    const until = new Date(Date.now() + hours * 3600_000).toISOString();
    setAgentCooldown(agentId, { enabled: true, disabled_until: until, note: notes[agentId] ?? tuning.agents?.[agentId]?.note ?? "" });
  }

  return (
    <div className="tuning-agents-list">
      <div className="tuning-slot-bar">
        <span className="muted">
          Local slot (<code>127.0.0.1:11436</code>):{" "}
          <strong className={status.localSlotBusy ? "warn-text" : "good"}>
            {status.localSlotBusy ? "Busy" : "Idle"}
          </strong>
          {" · "}
          Server:{" "}
          <strong className={status.coderHealthy ? "good" : "muted"}>
            {status.coderHealthy ? "Healthy" : "Down"}
          </strong>
        </span>
      </div>

      {agents.map((a) => {
        const cfg = tuning.agents?.[a.id] ?? { enabled: true, disabled_until: null, note: "" };
        const avail = status.availability?.[a.id] ?? { available: true, reason: "enabled" };
        const st = summarizeAgentStats(stats, a.id);
        const noteVal = notes[a.id] ?? cfg.note ?? "";
        const dateVal = customDates[a.id] ?? toLocalInputValue(cfg.disabled_until);

        let badgeClass = "good";
        let badgeText = "Available";
        if (!avail.available) {
          badgeClass = avail.reason === "cooldown" ? "warn" : "bad";
          badgeText = avail.reason === "cooldown" && avail.disabledUntil
            ? `Cooldown until ${new Date(avail.disabledUntil).toLocaleString()}`
            : "Disabled";
        } else if (a.group === "local" && status.localSlotBusy) {
          badgeClass = "warn";
          badgeText = "Local busy";
        }

        return (
          <div key={a.id} className="model-card tuning-agent-card">
            <div className="model-card-head">
              <div className="tuning-agent-title">
                <strong>{a.id}</strong>
                <span className="tuning-kind-pill">{a.kind}</span>
                {a.model && <span className="muted">{a.model}</span>}
              </div>
              <div className="model-card-controls">
                <span className={`tuning-status-pill ${badgeClass}`}>{badgeText}</span>
                <button
                  type="button"
                  className={`model-ctrl-btn ${cfg.enabled ? "stop" : "start"}`}
                  disabled={saving}
                  onClick={() =>
                    setAgentCooldown(a.id, {
                      enabled: !cfg.enabled,
                      disabled_until: cfg.enabled ? cfg.disabled_until : null,
                    })
                  }
                >
                  {cfg.enabled ? "Disable" : "Enable"}
                </button>
              </div>
            </div>

            <div className="tuning-cooldown-row">
              <button type="button" className="panel-action-btn" disabled={saving} onClick={() => setCooldownHours(a.id, 2)}>
                +2h
              </button>
              <button type="button" className="panel-action-btn" disabled={saving} onClick={() => setCooldownHours(a.id, 5)}>
                +5h
              </button>
              <button type="button" className="panel-action-btn" disabled={saving} onClick={() => setCooldownHours(a.id, 24)}>
                +24h
              </button>
              <input
                type="datetime-local"
                className="tuning-dt-input"
                value={dateVal}
                onChange={(e) => setCustomDates((prev) => ({ ...prev, [a.id]: e.target.value }))}
              />
              <button
                type="button"
                className="panel-action-btn"
                disabled={saving || !dateVal}
                onClick={() => {
                  const ms = Date.parse(dateVal);
                  if (Number.isFinite(ms)) {
                    setAgentCooldown(a.id, { enabled: true, disabled_until: new Date(ms).toISOString(), note: noteVal });
                  }
                }}
              >
                Set
              </button>
              {(cfg.disabled_until || !cfg.enabled) && (
                <button
                  type="button"
                  className="panel-action-btn"
                  disabled={saving}
                  onClick={() => setAgentCooldown(a.id, { enabled: true, disabled_until: null, note: "" })}
                >
                  Clear
                </button>
              )}
              <input
                type="text"
                className="tuning-note-input"
                placeholder="Reason (e.g. out of tokens)"
                value={noteVal}
                onChange={(e) => setNotes((prev) => ({ ...prev, [a.id]: e.target.value }))}
                onBlur={() => {
                  if (noteVal !== (cfg.note ?? "")) {
                    setAgentCooldown(a.id, { note: noteVal });
                  }
                }}
              />
            </div>

            {st && (
              <div className="model-card-meta">
                {st.calls} calls &middot; {st.donePct}% done
                {st.accPct != null ? ` · ${st.accPct}% accepted (${st.judged} judged)` : ""}
                {st.medianMs != null ? ` · median ${(st.medianMs / 1000).toFixed(1)}s` : ""}
                {st.cost > 0 ? ` · ${formatUsd(st.cost)}` : ""}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
