export const TIERS = [
  { key: "Fable", color: "var(--tier-fable)" },
  { key: "Opus", color: "var(--tier-opus)" },
  { key: "Sonnet", color: "var(--tier-sonnet)" },
  { key: "Haiku", color: "var(--tier-haiku)" },
  { key: "Codex", color: "var(--tier-gpt)" },
  { key: "Antigravity", color: "var(--tier-antigravity)" },
  { key: "Ollama", color: "var(--tier-ollama)" },
  { key: "Other", color: "var(--tier-other)" },
];

export function tierForClaudeModel(model) {
  const m = (model || "").toLowerCase();
  if (m.includes("opus")) return "Opus";
  if (m.includes("fable")) return "Fable";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  return "Other";
}

// Codex runs several models (gpt-5.6-terra, gpt-6-astra, codex-auto-review),
// but they all bill against the same ChatGPT plan quota, so they collapse into
// one tier -- the point of the combined charts is vendor/tool share, not a
// breakdown within one vendor. Per-model detail stays in the Codex panel.
export function tierForCodexModel() {
  return "Codex";
}

// Antigravity similarly collapses into one tier in combined charts, with the
// per-model breakdown shown in the Antigravity Session Usage panel.
export function tierForAntigravityModel() {
  return "Antigravity";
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
