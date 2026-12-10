export const SERVER_PROVIDERS = Object.freeze([
  {
    id: "claude",
    label: "Claude",
    usageSeries: "claude-code-usage",
    wsEvent: "claude-code-usage",
    rateLimitSeries: "claude-plan-limits",
    modelPatterns: [/claude|opus|sonnet|haiku|fable/i],
  },
  {
    id: "codex",
    label: "Codex",
    usageSeries: "codex-usage",
    wsEvent: "codex-usage",
    rateLimitSeries: "codex-rate-limits",
    modelPatterns: [/^gpt|^o\d|codex/i],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    usageSeries: "antigravity-usage",
    wsEvent: "antigravity-usage",
    rateLimitSeries: "antigravity-rate-limits",
    modelPatterns: [/^gemini|antigravity/i],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    usageSeries: "deepseek-usage",
    wsEvent: "deepseek-usage",
    rateLimitSeries: "deepseek-balance",
    modelPatterns: [/^deepseek/i],
  },
  {
    id: "ollama",
    label: "Ollama",
    usageSeries: "ollama-requests",
    wsEvent: "ollama-request",
    rateLimitSeries: null,
    modelPatterns: [],
  },
]);

export function isDeepSeekModel(model) {
  return /^deepseek/i.test(String(model || "").trim());
}

export function detectProvider({ model = "", note = "", provider = "" } = {}) {
  const noteStr = String(note || "").trim();
  const explicit = String(provider || "").trim().toLowerCase();
  if (explicit && SERVER_PROVIDERS.some((p) => p.id === explicit)) {
    return explicit;
  }

  const noteHead = noteStr.split("|")[0].trim().toLowerCase();
  if (noteHead && SERVER_PROVIDERS.some((p) => p.id === noteHead)) {
    return noteHead;
  }

  const m = String(model || "").trim();
  for (const p of SERVER_PROVIDERS) {
    if (p.modelPatterns.some((rx) => rx.test(m))) return p.id;
  }
  return "claude";
}

export function listProviders() {
  return SERVER_PROVIDERS.map(({ id, label, usageSeries, wsEvent, rateLimitSeries }) => ({
    id,
    label,
    usageSeries,
    wsEvent,
    rateLimitSeries,
  }));
}
