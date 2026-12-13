import { PROVIDERS } from "./providers.js";

export const TIERS = [
  ...PROVIDERS.flatMap((p) => p.tiers),
  { key: "Other", color: "var(--tier-other)" },
];

const FAMILY_PALETTES = {
  fable: { order: 0, colors: ["var(--tier-fable)", "#d28bff", "#9333ea"] },
  opus: { order: 1, colors: ["var(--tier-opus)", "#fbbf24", "#ea580c"] },
  sonnet: { order: 2, colors: ["var(--tier-sonnet)", "#93c5fd", "#2563eb"] },
  haiku: { order: 3, colors: ["var(--tier-haiku)", "#fde047", "#ca8a04"] },
  codex: { order: 4, colors: ["var(--tier-gpt)", "#67e8f9", "#0891b2", "#22d3ee"] },
  antigravity: { order: 5, colors: ["var(--tier-antigravity)", "#fda4af", "#db2777", "#f472b6"] },
  deepseek: { order: 6, colors: ["var(--tier-deepseek)", "#7dd3fc", "#0284c7"] },
  ollama: { order: 7, colors: ["var(--tier-ollama)", "#86efac", "#16a34a", "#34d399"] },
  other: { order: 8, colors: ["var(--tier-other)", "#cbd5e1", "#64748b"] },
};

function cap(s) {
  return s ? s[0].toUpperCase() + s.slice(1).toLowerCase() : "";
}

export function formatModelLabel(rawModel, fallback = "Other") {
  const s = String(rawModel ?? "").trim();
  if (!s || s === "<synthetic>") return fallback;
  const clean = s.replace(/:latest$/i, "");

  const claudeTierFirst = clean.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[.-](\d+))?(?:-\d{8})?$/i);
  if (claudeTierFirst) {
    const [, tier, maj, min] = claudeTierFirst;
    return `${cap(tier)} ${min ? `${maj}.${min}` : maj}`;
  }

  const claudeVerFirst = clean.match(/^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable)(?:-\d{8})?$/i);
  if (claudeVerFirst) {
    const [, maj, min, tier] = claudeVerFirst;
    return `${cap(tier)} ${min ? `${maj}.${min}` : maj}`;
  }

  const gemini = clean.match(/^gemini-(\d+(?:\.\d+)?)-([a-z0-9]+)(?:-(tiered))?(?:-(?:low|medium|high|max|ultra))?$/i);
  if (gemini) {
    const [, ver, variant, tiered] = gemini;
    return `Gemini ${ver} ${cap(variant)}${tiered ? " (tiered)" : ""}`;
  }

  return clean;
}

function familyForModelLabel(label) {
  const m = String(label || "").toLowerCase();
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("fable")) return "fable";
  if (m.includes("opus")) return "opus";
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  if (/^gpt|^o\d|codex/.test(m)) return "codex";
  if (/^gemini|antigravity/.test(m)) return "antigravity";
  if (/gemma|qwen|llama|mistral|ollama|phi/.test(m)) return "ollama";
  return "other";
}

export function buildModelSeries(keys) {
  const unique = [...new Set([...(keys ?? [])].filter(Boolean))];
  unique.sort((a, b) => {
    const fa = FAMILY_PALETTES[familyForModelLabel(a)].order;
    const fb = FAMILY_PALETTES[familyForModelLabel(b)].order;
    if (fa !== fb) return fa - fb;
    return a.localeCompare(b, undefined, { numeric: true });
  });
  const familyCounts = new Map();
  return unique.map((key) => {
    const fam = familyForModelLabel(key);
    const idx = familyCounts.get(fam) ?? 0;
    familyCounts.set(fam, idx + 1);
    const colors = FAMILY_PALETTES[fam].colors;
    return { key, color: colors[idx % colors.length] };
  });
}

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
export function toShare(rows, mode, keys = null) {
  if (mode !== "share") return rows;
  const activeKeys = keys ?? TIERS.map((t) => t.key);
  return rows.map((row) => {
    const total = activeKeys.reduce((sum, k) => sum + (row[k] ?? 0), 0);
    if (!total) return row;
    const out = { ...row, _counts: {} };
    for (const k of activeKeys) {
      const raw = row[k];
      if (raw == null) continue;
      out._counts[k] = raw;
      out[k] = (raw / total) * 100;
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
