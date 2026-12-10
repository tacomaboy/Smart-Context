import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { append, readLast } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const CLAUDE_JSON = path.join(os.homedir(), ".claude.json");
// ~/.claude.json also holds the user's email and name, so only the rate-limit
// tier field is read, and it is never logged, stored or returned.
const POLL_MS = Number(process.env.CLAUDE_PLAN_POLL_INTERVAL_MS || 300000);

function readTier() {
  try {
    const data = fs.readFileSync(CLAUDE_JSON, "utf8");
    const json = JSON.parse(data);
    const account = json.oauthAccount ?? {};
    const tier = account.organizationRateLimitTier ?? account.userRateLimitTier ?? null;
    return typeof tier === "string" && tier.trim() !== "" ? tier : null;
  } catch {
    return null;
  }
}

export function startClaudePlanWatcher() {
  let lastTier = readLast("claude-plan", 1)[0]?.tier ?? null;

  function check() {
    const tier = readTier();
    if (tier === null || tier === lastTier) return;
    lastTier = tier;
    const record = { ts: Date.now(), tier, source: "observed" };
    append("claude-plan", record);
    broadcast("claude-plan", record);
  }

  check();
  const timer = setInterval(check, POLL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
