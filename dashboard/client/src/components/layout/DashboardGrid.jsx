import { useRef, useState } from "react";
import { PanelCard } from "./PanelCard";

export function DashboardGrid({
  tab,
  tabs,
  gridCols = 12,
  draggedPanelId,
  onDragStartPanel,
  onDragEndPanel,
  onReorder,
  onResize,
  onMoveToTab,
  onHide,
  onOpenCustomize,
  onResetTab,
}) {
  const gridRef = useRef(null);
  const [dropTarget, setDropTarget] = useState(null); // { id, after } | null

  function handleDragOverPanel(e, targetId, after) {
    if (!draggedPanelId || draggedPanelId === targetId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (!dropTarget || dropTarget.id !== targetId || dropTarget.after !== after) {
      setDropTarget({ id: targetId, after });
    }
  }

  function handleDropOnPanel(e, targetId) {
    e.preventDefault();
    const fromId = e.dataTransfer.getData("text/plain") || draggedPanelId;
    const after = dropTarget?.id === targetId ? dropTarget.after : false;
    setDropTarget(null);
    if (fromId && fromId !== targetId) {
      onReorder(tab.id, fromId, targetId, after);
    }
    onDragEndPanel();
  }

  function handleDragEnd() {
    setDropTarget(null);
    onDragEndPanel();
  }

  if (tab.items.length === 0) {
    return (
      <div className="empty-tab-state">
        <p className="muted">No panels in {tab.label} right now.</p>
        <div className="empty-tab-actions">
          <button type="button" className="header-button" onClick={onOpenCustomize}>
            Add modules
          </button>
          <button type="button" className="header-button" onClick={() => onResetTab(tab.id)}>
            Reset {tab.label} to defaults
          </button>
        </div>
      </div>
    );
  }

  return (
    <main
      ref={gridRef}
      className="dashboard-grid"
      style={{ "--grid-cols": gridCols }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        setDropTarget(null);
      }}
    >
      {tab.items.map((item) => (
        <PanelCard
          key={item.id}
          item={item}
          tabId={tab.id}
          tabs={tabs}
          gridCols={gridCols}
          gridRef={gridRef}
          isDragging={draggedPanelId === item.id}
          dropPosition={dropTarget?.id === item.id ? (dropTarget.after ? "after" : "before") : null}
          onDragStartPanel={onDragStartPanel}
          onDragEndPanel={handleDragEnd}
          onDragOverPanel={handleDragOverPanel}
          onDropOnPanel={handleDropOnPanel}
          onResize={onResize}
          onMoveToTab={onMoveToTab}
          onHide={onHide}
        />
      ))}
    </main>
  );
}
