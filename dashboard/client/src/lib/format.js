export function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
}

export function formatCount(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(Math.round(n));
}

export function countdown(resetsAt, now) {
  if (!resetsAt) return null;
  const ms = resetsAt - now;
  if (ms <= 0) return "resetting";
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  if (hours >= 24) return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes}m`;
  return `resets in ${minutes}m`;
}

export function meterColor(percent) {
  if (percent >= 90) return "var(--bad)";
  if (percent >= 70) return "var(--warn)";
  return "var(--good)";
}
