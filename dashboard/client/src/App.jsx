import { useState } from "react";
import { useDashboardLayout } from "./hooks/useDashboardLayout";
import { CANVAS_PRESETS } from "./lib/layoutDefaults";
import { HEADER_BRAND_LABELS } from "./lib/providers";
import { TabBar } from "./components/layout/TabBar";
import { DashboardGrid } from "./components/layout/DashboardGrid";
import { CustomizeDrawer } from "./components/layout/CustomizeDrawer";
import "./App.css";

function App() {
  const [refreshing, setRefreshing] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [draggedPanelId, setDraggedPanelId] = useState(null);

  const {
    layout,
    saveState,
    setActiveTab,
    setCanvasWidth,
    setGridCols,
    reorderInTab,
    resizePanel,
    movePanelToTab,
    hidePanel,
    resetTab,
    resetAll,
  } = useDashboardLayout();

  const activeTabObj = layout.tabs.find((t) => t.id === layout.activeTab) ?? layout.tabs[0];
  const matchesPreset = CANVAS_PRESETS.some((p) => p.value === layout.canvasWidth);
  const appStyle = {
    maxWidth: layout.canvasWidth === "full" ? "none" : `${layout.canvasWidth}px`,
  };

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await fetch("/dashboard-api/refresh", { method: "POST" });
    } catch {
      // updates will resume on the next scheduled poll regardless
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="app" style={appStyle}>
      <header className="app-header">
        <div className="app-brand">
          <h1>LLM Usage Dash</h1>
          <span className="app-subtitle muted">{HEADER_BRAND_LABELS.join(" \u00b7 ")}</span>
        </div>
        <div className="header-controls">
          {saveState === "saving" && <span className="save-pill muted">Saving layout...</span>}
          {saveState === "saved" && <span className="save-pill saved">Layout saved</span>}
          {saveState === "offline" && <span className="save-pill warn">Saved locally</span>}
          <div className="width-switcher" role="group" aria-label="Canvas width">
            {CANVAS_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={layout.canvasWidth === preset.value ? "active" : ""}
                title={`${preset.label} (${preset.value === "full" ? "100% viewport" : `${preset.value}px`})`}
                onClick={() => setCanvasWidth(preset.value)}
              >
                {preset.shortLabel}
              </button>
            ))}
            {!matchesPreset && (
              <span className="width-custom-pill" title="Custom canvas width (adjust in Customize)">
                {layout.canvasWidth}px
              </span>
            )}
          </div>
          <button type="button" className="header-button" onClick={() => setCustomizeOpen(true)}>
            Customize
          </button>
          <button type="button" className="header-button" onClick={handleRefresh} disabled={refreshing}>
            {refreshing ? "Refreshing..." : "Refresh now"}
          </button>
        </div>
      </header>

      <TabBar
        tabs={layout.tabs}
        activeTab={activeTabObj.id}
        draggedPanelId={draggedPanelId}
        onSelectTab={setActiveTab}
        onDropPanelOnTab={(panelId, targetTabId) => {
          movePanelToTab(panelId, targetTabId, { switchTab: true });
          setDraggedPanelId(null);
        }}
      />

      <DashboardGrid
        tab={activeTabObj}
        tabs={layout.tabs}
        gridCols={layout.gridCols}
        draggedPanelId={draggedPanelId}
        onDragStartPanel={setDraggedPanelId}
        onDragEndPanel={() => setDraggedPanelId(null)}
        onReorder={reorderInTab}
        onResize={resizePanel}
        onMoveToTab={(panelId, targetTabId) => movePanelToTab(panelId, targetTabId)}
        onHide={hidePanel}
        onOpenCustomize={() => setCustomizeOpen(true)}
        onResetTab={resetTab}
      />

      <CustomizeDrawer
        open={customizeOpen}
        layout={layout}
        onClose={() => setCustomizeOpen(false)}
        onSetCanvasWidth={setCanvasWidth}
        onSetGridCols={setGridCols}
        onMoveToTab={(panelId, targetTabId) => movePanelToTab(panelId, targetTabId)}
        onHide={hidePanel}
        onResetTab={resetTab}
        onResetAll={resetAll}
      />
    </div>
  );
}

export default App;
