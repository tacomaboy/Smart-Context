import { useEffect, useMemo, useState } from "react";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { subscribe } from "../../../lib/wsClient";
import { formatCount } from "../../../lib/format";
import { providerForRecord, savedWeightedCost, scActualWeightedCost } from "../../../lib/smartContext";
import { ChartBox } from "../../shared/ChartBox";

const MIN30_MS = 30 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const RANGES = {
  "5h": {
    bucketMs: MIN30_MS,
    buckets: 10,
    labelFn: (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
  },
  "24h": {
    bucketMs: HOUR_MS,
    buckets: 24,
    labelFn: (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric" }),
  },
  "7d": {
    bucketMs: DAY_MS,
    buckets: 7,
    labelFn: (ts) => new Date(ts).toLocaleDateString([], { weekday: "short" }),
  },
};

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

const fmtPct = (v) => {
  const pct = v * 100;
  return pct >= 10 ? pct.toFixed(0) : pct.toFixed(1);
};

const interp = (points, field, x) => {
  if (!points || points.length === 0) return null;
  const sorted = [...points].sort((a, b) => a.cut - b.cut);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (x <= first.cut) return first[field];
  if (x >= last.cut) return last[field];
  let a, b;
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i].cut <= x && sorted[i + 1].cut >= x) {
      a = sorted[i];
      b = sorted[i + 1];
      break;
    }
  }
  if (!a || !b) return null;
  const t = (x - a.cut) / (b.cut - a.cut);
  return a[field] + t * (b[field] - a[field]);
};

const projectSavings = (savings, keepbench, localModel) => {
  if (!savings || !savings.results || savings.results.length === 0) return null;
  let row = (keepbench || []).find((r) => r.model && r.model.startsWith(localModel + " [production]")) || null;
  if (!row) row = (keepbench || []).find((r) => r.model && r.model.startsWith(localModel)) || null;
  if (!row) return null;
  const cut = row.avg_safe_cut;
  if (typeof cut !== "number") return null;
  return {
    cut,
    keptAnswer: row.kept_answer,
    cases: row.cases,
    days: savings.results[0].days,
    providers: savings.results
      .map((r) => {
        if (!r.by_cut || r.by_cut.length === 0) return null;
        return {
          provider: r.provider,
          costSaved: interp(r.by_cut, "pct_cost_saved", cut),
          tokensSaved: interp(r.by_cut, "pct_prompt_tokens_saved", cut),
        };
      })
      .filter(Boolean),
  };
};

