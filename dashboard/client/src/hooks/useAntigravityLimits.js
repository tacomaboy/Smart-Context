import { useCallback, useEffect, useState } from "react";
import { subscribe } from "../lib/wsClient";

export const DEFAULT_AG_LIMITS = {
  planLabel: "Estimated",
  fiveHourCeiling: 25_000_000,
  weeklyCeiling: 150_000_000,
  customFiveHour: false,
  customWeekly: false,
};

export function useAntigravityLimits() {
  const [limits, setLimits] = useState(DEFAULT_AG_LIMITS);

  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/antigravity-limits")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data === "object") {
          setLimits({ ...DEFAULT_AG_LIMITS, ...data });
        }
      })
      .catch(() => {});

    const unsubscribe = subscribe("antigravity-limits", (data) => {
      if (data && typeof data === "object") {
        setLimits({ ...DEFAULT_AG_LIMITS, ...data });
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const saveLimits = useCallback(
    async (patch) => {
      const next = { ...limits, ...patch };
      setLimits(next);
      try {
        const res = await fetch("/dashboard-api/antigravity-limits", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.limits) setLimits({ ...DEFAULT_AG_LIMITS, ...data.limits });
      } catch {
        // local state already updated optimistically
      }
    },
    [limits],
  );

  const markLimitHit = useCallback(async (windowType = "five_hour") => {
    try {
      await fetch("/dashboard-api/antigravity-rate-limits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ windowType }),
      });
    } catch {
      // ignore network error
    }
  }, []);

  return { limits, saveLimits, markLimitHit };
}
