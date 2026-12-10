import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildAntigravityUtilizationHistory,
  impactSuffix,
  mergeOnX,
  paceSeries,
  resolveAntigravityCeiling,
} from "../src/lib/burndown.js";

describe("burndown math and Antigravity limit projections", () => {
  it("merges pace diagonal, actual burndown, and without-SC series on sorted x", () => {
    const merged = mergeOnX(
      [{ x: 50, remaining: 60 }],
      paceSeries(),
      [{ x: 50, withoutSc: 40 }],
    );
    assert.deepEqual(merged, [
      { x: 0, pace: 100 },
      { x: 50, remaining: 60, withoutSc: 40 },
      { x: 100, pace: 0 },
    ]);
  });

  it("formats SmartContext impact summary accurately", () => {
    const text = impactSuffix(
      { totalSavedTokens: 120_000, withoutRemaining: 24.4, wouldHitLimit: false },
      true,
      "5h",
    );
    assert.match(text, /120K/);
    assert.match(text, /~24% left/);

    const limitHit = impactSuffix(
      { totalSavedTokens: 250_000, withoutRemaining: 0, wouldHitLimit: true },
      true,
      "5h",
    );
    assert.match(limitHit, /0% left \(limit hit\)/);
  });

  it("resolves Antigravity ceiling precedence (custom > lockouts > default estimate)", () => {
    assert.deepEqual(
      resolveAntigravityCeiling({
        rangeKey: "5 hour",
        limitsConfig: { customFiveHour: true, fiveHourCeiling: 42_000_000 },
        lockoutStats: { median: 30_000_000, min: 25_000_000, max: 35_000_000, samples: 2 },
      }),
      { ceiling: 42_000_000, source: "custom", band: null },
    );

    const fromLockouts = resolveAntigravityCeiling({
      rangeKey: "5 hour",
      limitsConfig: { customFiveHour: false, fiveHourCeiling: 25_000_000 },
      lockoutStats: { median: 30_000_000, min: 24_000_000, max: 36_000_000, samples: 2 },
    });
    assert.equal(fromLockouts.ceiling, 30_000_000);
    assert.equal(fromLockouts.source, "lockouts");
    assert.ok(fromLockouts.band);
  });

  it("builds 7d rolling utilization history for Antigravity", () => {
    const now = Date.UTC(2026, 11, 9, 12, 0);
    const history = buildAntigravityUtilizationHistory(
      [{ ts: now - 30 * 60_000, model: "gemini-4-neon-high", inputTokens: 1000, outputTokens: 100 }],
      10_000,
      100_000,
      now,
    );
    assert.ok(history.length >= 1);
    const latest = history[history.length - 1];
    assert.ok(latest.pct5h > 0 && latest.pct5h <= 100);
    assert.ok(latest.pct7d > 0 && latest.pct7d <= 100);
  });
});
