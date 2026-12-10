import { CANVAS_PRESETS, GRID_COL_OPTIONS } from "../../lib/layoutDefaults";
import { PANELS } from "../../lib/panelRegistry";

export function CustomizeDrawer({
  open,
  layout,
  onClose,
  onSetCanvasWidth,
  onSetGridCols,
  onMoveToTab,
  onHide,
  onResetTab,
  onResetAll,
}) {
  if (!open) return null;

  const panelLocation = new Map();
  for (const tab of layout.tabs) {
    for (const item of tab.items) {
      panelLocation.set(item.id, tab.id);
    }
  }

  const activeTabObj = layout.tabs.find((t) => t.id === layout.activeTab) ?? layout.tabs[0];
  const sliderWidth = layout.canvasWidth === "full" ? 3840 : Math.min(3840, Math.max(1000, layout.canvasWidth));

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="customize-drawer" onClick={(e) => e.stopPropagation()} aria-label="Customize dashboard">
        <div className="drawer-header">
          <div>
            <h2>Customize Layout</h2>
            <p className="muted" style={{ margin: "4px 0 0" }}>
              Layout saves automatically to <code>server/data/layout.json</code>.
            </p>
          </div>
          <button type="button" className="header-button" onClick={onClose}>
            Done
          </button>
        </div>

        <div className="drawer-section">
          <h3>Canvas &amp; Grid</h3>
          <div className="drawer-control-group">
            <div className="drawer-control-block">
              <div className="width-slider-head">
                <span className="drawer-control-label">Canvas width</span>
                <span className="muted">
                  {layout.canvasWidth === "full" ? "Full (100%)" : `${layout.canvasWidth}px`}
                </span>
              </div>
              <div className="drawer-preset-row">
                {CANVAS_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-btn${layout.canvasWidth === preset.value ? " active" : ""}`}
                    onClick={() => onSetCanvasWidth(preset.value)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <input
                type="range"
                className="width-slider"
                aria-label="Custom canvas width in pixels"
                min={1000}
                max={3840}
                step={40}
                value={sliderWidth}
                onChange={(e) => onSetCanvasWidth(Number(e.target.value))}
              />
            </div>

            <div className="drawer-control-block">
              <div className="width-slider-head">
                <span className="drawer-control-label">Grid columns</span>
                <span className="muted">{layout.gridCols} cols</span>
              </div>
              <div className="drawer-preset-row">
                {GRID_COL_OPTIONS.map((cols) => (
                  <button
                    key={cols}
                    type="button"
                    className={`preset-btn${layout.gridCols === cols ? " active" : ""}`}
                    onClick={() => onSetGridCols(cols)}
                  >
                    {cols} cols
                  </button>
                ))}
              </div>
              <p className="muted" style={{ margin: "6px 0 0", fontSize: "0.75rem" }}>
                Higher column counts let you pack 3–4+ panels per row with finer width steps on ultrawide monitors.
              </p>
            </div>
          </div>
        </div>

        <p className="muted drawer-tip">
          Drag any panel&apos;s title bar (<code>⋮⋮</code>) to reorder it or drop it onto another tab. Drag the right
          edge, bottom edge, or bottom-right corner to resize (double-click to auto-fit height).
        </p>

        <div className="drawer-section">
          <h3>Modules ({PANELS.length})</h3>
          <div className="module-list">
            {PANELS.map((panel) => {
              const currentTabId = panelLocation.get(panel.id) ?? "hidden";
              const isHidden = currentTabId === "hidden";
              return (
                <div key={panel.id} className={`module-row${isHidden ? " is-hidden" : ""}`}>
                  <div className="module-info">
                    <div className="module-title">{panel.title}</div>
                    <div className="module-desc muted">{panel.description}</div>
                  </div>
                  <select
                    className="module-select"
                    aria-label={`Tab assignment for ${panel.title}`}
                    value={currentTabId}
                    onChange={(e) => {
                      const next = e.target.value;
                      if (next === "hidden") onHide(panel.id);
                      else onMoveToTab(panel.id, next);
                    }}
                  >
                    <option value="hidden">Hidden</option>
                    {layout.tabs.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        </div>

        <div className="drawer-footer">
          <button type="button" className="header-button" onClick={() => onResetTab(activeTabObj.id)}>
            Reset {activeTabObj.label} tab
          </button>
          <button type="button" className="header-button danger-button" onClick={onResetAll}>
            Reset all tabs
          </button>
        </div>
      </aside>
    </div>
  );
}
