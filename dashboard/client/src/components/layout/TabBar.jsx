import { useState } from "react";

export function TabBar({ tabs, activeTab, draggedPanelId, onSelectTab, onDropPanelOnTab }) {
  const [dropTargetTab, setDropTargetTab] = useState(null);

  return (
    <nav className="tab-bar" aria-label="Dashboard sections">
      {tabs.map((tab) => {
        const isActive = tab.id === activeTab;
        const isDropTarget = dropTargetTab === tab.id && draggedPanelId != null;
        return (
          <button
            key={tab.id}
            type="button"
            className={`tab-pill${isActive ? " active" : ""}${isDropTarget ? " drop-target" : ""}`}
            onClick={() => onSelectTab(tab.id)}
            onDragOver={(e) => {
              if (!draggedPanelId) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dropTargetTab !== tab.id) setDropTargetTab(tab.id);
            }}
            onDragLeave={() => {
              if (dropTargetTab === tab.id) setDropTargetTab(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const id = e.dataTransfer.getData("text/plain") || draggedPanelId;
              setDropTargetTab(null);
              if (id) onDropPanelOnTab(id, tab.id);
            }}
          >
            <span>{tab.label}</span>
            <span className="tab-count">{tab.items.length}</span>
          </button>
        );
      })}
      {draggedPanelId && (
        <span className="tab-drag-hint muted">Drop onto a tab to move panel there</span>
      )}
    </nav>
  );
}
