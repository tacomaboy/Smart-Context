import { countdown, meterColor } from "../../lib/format";

export function Meter({ label, percent, resetsAt, now, resetNotice, footnote }) {
  if (percent == null) return null;

  if (resetNotice && resetsAt && resetsAt <= now) {
    return (
      <div className="meter">
        <div className="meter-head">
          <span className="meter-label">{label}</span>
          <span className="meter-value muted">reset</span>
        </div>
        <div className="meter-track" />
        <div className="meter-foot muted">{resetNotice}</div>
      </div>
    );
  }

  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">{label}</span>
        <span className="meter-value" style={{ color: meterColor(clamped) }}>
          {Math.round(clamped)}%
        </span>
      </div>
      <div className="meter-track">
        <div className="meter-fill" style={{ width: `${clamped}%`, background: meterColor(clamped) }} />
      </div>
      <div className="meter-foot muted">{footnote ?? countdown(resetsAt, now) ?? "reset time unknown"}</div>
    </div>
  );
}
