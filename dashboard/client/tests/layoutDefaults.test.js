import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultLayout,
  LAYOUT_VERSION,
  normalizeCanvasWidth,
  normalizeGridCols,
  normalizeLayout,
} from "../src/lib/layoutDefaults.js";
import { PANEL_META } from "../src/lib/panelMeta.js";

describe("dashboard layout defaults and version migrations", () => {
  it("creates a valid v6 default layout containing all registered panels", () => {
    const layout = createDefaultLayout();
    assert.equal(layout.version, LAYOUT_VERSION);
    assert.equal(layout.gridCols, 12);
    const allIds = layout.tabs.flatMap((t) => t.items.map((i) => i.id));
    assert.equal(allIds.length, PANEL_META.length);
    for (const meta of PANEL_META) {
      assert.ok(allIds.includes(meta.id), `Missing panel ${meta.id}`);
    }
  });

  it("clamps canvasWidth and gridCols safely", () => {
    assert.equal(normalizeCanvasWidth("full"), "full");
    assert.equal(normalizeCanvasWidth(500), 1000);
    assert.equal(normalizeCanvasWidth(99999), 5120);
    assert.equal(normalizeGridCols(24), 24);
    assert.equal(normalizeGridCols(18), 12);
  });

  it("migrates legacy v1 layouts through v6 without duplicating panels", () => {
    const v1 = {
      version: 1,
      activeTab: "limits",
      canvasWidth: 2000,
      gridCols: 12,
      tabs: [
        { id: "usage", label: "Usage", items: [{ id: "usage-burn-rate", colSpan: 12, height: null }] },
        { id: "limits", label: "Limits", items: [{ id: "burndown", colSpan: 12, height: 350 }] },
        { id: "smartcontext", label: "SmartContext", items: [{ id: "smartcontext", colSpan: 12, height: null }] },
        { id: "local", label: "LocalModels", items: [{ id: "gpu-usage", colSpan: 6, height: null }] },
      ],
    };

    const migrated = normalizeLayout(v1);
    assert.equal(migrated.version, LAYOUT_VERSION);
    assert.equal(migrated.activeTab, "limits");

    const usageIds = migrated.tabs.find((t) => t.id === "usage").items.map((i) => i.id);
    assert.ok(usageIds.includes("deepseek-usage"));

    const limitsIds = migrated.tabs.find((t) => t.id === "limits").items.map((i) => i.id);
    assert.ok(limitsIds.includes("burndown-claude"));
    assert.ok(limitsIds.includes("burndown-codex"));
    assert.ok(limitsIds.includes("burndown-antigravity"));
    assert.ok(limitsIds.includes("antigravity-plan-limits"));
    assert.ok(limitsIds.includes("deepseek-balance"));

    const localIds = migrated.tabs.find((t) => t.id === "local").items.map((i) => i.id);
    assert.deepEqual(localIds.slice(0, 2), ["gpu-usage", "gpu-memory"]);

    const tuningIds = migrated.tabs.find((t) => t.id === "tuning").items.map((i) => i.id);
    assert.deepEqual(tuningIds, ["ensemble-preset", "ensemble-agents", "ensemble-rules"]);
  });
});
