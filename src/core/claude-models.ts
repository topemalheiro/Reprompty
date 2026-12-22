/**
 * Claude Code's models and effort levels, and how a requested model and effort
 * are matched against them. No Node imports, so the renderer can use it too.
 */

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

// The names the Claude Code panel shows for each level
export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export interface ClaudeModel {
  /** What Claude Code's /model accepts: an alias such as "sonnet" or a model ID */
  value: string;
  /** The name the panel's model picker shows */
  displayName: string;
  description: string;
  resolvedModel?: string;
  /** Empty when the model has no effort setting */
  efforts: EffortLevel[];
}

/** A model and/or effort to switch a panel to, in the panel's own words */
export interface ModelChoice {
  /** The model's name in the picker, e.g. "Sonnet 5.5" */
  modelName?: string;
  effort?: EffortLevel;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** "max", "Extra high", "extra-high" or "xhigh" to a level; null when it isn't one. */
export function parseEffort(input: unknown): EffortLevel | null {
  if (typeof input !== "string") return null;
  const key = input.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "extrahigh") return "xhigh";
  return (EFFORT_LEVELS as readonly string[]).includes(key) ? (key as EffortLevel) : null;
}

/** The models in Claude Code's initialize reply. */
export function parseModels(init: unknown): ClaudeModel[] {
  if (!isObject(init) || !Array.isArray(init.models)) return [];
  const models: ClaudeModel[] = [];
  for (const entry of init.models) {
    if (!isObject(entry)) continue;
    const value = text(entry.value);
    if (!value) continue;
    // A model with effort but no list of levels gets the panel's own default list.
    const levels = Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : ["low", "medium", "high"];
    const resolvedModel = text(entry.resolvedModel);
    models.push({
      value,
      displayName: text(entry.displayName) ?? value,
      description: text(entry.description) ?? "",
      ...(resolvedModel ? { resolvedModel } : {}),
      efforts:
        entry.supportsEffort === true
          ? levels.map(parseEffort).filter((level): level is EffortLevel => level !== null)
          : [],
    });
  }
  return models;
}

/**
 * Finds a model by its value ("sonnet", "claude-opus-4-6"), its resolved model
 * ID or its picker name ("Sonnet 5.5"), ignoring case.
 */
export function findModel(models: ClaudeModel[], input: string): ClaudeModel | null {
  const wanted = input.trim().toLowerCase();
  if (!wanted) return null;
  return (
    models.find((model) => model.value.toLowerCase() === wanted) ??
    models.find((model) => model.displayName.toLowerCase() === wanted) ??
    models.find((model) => model.resolvedModel?.toLowerCase() === wanted) ??
    null
  );
}

/**
 * Matches a requested model and effort against Claude Code's model list. With
 * an empty list (Claude Code didn't answer), the model is passed on as the
 * picker name, and the panel itself reports what it has.
 */
export function resolveModelChoice(
  models: ClaudeModel[],
  model?: string,
  effort?: string
): { choice: ModelChoice } | { error: string } {
  let level: EffortLevel | undefined;
  if (effort !== undefined && effort.trim() !== "") {
    const parsed = parseEffort(effort);
    if (!parsed) return { error: `Unknown effort "${effort}". Use low, medium, high, xhigh or max` };
    level = parsed;
  }
  const wanted = model?.trim();
  if (!wanted) {
    return level ? { choice: { effort: level } } : { error: "Choose a model, an effort or both" };
  }
  if (models.length === 0) return { choice: { modelName: wanted, effort: level } };

  const found = findModel(models, wanted);
  if (!found) {
    return { error: `Unknown model "${wanted}". Use one of: ${models.map((m) => m.value).join(", ")}` };
  }
  if (level && !found.efforts.includes(level)) {
    return {
      error: found.efforts.length
        ? `${found.displayName} doesn't offer ${level} effort; it offers ${found.efforts.join(", ")}`
        : `${found.displayName} has no effort setting`,
    };
  }
  return { choice: { modelName: found.displayName, effort: level } };
}

/** "Sonnet 5.5 · High" */
export function describeChoice(choice: ModelChoice): string {
  return [choice.modelName, choice.effort && EFFORT_LABELS[choice.effort]].filter(Boolean).join(" · ");
}
