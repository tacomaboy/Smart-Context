import { useEffect, useRef, useState } from "react";
import { onReconnect, subscribe } from "../lib/wsClient";

const RETRY_MS = 5000;

// Fetches history from `endpoint`, then appends live records pushed under
// `wsType` over the websocket, keeping at most `limit` most-recent entries.
//
// `limit` has to go to the server as well as capping the client array: every
// history route applies its own much smaller default when the query string
// omits it, so a panel asking for 200k records was silently charting only the
// newest few thousand.
export function useLiveSeries(endpoint, wsType, limit = 500) {
  const [data, setData] = useState([]);
  const limitRef = useRef(limit);
  limitRef.current = limit;

  // History loads until it succeeds, and again after every websocket reconnect.
  // Before 2026-12-01 a single failed load (the server briefly down) left a
  // panel showing only records pushed after it, e.g. 50 requests and no Codex
  // where 2,300 had been logged, until the page was refreshed.
  useEffect(() => {
    let cancelled = false;
    let retryTimer = null;
    const url = `${endpoint}${endpoint.includes("?") ? "&" : "?"}limit=${limit}`;
    const load = () => {
      clearTimeout(retryTimer);
      fetch(url)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((initial) => {
          if (!Array.isArray(initial)) throw new Error("history is not a list");
          if (cancelled) return;
          // Keep live records newer than the history, so nothing pushed while
          // the load was in flight is dropped or doubled.
          let newest = -Infinity;
          for (const r of initial) if (typeof r?.ts === "number" && r.ts > newest) newest = r.ts;
          setData((prev) =>
            [...initial, ...prev.filter((r) => !(typeof r?.ts === "number" && r.ts <= newest))].slice(
              -limitRef.current,
            ),
          );
        })
        .catch(() => {
          if (!cancelled) retryTimer = setTimeout(load, RETRY_MS);
        });
    };
    load();
    const unsubscribe = subscribe(wsType, (payload) => {
      setData((prev) => [...prev, payload].slice(-limitRef.current));
    });
    const unsubscribeReconnect = onReconnect(load);
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      unsubscribe();
      unsubscribeReconnect();
    };
  }, [endpoint, wsType, limit]);

  return data;
}
