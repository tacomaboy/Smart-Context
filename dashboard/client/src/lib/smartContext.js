import { antigravityModelWeight, antigravityWeightedCost, weightedCost } from "./burndown.js";

export function providerForRecord(r) {
  const model = r?.model || "";
  if (/^gemini/i.test(model)) return "antigravity";
  if (r?.provider === "codex" || /^gpt|^o\d|codex/i.test(model)) return "codex";
  return "claude";
}

export function contextMetrics(r) {
  const upstreamPrompt = (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0);
  const rawTrimmed = Math.max(0, (r.estBefore ?? 0) - (r.estAfter ?? 0));
  const isShadow = r.mode === "shadow";

  let sent;
  let trimmed;
  let original;

  if (upstreamPrompt > 0) {
    if (isShadow) {
      original = upstreamPrompt;
      trimmed = Math.min(upstreamPrompt, rawTrimmed);
      sent = Math.max(0, upstreamPrompt - trimmed);
    } else {
      sent = upstreamPrompt;
      trimmed = rawTrimmed;
      original = sent + trimmed;
    }
  } else {
    sent = r.estAfter ?? 0;
    trimmed = rawTrimmed;
    original = Math.max(sent, r.estBefore ?? sent);
  }

  const pctSaved = original > 0 ? (trimmed / original) * 100 : 0;
  return { sent, trimmed, original, isShadow, pctSaved };
}

export function claudeModelWeight(model) {
  const m = (model || "").toLowerCase();
  if (m.includes("opus") || m.includes("fable")) return 5;
  if (m.includes("haiku")) return 0.25;
  return 1;
}

export function savedWeightedCost(r) {
  if (r?.mode !== "prune") return 0;
  const trimmed = Math.max(0, (r.estBefore ?? 0) - (r.estAfter ?? 0));
  if (!trimmed) return 0;
  const provider = providerForRecord(r);
  if (provider === "claude") {
    return claudeModelWeight(r.model) * trimmed * (r.outcome === "replayed" ? 0.1 : 1.25);
  }
  if (provider === "codex") {
    return trimmed * (r.outcome === "replayed" ? 0.1 : 1.0);
  }
  if (provider === "antigravity") {
    return antigravityModelWeight(r.model) * trimmed * (r.outcome === "replayed" ? 0.1 : 1.0);
  }
  return 0;
}

export function codexUsageWeightedCost(r) {
  const input = r.inputTokens ?? 0;
  const cached = r.cachedInputTokens ?? 0;
  const output = r.outputTokens ?? 0;
  return Math.max(0, input - cached) + cached * 0.1 + output * 5;
}

export function scActualWeightedCost(r) {
  const provider = providerForRecord(r);
  if (provider === "claude") {
    return (
      claudeModelWeight(r.model) *
      ((r.inputTokens ?? 0) +
        (r.outputTokens ?? 0) * 5 +
        (r.cacheWriteTokens ?? 0) * 1.25 +
        (r.cacheReadTokens ?? 0) * 0.1)
    );
  }
  if (provider === "codex") {
    return (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) * 0.1 + (r.outputTokens ?? 0) * 5;
  }
  return 0;
}

export function computeWithoutSmartContext({
  provider,
  window,
  actualPoints,
  usageRecords,
  scRecords,
  ceiling,
}) {
  const empty = {
    series: [],
    savedPctPoints: 0,
    totalSavedTokens: 0,
    trimmedCount: 0,
    replayedCount: 0,
    wouldHitLimit: false,
    withoutRemaining: null,
  };

  if (!window || !Array.isArray(actualPoints) || actualPoints.length === 0) return empty;

  const pruneRows = (scRecords ?? [])
    .filter(
      (r) =>
        providerForRecord(r) === provider &&
        r.mode === "prune" &&
        r.ts >= window.start &&
        r.ts <= window.end,
    )
    .sort((a, b) => a.ts - b.ts);

  let totalSavedCost = 0;
  let totalSavedTokens = 0;
  let trimmedCount = 0;
  let replayedCount = 0;
  const cumTimeline = [];

  for (const r of pruneRows) {
    const tokensSaved = Math.max(0, (r.estBefore ?? 0) - (r.estAfter ?? 0));
    const cost = savedWeightedCost(r);
    if (tokensSaved > 0) {
      totalSavedTokens += tokensSaved;
      if (r.outcome === "replayed") replayedCount++;
      else trimmedCount++;
    }
    if (cost > 0) {
      totalSavedCost += cost;
      cumTimeline.push({ ts: r.ts, cumSaved: totalSavedCost });
    }
  }

  if (totalSavedCost <= 0) {
    return { ...empty, totalSavedTokens, trimmedCount, replayedCount };
  }

  const lastPoint = actualPoints[actualPoints.length - 1];
  let rate;

  if (ceiling && ceiling > 0) {
    rate = 100 / ceiling;
  } else {
    const latestUsed = Math.max(0, 100 - lastPoint.remaining);
    const costFn =
      provider === "codex"
        ? codexUsageWeightedCost
        : provider === "antigravity"
          ? antigravityWeightedCost
          : weightedCost;
    let transcriptCost = 0;
    for (const r of usageRecords ?? []) {
      if (r.ts >= window.start && r.ts <= lastPoint.ts) {
        transcriptCost += costFn(r);
      }
    }
    let proxyCost = 0;
    for (const r of scRecords ?? []) {
      if (providerForRecord(r) === provider && r.ts >= window.start && r.ts <= lastPoint.ts) {
        proxyCost += scActualWeightedCost(r);
      }
    }
    const actualCost = Math.max(transcriptCost, proxyCost);
    if (latestUsed <= 0 || actualCost <= 0) {
      return { ...empty, totalSavedTokens, trimmedCount, replayedCount };
    }
    rate = latestUsed / actualCost;
  }

  // Walk cumulative saved cost alongside sorted actualPoints.
  const sortedActual = [...actualPoints].sort((a, b) => a.ts - b.ts);
  let idx = 0;
  let currentSaved = 0;
  const series = sortedActual.map((p) => {
    while (idx < cumTimeline.length && cumTimeline[idx].ts <= p.ts) {
      currentSaved = cumTimeline[idx].cumSaved;
      idx++;
    }
    return {
      ts: p.ts,
      withoutSc: Math.max(0, p.remaining - currentSaved * rate),
    };
  });

  const totalExtraPct = totalSavedCost * rate;
  const lastRemaining = sortedActual[sortedActual.length - 1].remaining;
  const withoutRemaining = Math.max(0, lastRemaining - totalExtraPct);
  const wouldHitLimit = 100 - lastRemaining + totalExtraPct >= 100;
  const savedPctPoints = Math.min(100, totalExtraPct);

  return {
    series,
    savedPctPoints,
    totalSavedTokens,
    trimmedCount,
    replayedCount,
    wouldHitLimit,
    withoutRemaining,
  };
}
