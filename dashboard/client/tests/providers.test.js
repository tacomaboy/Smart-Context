import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  actualCostWeight,
  detectProvider,
  HEADER_BRAND_LABELS,
  PROVIDERS,
  savedCostWeight,
} from "../src/lib/providers.js";
import { TIERS, tierForClaudeModel, toShare } from "../src/lib/modelTiers.js";
import { providerForRecord, savedWeightedCost, scActualWeightedCost } from "../src/lib/smartContext.js";

describe("client provider catalog, tiers, and cost helpers", () => {
  it("exposes consistent provider metadata and header brand labels", () => {
    assert.deepEqual(HEADER_BRAND_LABELS, ["Claude", "Codex", "Antigravity", "DeepSeek", "Ollama"]);
    assert.equal(PROVIDERS.length, 5);
    assert.ok(TIERS.some((t) => t.key === "DeepSeek"));
    assert.ok(TIERS.some((t) => t.key === "Other"));
  });

  it("detects providers across explicit tags and model names", () => {
    assert.equal(detectProvider({ model: "claude-opus-4-6" }), "claude");
    assert.equal(detectProvider({ model: "gpt-5-codex" }), "codex");
    assert.equal(detectProvider({ model: "gemini-4-neon-high" }), "antigravity");
    assert.equal(detectProvider({ model: "deepseek-chat" }), "deepseek");
    assert.equal(providerForRecord({ provider: "deepseek", model: "claude-sonnet-4" }), "deepseek");
    assert.equal(tierForClaudeModel("deepseek-reasoner"), "DeepSeek");
    assert.equal(tierForClaudeModel("claude-haiku-4-5"), "Haiku");
  });

  it("computes saved and actual cost weights for all providers including Antigravity and DeepSeek", () => {
    const scDeepSeek = {
      provider: "deepseek",
      model: "deepseek-chat",
      mode: "prune",
      estBefore: 5000,
      estAfter: 1000,
      outcome: "trimmed",
      inputTokens: 100,
      cacheReadTokens: 200,
      outputTokens: 50,
    };
    assert.equal(savedWeightedCost(scDeepSeek), 4000);
    assert.equal(scActualWeightedCost(scDeepSeek), 100 + 20 + 200);
    assert.equal(savedCostWeight({ provider: "claude", model: "claude-opus-4-6", outcome: "replayed" }, 100), 50);

    const agActual = actualCostWeight({
      provider: "antigravity",
      model: "gemini-4-neon-high",
      inputTokens: 100,
      cacheReadTokens: 100,
      outputTokens: 10,
    });
    assert.ok(agActual > 0);
  });

  it("normalizes tier rows to percentages while preserving raw counts", () => {
    const rows = [{ label: "12 PM", Sonnet: 3, DeepSeek: 1 }];
    const shared = toShare(rows, "share");
    assert.equal(shared[0].Sonnet, 75);
    assert.equal(shared[0].DeepSeek, 25);
    assert.deepEqual(shared[0]._counts, { Sonnet: 3, DeepSeek: 1 });
  });
});
