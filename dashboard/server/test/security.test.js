import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isLocalhostOrigin, localhostOriginGuard, securityHeadersMiddleware } from "../src/middleware/security.js";
import { validateModelName } from "../src/services/localModelControl.js";
import { clampLimit, sanitizeAntigravityLimits, sanitizeLayout } from "../src/routes/api.js";

describe("dashboard security middleware and validators", () => {
  it("allows missing or loopback origins and blocks external origins", () => {
    assert.equal(isLocalhostOrigin(undefined), true);
    assert.equal(isLocalhostOrigin("http://localhost:4700"), true);
    assert.equal(isLocalhostOrigin("http://127.0.0.1:5173"), true);
    assert.equal(isLocalhostOrigin("http://[::1]:4700"), true);
    assert.equal(isLocalhostOrigin("https://evil.example"), false);
    assert.equal(isLocalhostOrigin("not a url"), false);
  });

  it("sets standard hardening headers", () => {
    const headers = {};
    let nextCalled = false;
    securityHeadersMiddleware(
      {},
      { setHeader: (k, v) => { headers[k] = v; } },
      () => { nextCalled = true; },
    );
    assert.equal(nextCalled, true);
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
    assert.equal(headers["X-Frame-Options"], "SAMEORIGIN");
    assert.equal(headers["Referrer-Policy"], "no-referrer");
  });

  it("blocks cross-origin mutating API requests while allowing GET and localhost POST", () => {
    let statusCode = null;
    let body = null;
    let nextCalled = false;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
      },
    };

    localhostOriginGuard({ method: "POST", headers: { origin: "https://evil.example" } }, res, () => {
      nextCalled = true;
    });
    assert.equal(statusCode, 403);
    assert.equal(nextCalled, false);
    assert.match(body.error, /Cross-origin/);

    nextCalled = false;
    localhostOriginGuard({ method: "GET", headers: { origin: "https://evil.example" } }, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);

    nextCalled = false;
    localhostOriginGuard({ method: "POST", headers: { origin: "http://localhost:4700" } }, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  });

  it("rejects option-injection and traversal model names", () => {
    assert.equal(validateModelName("gemma4:12b"), "gemma4:12b");
    assert.equal(validateModelName("qwen3-coder-next:latest"), "qwen3-coder-next:latest");
    for (const bad of ["-NoProfile", "--help", "foo/../bar", "bad/", "has space"]) {
      assert.throws(() => validateModelName(bad), { statusCode: 400 });
    }
  });

  it("clamps query limits and sanitizes layout/limits payloads", () => {
    assert.equal(clampLimit(undefined, 500, 10000), 500);
    assert.equal(clampLimit("Infinity", 500, 10000), 500);
    assert.equal(clampLimit("-5", 500, 10000), 500);
    assert.equal(clampLimit("999999", 500, 10000), 10000);
    assert.equal(clampLimit("42.8", 500, 10000), 42);

    const layout = sanitizeLayout({
      version: 6,
      gridCols: 99,
      canvasWidth: 99999,
      tabs: [{ id: "usage", label: "Usage", items: [{ id: "model-usage", colSpan: 99, height: 9999 }] }],
    });
    assert.equal(layout.gridCols, 12);
    assert.equal(layout.canvasWidth, 5120);
    assert.equal(layout.tabs[0].items[0].colSpan, 12);
    assert.equal(layout.tabs[0].items[0].height, 1600);

    const ag = sanitizeAntigravityLimits({ planLabel: "  Pro  ", fiveHourCeiling: 10 });
    assert.equal(ag.planLabel, "Pro");
    assert.equal(ag.fiveHourCeiling, 100_000);
  });
});
