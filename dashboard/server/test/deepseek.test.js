import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _resetForTests, recordDeepSeekUsage } from "../src/services/deepseekUsageStore.js";
import { getPeakWindowStatus, parseBalancePayload } from "../src/services/deepseekBalancePoller.js";
import { readLast } from "../src/store/jsonlStore.js";

describe("DeepSeek usage dedupe and balance parsing", () => {
  let tmpDir;
  let prevDir;

  beforeEach(() => {
    prevDir = process.env.DASHBOARD_DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dash-ds-test-"));
    process.env.DASHBOARD_DATA_DIR = tmpDir;
    _resetForTests();
  });

  afterEach(() => {
    _resetForTests();
    if (prevDir === undefined) delete process.env.DASHBOARD_DATA_DIR;
    else process.env.DASHBOARD_DATA_DIR = prevDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("deduplicates matching turns across SmartContext proxy and Claude Code transcripts", () => {
    const ts = Date.now();
    assert.equal(
      recordDeepSeekUsage({
        sourceId: "sc-101",
        source: "smartcontext",
        ts,
        model: "deepseek-chat",
        inputTokens: 100,
        cacheReadTokens: 400,
        outputTokens: 35,
      }),
      true,
    );
    // Exact duplicate sourceId rejected
    assert.equal(
      recordDeepSeekUsage({
        sourceId: "sc-101",
        source: "smartcontext",
        ts,
        model: "deepseek-chat",
        inputTokens: 100,
        cacheReadTokens: 400,
        outputTokens: 35,
      }),
      false,
    );
    // Same turn seen by Claude Code watcher within 30s rejected
    assert.equal(
      recordDeepSeekUsage({
        sourceId: "cc-uuid-1",
        source: "claude-code",
        ts: ts + 1500,
        model: "deepseek-chat",
        inputTokens: 100,
        cacheReadTokens: 400,
        outputTokens: 35,
      }),
      false,
    );
    // Genuine second turn stored
    assert.equal(
      recordDeepSeekUsage({
        sourceId: "cc-uuid-2",
        source: "claude-code",
        ts: ts + 5000,
        model: "deepseek-chat",
        inputTokens: 120,
        cacheReadTokens: 500,
        outputTokens: 40,
      }),
      true,
    );

    const rows = readLast("deepseek-usage", 10);
    assert.equal(rows.length, 2);
  });

  it("computes UTC peak vs off-peak pricing windows correctly", () => {
    // Wednesday 2026-12-09 02:30 UTC -> Peak (Mon-Fri 01:00-04:00)
    const peak = getPeakWindowStatus(Date.UTC(2026, 11, 9, 2, 30));
    assert.equal(peak.isPeak, true);
    assert.equal(peak.discountPct, 0);

    // Wednesday 2026-12-09 15:00 UTC -> Off-peak (50% off)
    const offPeak = getPeakWindowStatus(Date.UTC(2026, 11, 9, 15, 0));
    assert.equal(offPeak.isPeak, false);
    assert.equal(offPeak.discountPct, 50);

    // Saturday 2026-12-12 02:30 UTC -> Off-peak weekend
    const weekend = getPeakWindowStatus(Date.UTC(2026, 11, 12, 2, 30));
    assert.equal(weekend.isPeak, false);
  });

  it("parses USD balance info accurately from /user/balance payload", () => {
    const snap = parseBalancePayload({
      is_available: true,
      balance_infos: [
        { currency: "CNY", total_balance: "70.00", granted_balance: "0.00", topped_up_balance: "70.00" },
        { currency: "USD", total_balance: "12.34", granted_balance: "2.00", topped_up_balance: "10.34" },
      ],
    });
    assert.equal(snap.currency, "USD");
    assert.equal(snap.totalBalance, 12.34);
    assert.equal(snap.toppedUpBalance, 10.34);
    assert.equal(snap.grantedBalance, 2.0);
    assert.equal(snap.isAvailable, true);
  });
});
