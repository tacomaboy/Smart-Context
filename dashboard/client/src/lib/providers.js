import { antigravityModelWeight } from "./burndown.js";

export function claudeModelWeight(model) {
  const m = (model || "").toLowerCase();
  if (m.includes("opus") || m.includes("fable")) return 5;
  if (m.includes("haiku")) return 0.25;
  return 1;
}

export const PROVIDERS = Object.freeze([
  {
    id: "claude",
    label: "Claude",
    tierKey: "Sonnet",
    color: "var(--tier-sonnet)",
    usageEndpoint: "/dashboard-api/claude-code-usage",
    wsChannel: "claude-code-usage",
    tiers: [
      { key: "Fable", color: "var(--tier-fable)" },
      { key: "Opus", color: "var(--tier-opus)" },
      { key: "Sonnet", color: "var(--tier-sonnet)" },
      { key: "Haiku", color: "var(--tier-haiku)" },
    ],
    matchRecord(r) {
      return r?.provider === "claude";
    },
    matchModel(m) {
      return /claude|opus|sonnet|haiku|fable/i.test(m);
    },
    savedWeight(r, trimmed) {
      return claudeModelWeight(r.model) * trimmed * (r.outcome === "replayed" ? 0.1 : 1.25);
    },
    actualWeight(r) {
      return (
        claudeModelWeight(r.model) *
        ((r.inputTokens ?? 0) +
          (r.outputTokens ?? 0) * 5 +
          (r.cacheWriteTokens ?? 0) * 1.25 +
          (r.cacheReadTokens ?? 0) * 0.1)
      );
    },
  },
  {
    id: "codex",
    label: "Codex",
    tierKey: "Codex",
    color: "var(--tier-gpt)",
    usageEndpoint: "/dashboard-api/codex-usage",
    wsChannel: "codex-usage",
    tiers: [{ key: "Codex", color: "var(--tier-gpt)" }],
    matchRecord(r) {
      return r?.provider === "codex" || /^gpt|^o\d|codex/i.test(r?.model || "");
    },
    matchModel(m) {
      return /^gpt|^o\d|codex/i.test(m);
    },
    savedWeight(r, trimmed) {
      return trimmed * (r.outcome === "replayed" ? 0.1 : 1.0);
    },
    actualWeight(r) {
      return (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) * 0.1 + (r.outputTokens ?? 0) * 5;
    },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    tierKey: "Antigravity",
    color: "var(--tier-antigravity)",
    usageEndpoint: "/dashboard-api/antigravity-usage",
    wsChannel: "antigravity-usage",
    tiers: [{ key: "Antigravity", color: "var(--tier-antigravity)" }],
    matchRecord(r) {
      return r?.provider === "antigravity" || /^gemini|antigravity/i.test(r?.model || "");
    },
    matchModel(m) {
      return /^gemini|antigravity/i.test(m);
    },
    savedWeight(r, trimmed) {
      return antigravityModelWeight(r.model) * trimmed * (r.outcome === "replayed" ? 0.1 : 1.0);
    },
    actualWeight(r) {
      return (
        antigravityModelWeight(r.model) *
        ((r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) * 0.1 + (r.outputTokens ?? 0) * 5)
      );
    },
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    tierKey: "DeepSeek",
    color: "var(--tier-deepseek)",
    usageEndpoint: "/dashboard-api/deepseek-usage",
    wsChannel: "deepseek-usage",
    tiers: [{ key: "DeepSeek", color: "var(--tier-deepseek)" }],
    matchRecord(r) {
      return r?.provider === "deepseek" || /^deepseek/i.test(r?.model || "");
    },
    matchModel(m) {
      return /^deepseek/i.test(m);
    },
    savedWeight(r, trimmed) {
      return trimmed * (r.outcome === "replayed" ? 0.1 : 1.0);
    },
    actualWeight(r) {
      return (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) * 0.1 + (r.outputTokens ?? 0) * 4;
    },
  },
  {
    id: "ollama",
    label: "Ollama",
    tierKey: "Ollama",
    color: "var(--tier-ollama)",
    usageEndpoint: "/dashboard-api/ollama-requests",
    wsChannel: "ollama-request",
    tiers: [{ key: "Ollama", color: "var(--tier-ollama)" }],
    matchRecord(r) {
      return r?.provider === "ollama";
    },
    matchModel() {
      return false;
    },
    savedWeight() {
      return 0;
    },
    actualWeight() {
      return 0;
    },
  },
]);

export const PROVIDERS_BY_ID = Object.fromEntries(PROVIDERS.map((p) => [p.id, p]));
export const HEADER_BRAND_LABELS = PROVIDERS.map((p) => p.label);

export function detectProvider(record) {
  if (record?.provider && PROVIDERS_BY_ID[record.provider]) {
    return record.provider;
  }
  const model = record?.model || "";
  for (const p of PROVIDERS) {
    if (p.id === "claude") continue;
    if (p.matchRecord?.(record) || (model && p.matchModel?.(model))) {
      return p.id;
    }
  }
  return "claude";
}

export function savedCostWeight(record, trimmed) {
  const provider = PROVIDERS_BY_ID[detectProvider(record)];
  return provider ? provider.savedWeight(record, trimmed) : 0;
}

export function actualCostWeight(record) {
  const provider = PROVIDERS_BY_ID[detectProvider(record)];
  return provider ? provider.actualWeight(record) : 0;
}
