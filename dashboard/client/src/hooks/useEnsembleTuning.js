import { useCallback, useEffect, useState } from "react";
import { onReconnect, subscribe } from "../lib/wsClient";

let sharedPayload = null;
let sharedLoading = true;
let sharedSaving = false;
let sharedError = null;
let initialized = false;
let inflightFetch = null;
const subscribers = new Set();

function notify() {
  const snap = {
    payload: sharedPayload,
    loading: sharedLoading,
    saving: sharedSaving,
    error: sharedError,
  };
  for (const fn of subscribers) fn(snap);
}

async function fetchTuning() {
  if (inflightFetch) return inflightFetch;
  inflightFetch = fetch("/dashboard-api/ensemble/tuning")
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then((data) => {
      sharedPayload = data;
      sharedError = null;
      sharedLoading = false;
      notify();
      return data;
    })
    .catch((err) => {
      sharedError = String(err?.message || err);
      sharedLoading = false;
      notify();
      return null;
    })
    .finally(() => {
      inflightFetch = null;
    });
  return inflightFetch;
}

function ensureSubscribed() {
  if (initialized) return;
  initialized = true;
  fetchTuning();
  subscribe("ensemble-tuning", (data) => {
    if (data && typeof data === "object" && data.tuning) {
      sharedPayload = data;
      sharedError = null;
      sharedLoading = false;
      notify();
    }
  });
  onReconnect(() => {
    fetchTuning();
  });
}

async function mutate(url, method, body) {
  sharedSaving = true;
  sharedError = null;
  notify();
  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (data?.tuning) sharedPayload = data;
    return data;
  } catch (err) {
    sharedError = String(err?.message || err);
    return null;
  } finally {
    sharedSaving = false;
    notify();
  }
}

export function useEnsembleTuning() {
  const [state, setState] = useState(() => ({
    payload: sharedPayload,
    loading: sharedLoading,
    saving: sharedSaving,
    error: sharedError,
  }));

  useEffect(() => {
    ensureSubscribed();
    subscribers.add(setState);
    setState({
      payload: sharedPayload,
      loading: sharedLoading,
      saving: sharedSaving,
      error: sharedError,
    });
    return () => subscribers.delete(setState);
  }, []);

  const saveTuning = useCallback(async (nextTuning) => {
    return mutate("/dashboard-api/ensemble/tuning", "PUT", nextTuning);
  }, []);

  const applyPreset = useCallback(async (preset) => {
    return mutate("/dashboard-api/ensemble/tuning/preset", "POST", { preset });
  }, []);

  const setAgentCooldown = useCallback(async (agentId, patch) => {
    return mutate(`/dashboard-api/ensemble/tuning/agent/${encodeURIComponent(agentId)}/cooldown`, "POST", patch);
  }, []);

  const refresh = useCallback(async () => {
    return fetchTuning();
  }, []);

  return { ...state, saveTuning, applyPreset, setAgentCooldown, refresh };
}
