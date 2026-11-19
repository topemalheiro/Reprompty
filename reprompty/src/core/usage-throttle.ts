import { parseEffort, type EffortLevel } from "./claude-models.js";
import type { ClaudeUsage } from "./claude-code.js";
import type { PanelSwitchOutcome } from "./claude-panel-model.js";

/**
 * The usage throttle's rules: when 5-hour usage reaches the throttle
 * threshold, switch the Claude Code panels to another model or effort. No Node
 * imports, so the renderer can use them too.
 */

export interface UsageThrottle {
  enabled: boolean;
  /** The throttle threshold: 5-hour usage in percent, 1 to 100 */
  threshold: number;
  /** A Claude Code model value, e.g. "sonnet" */
  model?: string;
  effort?: EffortLevel;
}

export const DEFAULT_USAGE_THROTTLE: Readonly<UsageThrottle> = Object.freeze({ enabled: false, threshold: 80 });

/** The last time the throttle switched the panels, or tried to */
export interface UsageSwitchRecord {
  at: number;
  /** 5-hour usage when it switched */
  percent: number;
  model?: string;
  effort?: EffortLevel;
  /** One entry per Claude Code panel */
  results: PanelSwitchOutcome[];
  /** Why no panel was switched */
  error?: string;
  /** The window and choice it switched for (see switchKey); unset when it didn't switch */
  key?: string;
}

/** A saved switch record, or null when it isn't one. */
export function parseSwitchRecord(value: unknown): UsageSwitchRecord | null {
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
  const effort = parseEffort(raw.effort);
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

/** Keeps the valid fields of a saved or requested throttle; null when it isn't an object. */
export function parseUsageThrottle(value: unknown): UsageThrottle | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const threshold = Number(raw.threshold);
  const throttle: UsageThrottle = {
    enabled: raw.enabled === true,
    threshold:
      Number.isInteger(threshold) && threshold >= 1 && threshold <= 100 ? threshold : DEFAULT_USAGE_THROTTLE.threshold,
  };
  if (typeof raw.model === "string" && raw.model.trim()) throttle.model = raw.model.trim();
  const effort = parseEffort(raw.effort);
  if (effort) throttle.effort = effort;
  return throttle;
}

/** Usage from a 5-hour window that has already reset says nothing about now. */
export function isCurrentUsage(usage: ClaudeUsage | null, now: number): usage is ClaudeUsage {
  if (!usage) return false;
  const reset = usage.fiveHourResetsAt ? Date.parse(usage.fiveHourResetsAt) : NaN;
  return !Number.isFinite(reset) || reset > now;
}

/** The lowest threshold an unticked throttle may have: the usage itself. */
export function thresholdFloor(usagePercent: number): number {
  return Math.min(100, Math.max(1, Math.floor(usagePercent)));
}

/**
 * While the throttle is off, its threshold never sits below the usage, so
 * ticking the box switches at once only when the threshold is set to the usage.
 * While on, it stays put so usage can reach it. Returns the same object when
 * nothing moves.
 */
export function followUsage(throttle: UsageThrottle, usage: ClaudeUsage | null, now: number): UsageThrottle {
  if (throttle.enabled || !isCurrentUsage(usage, now)) return throttle;
  const floor = thresholdFloor(usage.fiveHourPercent);
  return throttle.threshold >= floor ? throttle : { ...throttle, threshold: floor };
}

/**
 * The key a switch is remembered by: the 5-hour window (its reset time,
 * rounded because it comes back with varying fractions of a second) plus the
 * chosen model and effort. A new window, or a new choice, can switch again.
 */
export function switchKey(throttle: UsageThrottle, usage: ClaudeUsage): string {
  const reset = usage.fiveHourResetsAt ? Date.parse(usage.fiveHourResetsAt) : NaN;
  const window = Number.isFinite(reset) ? String(Math.round(reset / 60000)) : "unknown";
  return `${window}|${throttle.model ?? ""}|${throttle.effort ?? ""}`;
}

/** The key to switch under now, or null when nothing should happen. */
export function switchTrigger(
  throttle: UsageThrottle,
  usage: ClaudeUsage | null,
  lastKey: string | null,
  now: number
): string | null {
  if (!throttle.enabled || (!throttle.model && !throttle.effort) || !isCurrentUsage(usage, now)) return null;
  if (usage.fiveHourPercent < throttle.threshold) return null;
  const key = switchKey(throttle, usage);
  return key === lastKey ? null : key;
}
