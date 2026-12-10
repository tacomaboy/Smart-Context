import { useCallback, useState } from "react";

const PREFIX = "llm-usage-dash-pref:";

function isAllowed(value, allowedValues) {
  return !allowedValues || allowedValues.includes(value);
}

export function usePersistedState(key, defaultValue, allowedValues = null) {
  const storageKey = `${PREFIX}${key}`;

  const [value, setValue] = useState(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw == null) return defaultValue;
      const parsed = JSON.parse(raw);
      return isAllowed(parsed, allowedValues) ? parsed : defaultValue;
    } catch {
      return defaultValue;
    }
  });

  const setPersisted = useCallback(
    (updater) => {
      setValue((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        const resolved = isAllowed(next, allowedValues) ? next : defaultValue;
        try {
          localStorage.setItem(storageKey, JSON.stringify(resolved));
        } catch {
          // ignore storage quota or private-mode errors
        }
        return resolved;
      });
    },
    [storageKey, allowedValues, defaultValue],
  );

  return [value, setPersisted];
}