export function SmartContextPanel() {
  const records = useLiveSeries("/dashboard-api/smartcontext-requests", "smartcontext-requests", 50000);
  const [health, setHealth] = useState(null);
  const [range, setRange] = useState("24h");
  const [now, setNow] = useState(Date.now());
  const [savings, setSavings] = useState(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/dashboard-api/smartcontext-health")
      .then((res) => res.json())
      .then((h) => {
        if (!cancelled) setHealth((prev) => prev ?? h);
      })
      .catch(() => {});
    const unsubscribe = subscribe("smartcontext-health", (h) => setHealth(h));
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetch("/dashboard-api/smartcontext-savings")
        .then((res) => res.json())
        .then((s) => {
          if (!cancelled) setSavings(s);
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 10 * 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const { bucketMs, buckets, labelFn } = RANGES[range];

  const stats = useMemo(() => {
    const windowStart = now - buckets * bucketMs;
    const inWindow = records.filter((r) => r.ts >= windowStart);

    let claude = 0;
    let codex = 0;
    let gemini = 0;
    let trimmed = 0;
    let replayed = 0;
    let passedThrough = 0;
    let saved = 0;
    let estBefore = 0;
    let anyPrune = false;
    let cacheRead = 0;
    let promptTokens = 0;
    let savedWeight = 0;
    let actualWeight = 0;
    const latencies = [];
    const bucketed = new Map();

    for (const r of inWindow) {
      const prov = providerForRecord(r);
      if (prov === "codex") codex++;
      else if (prov === "antigravity") gemini++;
      else claude++;

      trimmed += r.blocksFiltered ?? 0;
      if (r.outcome === "replayed") replayed++;
      if (r.outcome === "passed-through") passedThrough++;
      if (r.mode === "prune") anyPrune = true;
      saved += Math.max(0, (r.estBefore ?? 0) - (r.estAfter ?? 0));
      estBefore += r.estBefore ?? 0;
      cacheRead += r.cacheReadTokens ?? 0;
      promptTokens += (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0);
      savedWeight += savedWeightedCost(r);
      actualWeight += scActualWeightedCost(r);
      if ((r.localModelUsed || r.outcome === "passed-through") && typeof r.latencyMs === "number") {
        latencies.push(r.latencyMs);
      }
      const key = Math.floor(r.ts / bucketMs) * bucketMs;
      const bucket = bucketed.get(key) ?? { Claude: 0, Codex: 0, Gemini: 0 };
      if (prov === "codex") bucket.Codex++;
      else if (prov === "antigravity") bucket.Gemini++;
      else bucket.Claude++;
      bucketed.set(key, bucket);
    }

    const endBucket = Math.floor(now / bucketMs) * bucketMs;
    const chartData = [];
    for (let i = buckets - 1; i >= 0; i--) {
      const key = endBucket - i * bucketMs;
      chartData.push({ key, label: labelFn(key), ...(bucketed.get(key) ?? { Claude: 0, Codex: 0, Gemini: 0 }) });
    }

    const weightedSavedPct =
      actualWeight + savedWeight > 0 ? (savedWeight / (actualWeight + savedWeight)) * 100 : 0;

    return {
      total: inWindow.length,
      claude,
      codex,
      gemini,
      trimmed,
      replayed,
      passedThrough,
      saved,
      savedPct: estBefore ? (saved / estBefore) * 100 : 0,
      weightedSavedPct,
      anyPrune,
      cachePct: promptTokens ? (cacheRead / promptTokens) * 100 : 0,
      latMedian: median(latencies),
      latMax: latencies.length ? Math.max(...latencies) : null,
      chartData,
    };
  }, [records, now, bucketMs, buckets, labelFn]);

  const down = health && health.ok === false;
  const badgeText = !health
    ? null
    : down
      ? "DOWN"
      : `${String(health.mode || "unknown").toUpperCase()}${health.localModel ? ` · ${health.localModel}` : ""}`;

  const projection = savings ? projectSavings(savings.savings, savings.keepbench, savings.local_model) : null;
  const projectionPrefix = health?.mode === "prune" ? "Projection — compare with the live tiles above. " : "";

  return (
    <>
      <div className="panel-toolbar">
        <div className="panel-toolbar-badges">
          {badgeText && (
            <span className="badge" style={down ? { color: "var(--bad)", borderColor: "var(--bad)" } : undefined}>
              {badgeText}
            </span>
          )}
          {health && !down && health.localModelAvailable === false && (
            <span className="muted" style={{ fontSize: "0.75rem" }}>
              model not loaded
            </span>
          )}
        </div>
        <div className="range-toggle">
          {Object.keys(RANGES).map((key) => (
            <button key={key} className={key === range ? "active" : ""} onClick={() => setRange(key)}>
              {key}
            </button>
          ))}
        </div>
      </div>
      <p className="muted">
        Local proxy that trims oversized tool outputs with a local model before they reach Anthropic or OpenAI. Covers
        Codex, Claude Code in a terminal, and Claude desktop Code-tab sessions. Shadow mode only measures.
      </p>

      {records.length === 0 ? (
        <p className="muted">No traffic through Smart Context yet.</p>
      ) : (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat-value">{stats.total}</div>
              <div className="stat-label">Requests</div>
              <div className="stat-sub muted">
                {stats.claude} Claude / {stats.codex} Codex
                {stats.gemini > 0 ? ` / ${stats.gemini} Gemini` : ""}
              </div>
            </div>
            <div className="stat">
              <div className="stat-value">{stats.trimmed}</div>
              <div className="stat-label">Trimmed</div>
              <div className="stat-sub muted">{stats.replayed} requests replayed earlier trims</div>
            </div>
            <div className="stat">
              <div className="stat-value">{formatCount(stats.saved)}</div>
              <div className="stat-label">Est. tokens saved</div>
              <div className="stat-sub muted">
                {health?.mode === "shadow" || (!health && !stats.anyPrune)
                  ? "measuring only"
                  : `${stats.savedPct.toFixed(1)}% prompt · ~${stats.weightedSavedPct.toFixed(1)}% weighted usage`}
              </div>
            </div>
            <div className="stat">
              <div className="stat-value">{stats.cachePct.toFixed(0)}%</div>
              <div className="stat-label">Cache reads</div>
              <div className="stat-sub muted">of prompt tokens</div>
            </div>
            <div className="stat">
              <div className="stat-value">
                {stats.latMedian == null ? "--" : `${seconds(stats.latMedian)} / ${seconds(stats.latMax)}`}
              </div>
              <div className="stat-label">Added latency (median / max)</div>
              <div className="stat-sub muted">{stats.passedThrough} passed through untrimmed</div>
            </div>
          </div>
          {projection ? (
            <div className="stat-row">
              {projection.providers.map((p) => (
                <div key={p.provider} className="stat">
                  <div className="stat-value">{fmtPct(p.costSaved)}%</div>
                  <div className="stat-label">
                    {p.provider === "codex" ? "Projected · Codex" : "Projected · Claude Code"}
                  </div>
                  <div className="stat-sub muted">{fmtPct(p.tokensSaved)}% of prompt tokens</div>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">
              No projection yet: run tools/keepbench.py and tools/savings_estimate.py in Smart Context.
            </p>
          )}
          {projection && (
            <p className="muted">
              {projectionPrefix}If trimming is on: {savings.local_model} cuts {fmtPct(projection.cut)}% of each big
              tool output and kept the answer in {projection.keptAnswer}/{projection.cases} test cases
              (tools/keepbench.py); replayed over the last {projection.days} days of your real sessions
              (tools/savings_estimate.py). Usage share at API prices; on a flat plan this is limit headroom, not
              dollars.
            </p>
          )}
          <ChartBox height={220}>
            <BarChart data={stats.chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="label" />
              <YAxis allowDecimals={false} width={44} />
              <Tooltip />
              <Legend />
              <Bar dataKey="Claude" stackId="a" fill="var(--tier-sonnet)" isAnimationActive={false} />
              <Bar dataKey="Codex" stackId="a" fill="var(--tier-gpt)" isAnimationActive={false} />
              {stats.gemini > 0 && (
                <Bar dataKey="Gemini" stackId="a" fill="var(--tier-antigravity)" isAnimationActive={false} />
              )}
            </BarChart>
          </ChartBox>
        </>
      )}
    </>
  );
}
