import { PANEL_META } from "./panelMeta.js";
import { UsageBurnRatePanel } from "../components/panels/usage/UsageBurnRatePanel";
import { ModelUsagePanel } from "../components/panels/usage/ModelUsagePanel";
import { AntigravityUsagePanel } from "../components/panels/usage/AntigravityUsagePanel";
import { ClaudeCodeUsagePanel } from "../components/panels/usage/ClaudeCodeUsagePanel";
import { CodexUsagePanel } from "../components/panels/usage/CodexUsagePanel";
import { DeepSeekUsagePanel } from "../components/panels/usage/DeepSeekUsagePanel";
import { ClaudeBurndownPanel } from "../components/panels/limits/ClaudeBurndownPanel";
import { CodexBurndownPanel } from "../components/panels/limits/CodexBurndownPanel";
import { AntigravityBurndownPanel } from "../components/panels/limits/AntigravityBurndownPanel";
import { ClaudePlanLimitsPanel } from "../components/panels/limits/ClaudePlanLimitsPanel";
import { CodexRateLimitPanel } from "../components/panels/limits/CodexRateLimitPanel";
import { AntigravityPlanLimitsPanel } from "../components/panels/limits/AntigravityPlanLimitsPanel";
import { DeepSeekBalancePanel } from "../components/panels/limits/DeepSeekBalancePanel";
import { SmartContextPanel } from "../components/panels/smartcontext/SmartContextPanel";
import { SmartContextModelsPanel } from "../components/panels/smartcontext/SmartContextModelsPanel";
import { SmartContextTimelinePanel } from "../components/panels/smartcontext/SmartContextTimelinePanel";
import { OllamaPerfPanel } from "../components/panels/local/OllamaPerfPanel";
import { OllamaRequestsPanel } from "../components/panels/local/OllamaRequestsPanel";
import { GpuUsagePanel } from "../components/panels/local/GpuUsagePanel";
import { GpuMemoryPanel } from "../components/panels/local/GpuMemoryPanel";
import { GpuEnergyPanel } from "../components/panels/local/GpuEnergyPanel";
import { EnsemblePresetPanel } from "../components/panels/tuning/EnsemblePresetPanel";
import { EnsembleAgentsPanel } from "../components/panels/tuning/EnsembleAgentsPanel";
import { EnsembleRulesPanel } from "../components/panels/tuning/EnsembleRulesPanel";

const COMPONENTS_BY_ID = {
  "usage-burn-rate": UsageBurnRatePanel,
  "model-usage": ModelUsagePanel,
  "antigravity-usage": AntigravityUsagePanel,
  "claude-code-usage": ClaudeCodeUsagePanel,
  "codex-usage": CodexUsagePanel,
  "deepseek-usage": DeepSeekUsagePanel,
  "burndown-claude": ClaudeBurndownPanel,
  "burndown-codex": CodexBurndownPanel,
  "burndown-antigravity": AntigravityBurndownPanel,
  "claude-plan-limits": ClaudePlanLimitsPanel,
  "codex-rate-limits": CodexRateLimitPanel,
  "antigravity-plan-limits": AntigravityPlanLimitsPanel,
  "deepseek-balance": DeepSeekBalancePanel,
  smartcontext: SmartContextPanel,
  "smartcontext-models": SmartContextModelsPanel,
  "smartcontext-timeline": SmartContextTimelinePanel,
  "ollama-perf": OllamaPerfPanel,
  "gpu-usage": GpuUsagePanel,
  "gpu-memory": GpuMemoryPanel,
  "ollama-requests": OllamaRequestsPanel,
  "gpu-energy": GpuEnergyPanel,
  "ensemble-preset": EnsemblePresetPanel,
  "ensemble-agents": EnsembleAgentsPanel,
  "ensemble-rules": EnsembleRulesPanel,
};

export const PANELS = PANEL_META.map((meta) => ({
  ...meta,
  Component: COMPONENTS_BY_ID[meta.id],
}));

export const PANELS_BY_ID = Object.fromEntries(PANELS.map((p) => [p.id, p]));
