import { useRef, useState } from "react";
import { minSpanForPanel } from "../../lib/layoutDefaults";
import { PANELS_BY_ID } from "../../lib/panelRegistry";

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

export function PanelCard({
  item,
  tabId,
  tabs,
  gridCols = 12,
  gridRef,
  isDragging,
  dropPosition, // null | "before" | "after"
  onDragStartPanel,
  onDragEndPanel,
  onDragOverPanel,
  onDropOnPanel,
  onResize,
  onMoveToTab,
  onHide,
}) {
  const def = PANELS_BY_ID[item.id];
  const cardRef = useRef(null);
  const [resizePreview, setResizePreview] = useState(null); // { colSpan, height } | null

  if (!def) return null;
  const PanelComponent = def.Component;
  const minSpan = minSpanForPanel(def, gridCols);

  const activeColSpan = clamp(resizePreview ? resizePreview.colSpan : item.colSpan, minSpan, gridCols);
  const activeHeight = resizePreview ? resizePreview.height : item.height;

  function startResize(axis, e) {
    e.preventDefault();
    e.stopPropagation();

    const cardEl = cardRef.current;
    const gridEl = gridRef.current;
    if (!cardEl || !gridEl) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startSpan = clamp(item.colSpan, minSpan, gridCols);
    const startHeight = cardEl.getBoundingClientRect().height;
    const gridWidth = gridEl.getBoundingClientRect().width;
    const colWidth = Math.max(24, gridWidth / gridCols);

    let latest = { colSpan: startSpan, height: item.height };
    setResizePreview(latest);

    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    document.body.classList.add("is-resizing-panel");

    function handleMove(moveEvt) {
      const next = { ...latest };
      if (axis === "x" || axis === "xy") {
        const deltaCols = Math.round((moveEvt.clientX - startX) / colWidth);
        next.colSpan = clamp(startSpan + deltaCols, minSpan, gridCols);
      }
      if (axis === "y" || axis === "xy") {
        const rawH = startHeight + (moveEvt.clientY - startY);
        next.height = clamp(Math.round(rawH / 20) * 20, 220, 1400);
      }
      latest = next;
      setResizePreview(next);
    }

    function handleEnd() {
      document.body.classList.remove("is-resizing-panel");
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
      window.removeEventListener("pointercancel", handleEnd);
      setResizePreview(null);
      onResize(tabId, item.id, latest);
    }

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
    window.addEventListener("pointercancel", handleEnd);
  }

  function handleResetHeight(e) {
    e.stopPropagation();
    onResize(tabId, item.id, { height: null });
  }

  function handleToggleWidth(e) {
    e.stopPropagation();
    const halfSpan = Math.max(minSpan, Math.round(gridCols / 2));
    const nextSpan = activeColSpan >= gridCols ? halfSpan : gridCols;
    onResize(tabId, item.id, { colSpan: nextSpan });
  }

  const cardStyle = {
    gridColumn: `span ${activeColSpan}`,
    ...(activeHeight != null ? { height: `${activeHeight}px` } : undefined),
  };

  return (
    <article
      ref={cardRef}
      style={cardStyle}
      className={[
        "panel-card",
        activeHeight != null ? "is-resized" : "",
        isDragging ? "is-dragging" : "",
        resizePreview ? "is-resizing" : "",
        dropPosition === "before" ? "drop-before" : "",
        dropPosition === "after" ? "drop-after" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onDragOver={(e) => {
        if (!cardRef.current) return;
        const rect = cardRef.current.getBoundingClientRect();
        const after = e.clientX > rect.left + rect.width / 2;
        onDragOverPanel(e, item.id, after);
      }}
      onDrop={(e) => onDropOnPanel(e, item.id)}
    >
      <header
        className="panel-card-header"
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", item.id);
          e.dataTransfer.effectAllowed = "move";
          onDragStartPanel(item.id);
        }}
        onDragEnd={onDragEndPanel}
      >
        <div className="panel-card-title-group">
          <span className="drag-grip" title="Drag to reorder or drop onto a tab" aria-hidden="true">
            ⋮⋮
          </span>
          <h2>{def.title}</h2>
        </div>
        <div
          className="panel-card-actions"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="panel-action-btn"
            title={
              activeColSpan >= gridCols
                ? `Switch to half width (${Math.max(minSpan, Math.round(gridCols / 2))} cols)`
                : `Expand to full width (${gridCols} cols)`
            }
            onClick={handleToggleWidth}
          >
            {activeColSpan}/{gridCols}
          </button>
          {item.height != null && (
            <button
              type="button"
              className="panel-action-btn"
              title="Reset panel height to auto"
              onClick={handleResetHeight}
            >
              Auto H
            </button>
          )}
          <select
            className="panel-tab-select"
            aria-label={`Move ${def.title} to another tab`}
            title="Move panel to another tab"
            value={tabId}
            onChange={(e) => onMoveToTab(item.id, e.target.value)}
          >
            {tabs.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="panel-action-btn panel-action-hide"
            title="Hide panel (re-enable in Customize)"
            onClick={() => onHide(item.id)}
          >
            &times;
          </button>
        </div>
      </header>

      <div className="panel-card-body">
        <PanelComponent />
      </div>

      {resizePreview && (
        <div className="resize-badge">
          {resizePreview.colSpan}/{gridCols} cols
          {resizePreview.height != null ? ` · ${resizePreview.height}px` : ""}
        </div>
      )}

      <div
        className="resize-handle resize-handle-e"
        title="Drag to resize width"
        onPointerDown={(e) => startResize("x", e)}
      />
      <div
        className="resize-handle resize-handle-s"
        title="Drag to resize height (double-click to auto-fit)"
        onPointerDown={(e) => startResize("y", e)}
        onDoubleClick={handleResetHeight}
      />
      <div
        className="resize-handle resize-handle-se"
        title="Drag to resize width & height (double-click to auto-fit height)"
        onPointerDown={(e) => startResize("xy", e)}
        onDoubleClick={handleResetHeight}
      />
    </article>
  );
}
