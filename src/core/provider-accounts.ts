import type { AgentKind } from "./cdp-client.js";
import type { PanelSwitchOutcome } from "./claude-panel-model.js";
import { DEFAULT_USAGE_THROTTLE } from "./usage-throttle.js";

export type AccountProviderId = "claude" | "antigravity" | "codex";

export const CODEX_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type CodexEffortLevel = (typeof CODEX_EFFORT_LEVELS)[number];

export const CODEX_EFFORT_LABELS: Record<CodexEffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};

export interface CodexThrottle {
  enabled: boolean;
  threshold: number;
  model?: string;
  effort?: CodexEffortLevel;
}

export interface CodexSwitchRecord {
  at: number;
  percent: number;
  model?: string;
  effort?: CodexEffortLevel;
  results: PanelSwitchOutcome[];
  error?: string;
  key?: string;
}

export function parseCodexEffort(input: unknown): CodexEffortLevel | null {
  if (typeof input !== "string") return null;
  const key = input.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "extrahigh") return "xhigh";
  return (CODEX_EFFORT_LEVELS as readonly string[]).includes(key) ? (key as CodexEffortLevel) : null;
}

export function parseCodexThrottle(value: unknown): CodexThrottle | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const threshold = Number(raw.threshold);
  const throttle: CodexThrottle = {
    enabled: raw.enabled === true,
    threshold:
      Number.isInteger(threshold) && threshold >= 1 && threshold <= 100
        ? threshold
        : DEFAULT_USAGE_THROTTLE.threshold,
  };
  if (typeof raw.model === "string" && raw.model.trim()) throttle.model = raw.model.trim();
  const effort = parseCodexEffort(raw.effort);
  if (effort) throttle.effort = effort;
  return throttle;
}

export function parseCodexSwitchRecord(value: unknown): CodexSwitchRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.at !== "number" || typeof raw.percent !== "number" || !Array.isArray(raw.results)) return null;
  const results = raw.results.filter(
    (result): result is PanelSwitchOutcome =>
      !!result &&
      typeof result === "object" &&
      typeof (result as PanelSwitchOutcome).window === "string" &&
      typeof (result as PanelSwitchOutcome).ok === "boolean" &&
      typeof (result as PanelSwitchOutcome).detail === "string"
  );
  const effort = parseCodexEffort(raw.effort);
  return {
    at: raw.at,
    percent: raw.percent,
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(effort ? { effort } : {}),
    results,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
    ...(typeof raw.key === "string" ? { key: raw.key } : {}),
  };
}

export const DEFAULT_PROVIDER_ORDER: readonly AccountProviderId[] = [
  "claude",
  "antigravity",
  "codex",
];

export function agentKindToProvider(agent?: AgentKind | null): AccountProviderId | null {
  switch (agent) {
    case "claude-code":
      return "claude";
    case "antigravity":
      return "antigravity";
    case "codex":
      return "codex";
    default:
      return null;
  }
}

/** Put the currently active provider card first while keeping a stable fallback order. */
export function orderProviderCards(activeProvider: AccountProviderId | null): AccountProviderId[] {
  if (!activeProvider) return [...DEFAULT_PROVIDER_ORDER];
  return [
    activeProvider,
    ...DEFAULT_PROVIDER_ORDER.filter((id) => id !== activeProvider),
  ];
}
