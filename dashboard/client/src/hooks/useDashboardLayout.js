import { useCallback, useEffect, useRef, useState } from "react";
import {
  GRID_COL_OPTIONS,
  createDefaultLayout,
  createDefaultTabItems,
  minSpanForPanel,
  normalizeCanvasWidth,
  normalizeLayout,
} from "../lib/layoutDefaults";
import { PANELS_BY_ID } from "../lib/panelRegistry";

const STORAGE_KEY = "llm-usage-dash-layout-v1";

function loadCachedLayout() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultLayout();
    return normalizeLayout(JSON.parse(raw));
  } catch {
    return createDefaultLayout();
  }
}

function cacheLayout(layout) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // ignore storage quota errors
  }
}

export function useDashboardLayout() {
  const [layout, setLayout] = useState(loadCachedLayout);
  const [saveState, setSaveState] = useState("idle"); // idle | saving | saved | offline
  const saveTimerRef = useRef(null);

  // Load authoritative layout from server on mount.
  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/layout")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (data.layout) {
          const normalized = normalizeLayout(data.layout);
          setLayout(normalized);
          cacheLayout(normalized);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const persistToServer = useCallback((nextLayout) => {
    cacheLayout(nextLayout);
    setSaveState("saving");
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      fetch("/dashboard-api/layout", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(nextLayout),
      })
        .then((res) => {
          setSaveState(res.ok ? "saved" : "offline");
        })
        .catch(() => {
          setSaveState("offline");
        });
    }, 300);
  }, []);

  useEffect(() => () => clearTimeout(saveTimerRef.current), []);

  const updateLayout = useCallback(
    (updater, { persist = true } = {}) => {
      setLayout((prev) => {
        const next = updater(prev);
        if (next === prev) return prev;
        if (persist) persistToServer(next);
        else cacheLayout(next);
        return next;
      });
    },
    [persistToServer],
  );

  const setActiveTab = useCallback(
    (tabId) => {
      updateLayout((prev) => {
        if (prev.activeTab === tabId || !prev.tabs.some((t) => t.id === tabId)) return prev;
        return { ...prev, activeTab: tabId };
      });
    },
    [updateLayout],
  );

  const setCanvasWidth = useCallback(
    (width) => {
      const nextWidth = normalizeCanvasWidth(width);
      updateLayout((prev) => {
        if (prev.canvasWidth === nextWidth) return prev;
        return { ...prev, canvasWidth: nextWidth };
      });
    },
    [updateLayout],
  );

  const setGridCols = useCallback(
    (cols) => {
      const nextCols = Number(cols);
      if (!GRID_COL_OPTIONS.includes(nextCols)) return;
      updateLayout((prev) => {
        if (prev.gridCols === nextCols) return prev;
        const tabs = prev.tabs.map((tab) => ({
          ...tab,
          items: tab.items.map((item) => {
            const def = PANELS_BY_ID[item.id];
            const minSpan = minSpanForPanel(def, nextCols);
            const scaled = Math.round((item.colSpan / prev.gridCols) * nextCols);
            return {
              ...item,
              colSpan: Math.min(nextCols, Math.max(minSpan, scaled)),
            };
          }),
        }));
        return { ...prev, gridCols: nextCols, tabs };
      });
    },
    [updateLayout],
  );

  const reorderInTab = useCallback(
    (tabId, draggedId, targetId, placeAfter = false) => {
      if (!draggedId || !targetId || draggedId === targetId) return;
      updateLayout((prev) => {
        const tabs = prev.tabs.map((tab) => {
          if (tab.id !== tabId) return tab;
          const fromIdx = tab.items.findIndex((i) => i.id === draggedId);
          const targetIdx = tab.items.findIndex((i) => i.id === targetId);
          if (fromIdx === -1 || targetIdx === -1) return tab;
          const nextItems = [...tab.items];
          const [moved] = nextItems.splice(fromIdx, 1);
          const newTargetIdx = nextItems.findIndex((i) => i.id === targetId);
          const insertAt = placeAfter ? newTargetIdx + 1 : newTargetIdx;
          nextItems.splice(insertAt, 0, moved);
          return { ...tab, items: nextItems };
        });
        return { ...prev, tabs };
      });
    },
    [updateLayout],
  );

  const resizePanel = useCallback(
    (tabId, panelId, patch) => {
      updateLayout((prev) => {
        const def = PANELS_BY_ID[panelId];
        const minSpan = minSpanForPanel(def, prev.gridCols);
        const tabs = prev.tabs.map((tab) => {
          if (tab.id !== tabId) return tab;
          const items = tab.items.map((item) => {
            if (item.id !== panelId) return item;
            const nextSpan =
              patch.colSpan !== undefined
                ? Math.min(prev.gridCols, Math.max(minSpan, Math.round(patch.colSpan)))
                : item.colSpan;
            const nextHeight =
              patch.height !== undefined
                ? patch.height == null
                  ? null
                  : Math.min(1600, Math.max(200, Math.round(patch.height)))
                : item.height;
            return { ...item, colSpan: nextSpan, height: nextHeight };
          });
          return { ...tab, items };
        });
        return { ...prev, tabs };
      });
    },
    [updateLayout],
  );

  const movePanelToTab = useCallback(
    (panelId, targetTabId, { switchTab = false } = {}) => {
      updateLayout((prev) => {
        if (!prev.tabs.some((t) => t.id === targetTabId)) return prev;
        let existingItem = null;
        for (const tab of prev.tabs) {
          const found = tab.items.find((i) => i.id === panelId);
          if (found) {
            existingItem = found;
            if (tab.id === targetTabId) return prev;
            break;
          }
        }
        const def = PANELS_BY_ID[panelId];
        if (!def) return prev;
        const minSpan = minSpanForPanel(def, prev.gridCols);
        const defaultSpan = Math.min(
          prev.gridCols,
          Math.max(minSpan, Math.round((def.defaultColSpan / 12) * prev.gridCols)),
        );
        const itemToPlace = existingItem ?? { id: def.id, colSpan: defaultSpan, height: null };
        const tabs = prev.tabs.map((tab) => {
          const filtered = tab.items.filter((i) => i.id !== panelId);
          if (tab.id === targetTabId) {
            return { ...tab, items: [...filtered, itemToPlace] };
          }
          return { ...tab, items: filtered };
        });
        return { ...prev, activeTab: switchTab ? targetTabId : prev.activeTab, tabs };
      });
    },
    [updateLayout],
  );

  const hidePanel = useCallback(
    (panelId) => {
      updateLayout((prev) => ({
        ...prev,
        tabs: prev.tabs.map((tab) => ({
          ...tab,
          items: tab.items.filter((i) => i.id !== panelId),
        })),
      }));
    },
    [updateLayout],
  );

  const resetTab = useCallback(
    (tabId) => {
      updateLayout((prev) => {
        const defaults = createDefaultTabItems(tabId, prev.gridCols);
        const defaultIds = new Set(defaults.map((d) => d.id));
        const tabs = prev.tabs.map((tab) => {
          if (tab.id === tabId) return { ...tab, items: defaults };
          return { ...tab, items: tab.items.filter((i) => !defaultIds.has(i.id)) };
        });
        return { ...prev, tabs };
      });
    },
    [updateLayout],
  );

  const resetAll = useCallback(() => {
    const fresh = createDefaultLayout();
    setLayout(fresh);
    persistToServer(fresh);
  }, [persistToServer]);

  return {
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
  };
}
