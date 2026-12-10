import { PROVIDERS } from "./providers.js";

export const TIERS = [
  ...PROVIDERS.flatMap((p) => p.tiers),
  { key: "Other", color: "var(--tier-other)" },
];

export function tierForClaudeModel(model) {
  const m = (model || "").toLowerCase();
  if (m.includes("deepseek")) return "DeepSeek";
  if (m.includes("opus")) return "Opus";
  if (m.includes("fable")) return "Fable";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  return "Other";
}

export function tierForCodexModel() {
  return "Codex";
}

export function tierForAntigravityModel() {
  return "Antigravity";
}

export function tierForDeepSeekModel() {
  return "DeepSeek";
}

// Normalizes each bucket to 100% so the delegation ratio stays readable.
// Raw counts are kept under `_counts` for the tooltip, since a percentage on
// its own hides whether a bucket held 2 turns or 200.
export function toShare(rows, mode) {
  if (mode !== "share") return rows;
  return rows.map((row) => {
    const total = TIERS.reduce((sum, t) => sum + (row[t.key] ?? 0), 0);
    if (!total) return row;
    const out = { ...row, _counts: {} };
    for (const t of TIERS) {
      const raw = row[t.key];
      if (raw == null) continue;
      out._counts[t.key] = raw;
      out[t.key] = (raw / total) * 100;
    }
    return out;
  });
}

export function shareTooltip(mode) {
  if (mode !== "share") return undefined;
  return (value, name, props) => {
    const raw = props?.payload?._counts?.[name];
    const pct = `${Number(value).toFixed(1)}%`;
    return raw == null ? pct : `${pct} (${raw})`;
  };
}
