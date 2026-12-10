import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectProvider, isDeepSeekModel, listProviders, SERVER_PROVIDERS } from "../src/providers/registry.js";

describe("server provider registry", () => {
  it("lists all built-in brands", () => {
    const ids = listProviders().map((p) => p.id);
    assert.deepEqual(ids, ["claude", "codex", "antigravity", "deepseek", "ollama"]);
    assert.equal(SERVER_PROVIDERS.length, 5);
  });

  it("detects providers from note tags and model names", () => {
    assert.equal(detectProvider({ model: "claude-sonnet-4", note: "deepseek | filtered 1" }), "deepseek");
    assert.equal(detectProvider({ model: "deepseek-chat" }), "deepseek");
    assert.equal(detectProvider({ model: "gpt-5-codex" }), "codex");
    assert.equal(detectProvider({ model: "o3-mini" }), "codex");
    assert.equal(detectProvider({ model: "gemini-4-neon-high" }), "antigravity");
    assert.equal(detectProvider({ model: "claude-opus-4-6" }), "claude");
    assert.equal(detectProvider({ provider: "antigravity", model: "custom" }), "antigravity");
  });

  it("identifies DeepSeek models accurately", () => {
    assert.equal(isDeepSeekModel("deepseek-chat"), true);
    assert.equal(isDeepSeekModel("DeepSeek-V4-Pro"), true);
    assert.equal(isDeepSeekModel("claude-sonnet-4"), false);
    assert.equal(isDeepSeekModel(null), false);
  });
});
