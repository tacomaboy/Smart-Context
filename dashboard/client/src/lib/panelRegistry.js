import { UsageBurnRatePanel } from "../components/panels/usage/UsageBurnRatePanel";
import { ModelUsagePanel } from "../components/panels/usage/ModelUsagePanel";
import { AntigravityUsagePanel } from "../components/panels/usage/AntigravityUsagePanel";
import { ClaudeCodeUsagePanel } from "../components/panels/usage/ClaudeCodeUsagePanel";
import { CodexUsagePanel } from "../components/panels/usage/CodexUsagePanel";
import { ClaudeBurndownPanel } from "../components/panels/limits/ClaudeBurndownPanel";
import { CodexBurndownPanel } from "../components/panels/limits/CodexBurndownPanel";
import { AntigravityBurndownPanel } from "../components/panels/limits/AntigravityBurndownPanel";
import { ClaudePlanLimitsPanel } from "../components/panels/limits/ClaudePlanLimitsPanel";
import { CodexRateLimitPanel } from "../components/panels/limits/CodexRateLimitPanel";
import { AntigravityPlanLimitsPanel } from "../components/panels/limits/AntigravityPlanLimitsPanel";
import { SmartContextPanel } from "../components/panels/smartcontext/SmartContextPanel";
import { SmartContextModelsPanel } from "../components/panels/smartcontext/SmartContextModelsPanel";
import { SmartContextTimelinePanel } from "../components/panels/smartcontext/SmartContextTimelinePanel";
import { OllamaPerfPanel } from "../components/panels/local/OllamaPerfPanel";
import { OllamaRequestsPanel } from "../components/panels/local/OllamaRequestsPanel";
import { GpuUsagePanel } from "../components/panels/local/GpuUsagePanel";
import { GpuEnergyPanel } from "../components/panels/local/GpuEnergyPanel";

export const PANELS = [
  // Usage
  {
    id: "usage-burn-rate",
    title: "Usage Burn Rate",
    description: "24h / 7d turns across Claude, Codex, Antigravity, and Ollama",
    defaultTab: "usage",
    defaultColSpan: 12,
    minColSpan: 3,
    Component: UsageBurnRatePanel,
  },
  {
    id: "model-usage",
    title: "Model & Agent Usage",
    description: "Rolling 8-hour turns per 30-minute window by model tier",
    defaultTab: "usage",
    defaultColSpan: 12,
    minColSpan: 3,
    Component: ModelUsagePanel,
  },
  {
    id: "antigravity-usage",
    title: "Antigravity Session Usage",
    description: "Daily token usage, cache hit ratio, and model breakdown for Antigravity",
    defaultTab: "usage",
    defaultColSpan: 6,
    minColSpan: 3,
    Component: AntigravityUsagePanel,
  },
  {
    id: "claude-code-usage",
    title: "Claude Code Session Usage",
    description: "Daily token usage and cache hit ratio from ~/.claude/projects",
    defaultTab: "usage",
    defaultColSpan: 6,
    minColSpan: 3,
    Component: ClaudeCodeUsagePanel,
  },
  {
    id: "codex-usage",
    title: "Codex (ChatGPT) Session Usage",
    description: "Daily token and reasoning usage from ~/.codex/sessions",
    defaultTab: "usage",
    defaultColSpan: 6,
    minColSpan: 3,
    Component: CodexUsagePanel,
  },

  // Limits
  {
    id: "burndown-claude",
    title: "Claude Rate Limit Burndown",
    description: "Claude 5-hour and weekly quota remaining vs. even-pace diagonal",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: ClaudeBurndownPanel,
  },
  {
    id: "burndown-codex",
    title: "Codex Rate Limit Burndown",
    description: "ChatGPT (Codex) 5-hour and weekly quota remaining vs. even-pace diagonal",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: CodexBurndownPanel,
  },
  {
    id: "burndown-antigravity",
    title: "Antigravity Rate Limit Burndown",
    description: "Antigravity 5-hour and weekly quota remaining vs. even-pace diagonal",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: AntigravityBurndownPanel,
  },
  {
    id: "claude-plan-limits",
    title: "Claude Plan Limits",
    description: "Anthropic 5h & weekly plan utilization meters and 7d history",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: ClaudePlanLimitsPanel,
  },
  {
    id: "codex-rate-limits",
    title: "ChatGPT Plan Limits (Codex)",
    description: "ChatGPT plan allowance meters and history reported by Codex",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: CodexRateLimitPanel,
  },
  {
    id: "antigravity-plan-limits",
    title: "Antigravity Plan Limits",
    description: "Estimated 5h & weekly Antigravity utilization meters and 7d history",
    defaultTab: "limits",
    defaultColSpan: 4,
    minColSpan: 3,
    Component: AntigravityPlanLimitsPanel,
  },

  // SmartContext
  {
    id: "smartcontext",
    title: "Smart Context",
    description: "Trimming proxy stats, token savings, latency, and projections",
    defaultTab: "smartcontext",
    defaultColSpan: 12,
    minColSpan: 4,
    Component: SmartContextPanel,
  },
  {
    id: "smartcontext-models",
    title: "Context Size by Model",
    description: "Active model context sizes sent vs. trimmed over 5h, 24h, or 7d",
    defaultTab: "smartcontext",
    defaultColSpan: 6,
    minColSpan: 4,
    Component: SmartContextModelsPanel,
  },
  {
    id: "smartcontext-timeline",
    title: "Context Size per Request",
    description: "Per-request context size over time showing sent vs. trimmed tokens",
    defaultTab: "smartcontext",
    defaultColSpan: 6,
    minColSpan: 4,
    Component: SmartContextTimelinePanel,
  },

  // LocalModels
  {
    id: "ollama-perf",
    title: "Local Models Live",
    description: "Loaded Ollama and coder models with GPU/CPU residency",
    defaultTab: "local",
    defaultColSpan: 6,
    minColSpan: 3,
    Component: OllamaPerfPanel,
  },
  {
    id: "gpu-usage",
    title: "GPU Usage",
    description: "Live nvidia-smi utilization, VRAM, temperature, and power draw",
    defaultTab: "local",
    defaultColSpan: 6,
    minColSpan: 3,
    Component: GpuUsagePanel,
  },
  {
    id: "ollama-requests",
    title: "Ollama Request Throughput",
    description: "Tokens/sec and recent requests routed through the dashboard proxy",
    defaultTab: "local",
    defaultColSpan: 12,
    minColSpan: 3,
    Component: OllamaRequestsPanel,
  },
  {
    id: "gpu-energy",
    title: "GPU Energy Use",
    description: "Continuous kWh integration over the past hour, day, week, and month",
    defaultTab: "local",
    defaultColSpan: 12,
    minColSpan: 3,
    Component: GpuEnergyPanel,
  },
];

export const PANELS_BY_ID = Object.fromEntries(PANELS.map((p) => [p.id, p]));
