import { PANEL_META as PANELS, PANEL_META_BY_ID as PANELS_BY_ID } from "./panelMeta.js";

export const LAYOUT_VERSION = 7;
const V2_NEW_PANELS = ["smartcontext-models", "smartcontext-timeline"];
const V3_BURNDOWN_SPLIT = ["burndown-claude", "burndown-codex", "burndown-antigravity"];
const V4_NEW_PANELS = ["antigravity-plan-limits"];
const V5_NEW_PANELS = ["gpu-memory"];
const V6_NEW_PANELS = ["deepseek-usage", "deepseek-balance"];

export const DEFAULT_TABS = [
  { id: "usage", label: "Usage" },
  { id: "limits", label: "Limits" },
  { id: "smartcontext", label: "SmartContext" },
  { id: "local", label: "LocalModels" },
  { id: "tuning", label: "Tuning" },
];

export const CANVAS_PRESETS = [
  { id: "1440", label: "Standard", shortLabel: "1440", value: 1440 },
  { id: "2000", label: "Wide", shortLabel: "2000", value: 2000 },
  { id: "2800", label: "Ultrawide", shortLabel: "2800", value: 2800 },
  { id: "full", label: "Full", shortLabel: "Full", value: "full" },
];

export const GRID_COL_OPTIONS = [12, 16, 24];

export function minSpanForPanel(def, gridCols = 12) {
  return Math.max(2, Math.round(((def?.minColSpan ?? 3) / 12) * gridCols));
}

export function normalizeCanvasWidth(value) {
  if (value === "full" || value == null) return "full";
  const w = Number(value);
  if (!Number.isFinite(w)) return "full";
  return Math.min(5120, Math.max(1000, Math.round(w)));
}

export function normalizeGridCols(value) {
  const c = Number(value);
  return GRID_COL_OPTIONS.includes(c) ? c : 12;
}

export function createDefaultTabItems(tabId, gridCols = 12) {
  return PANELS.filter((p) => p.defaultTab === tabId).map((p) => ({
    id: p.id,
    colSpan: Math.min(gridCols, Math.max(minSpanForPanel(p, gridCols), Math.round((p.defaultColSpan / 12) * gridCols))),
    height: null,
  }));
}

export function createDefaultLayout() {
  return {
    version: LAYOUT_VERSION,
    activeTab: DEFAULT_TABS[0].id,
    canvasWidth: "full",
    gridCols: 12,
    tabs: DEFAULT_TABS.map((t) => ({
      id: t.id,
      label: t.label,
      items: createDefaultTabItems(t.id, 12),
    })),
  };
}

export function normalizeLayout(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.tabs) || raw.tabs.length === 0) {
    return createDefaultLayout();
  }

  const gridCols = normalizeGridCols(raw.gridCols);
  const canvasWidth = normalizeCanvasWidth(raw.canvasWidth);
  const seenPanels = new Set();
  const tabs = [];

  const rawVersion = Number(raw.version) || 1;

  for (const tab of raw.tabs) {
    if (!tab || typeof tab.id !== "string" || typeof tab.label !== "string") continue;
    const items = [];
    for (const item of Array.isArray(tab.items) ? tab.items : []) {
      if (rawVersion < 3 && item && item.id === "burndown") {
        for (const splitId of V3_BURNDOWN_SPLIT) {
          const splitDef = PANELS_BY_ID[splitId];
          if (!splitDef || seenPanels.has(splitDef.id)) continue;
          seenPanels.add(splitDef.id);
          const minSpan = minSpanForPanel(splitDef, gridCols);
          const colSpan = Math.min(gridCols, Math.max(minSpan, Math.floor(gridCols / 3)));
          const rawHeight = item.height == null ? null : Number(item.height);
          const height =
            rawHeight != null && Number.isFinite(rawHeight)
              ? Math.min(1600, Math.max(200, Math.round(rawHeight)))
              : null;
          items.push({ id: splitDef.id, colSpan, height });
        }
        continue;
      }

      const def = item && typeof item.id === "string" ? PANELS_BY_ID[item.id] : null;
      if (!def || seenPanels.has(def.id)) continue;
      seenPanels.add(def.id);
      const minSpan = minSpanForPanel(def, gridCols);
      const rawSpan = Number(item.colSpan);
      const colSpan = Number.isFinite(rawSpan)
        ? Math.min(gridCols, Math.max(minSpan, Math.round(rawSpan)))
        : Math.min(gridCols, Math.max(minSpan, Math.round((def.defaultColSpan / 12) * gridCols)));
      const rawHeight = item.height == null ? null : Number(item.height);
      const height =
        rawHeight != null && Number.isFinite(rawHeight)
          ? Math.min(1600, Math.max(200, Math.round(rawHeight)))
          : null;
      items.push({ id: def.id, colSpan, height });
    }
    tabs.push({ id: tab.id, label: tab.label, items });
  }

  if (tabs.length === 0) return createDefaultLayout();

  // Auto-surface newly introduced panels on older saved layouts without
  // overwriting any user customization.
  const toSurface = [];
  if (rawVersion < 2) toSurface.push(...V2_NEW_PANELS);
  if (rawVersion < 4) toSurface.push(...V4_NEW_PANELS);
  if (rawVersion < 5) toSurface.push(...V5_NEW_PANELS);
  if (rawVersion < 6) toSurface.push(...V6_NEW_PANELS);

  for (const id of toSurface) {
    if (seenPanels.has(id)) continue;
    const def = PANELS_BY_ID[id];
    if (!def) continue;
    const targetTab = tabs.find((t) => t.id === def.defaultTab) ?? tabs[0];
    const minSpan = minSpanForPanel(def, gridCols);
    const spanForThreeAcross = Math.max(minSpan, Math.floor(gridCols / 3));
    const colSpan =
      id === "antigravity-plan-limits"
        ? Math.min(gridCols, spanForThreeAcross)
        : Math.min(gridCols, Math.max(minSpan, Math.round((def.defaultColSpan / 12) * gridCols)));
    const nextItem = { id: def.id, colSpan, height: null };
    if (id === "gpu-memory") {
      const gpuUsageIdx = targetTab.items.findIndex((item) => item.id === "gpu-usage");
      if (gpuUsageIdx >= 0) {
        targetTab.items.splice(gpuUsageIdx + 1, 0, nextItem);
      } else {
        targetTab.items.push(nextItem);
      }
    } else {
      targetTab.items.push(nextItem);
    }
    seenPanels.add(id);
  }

  if (rawVersion < 7 && !tabs.some((t) => t.id === "tuning")) {
    const tuningItems = createDefaultTabItems("tuning", gridCols).filter((it) => !seenPanels.has(it.id));
    for (const it of tuningItems) seenPanels.add(it.id);
    tabs.push({ id: "tuning", label: "Tuning", items: tuningItems });
  }

  const activeTab = tabs.some((t) => t.id === raw.activeTab) ? raw.activeTab : tabs[0].id;
  return { version: LAYOUT_VERSION, activeTab, canvasWidth, gridCols, tabs };
}
