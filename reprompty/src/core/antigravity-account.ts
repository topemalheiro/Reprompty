import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { findExecutable } from "./which.js";
import type { EffortLevel } from "./claude-models.js";

export interface AntigravityBucket {
  id: string;
  name: string;
  window: "5h" | "weekly" | string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt?: string;
  description?: string;
}

export interface AntigravityUsageGroup {
  name: string;
  description?: string;
  fiveHour?: AntigravityBucket;
  weekly?: AntigravityBucket;
  buckets: AntigravityBucket[];
}

export interface AntigravityUsage {
  description?: string;
  groups: AntigravityUsageGroup[];
  /** Primary Gemini 5-hour used % (0..100), used by the throttle slider. */
  fiveHourPercent?: number;
  fiveHourResetsAt?: string;
  weeklyPercent?: number;
  weeklyResetsAt?: string;
}

export interface AntigravityModel {
  /** Base display name as shown in the VS Code panel menu, e.g. "Gemini Neon" */
  displayName: string;
  /** Value key used by Reprompty settings, e.g. "gemini-neon" or "gemini-pro-orchestrator-neon" */
  value: string;
  efforts: EffortLevel[];
}

export interface AntigravitySnapshot {
  installed: boolean;
  binary: string | null;
  plan?: string;
  models: AntigravityModel[];
  usage: AntigravityUsage | null;
  usageError?: string;
}

const EFFORT_MAP: Record<string, EffortLevel> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  "extra high": "xhigh",
  max: "max",
};

const EFFORT_ORDER: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const clampPercent = (n: number) => Math.min(100, Math.max(0, n));

/** Locate the `agy` CLI on PATH or in ~/.gemini/bin. */
export function findAgyBinary(): string | null {
  const exe = process.platform === "win32" ? "agy.exe" : "agy";
  const home = os.homedir();
  return (
    findExecutable(exe) ??
    findExecutable(exe, [
      path.join(home, ".gemini", "bin"),
      path.join(home, ".local", "bin"),
    ])
  );
}

function runAgy(binary: string, args: string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`agy ${args.join(" ")} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const reason = stderr.trim().split(/\r?\n/).pop() || stdout.trim().split(/\r?\n/).pop() || `exit ${code}`;
        reject(new Error(`agy ${args.join(" ")} failed: ${reason}`));
        return;
      }
      resolve(stdout);
    });
  });
}

function stripAnsiAndSpinner(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n");
}

function extractJsonObject(raw: string): unknown {
  const cleaned = stripAnsiAndSpinner(raw);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  return JSON.parse(cleaned.slice(start, end + 1));
}

export function parseAgyUsage(raw: string | unknown): { usage: AntigravityUsage | null; error?: string } {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = extractJsonObject(raw);
    } catch {
      return { usage: null, error: "Could not parse agy usage JSON" };
    }
  }
  if (!obj || typeof obj !== "object") {
    return { usage: null, error: "Antigravity returned no usage" };
  }
  const root = obj as Record<string, unknown>;
  const cmd = root.command && typeof root.command === "object" ? (root.command as Record<string, unknown>) : root;
  const data = cmd.data && typeof cmd.data === "object" ? (cmd.data as Record<string, unknown>) : cmd;
  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  if (rawGroups.length === 0) {
    return { usage: null, error: "Antigravity returned no quota groups" };
  }

  const groups: AntigravityUsageGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const gr = g as Record<string, unknown>;
    const rawBuckets = Array.isArray(gr.buckets) ? gr.buckets : [];
    const buckets: AntigravityBucket[] = [];
    for (const b of rawBuckets) {
      if (!b || typeof b !== "object") continue;
      const br = b as Record<string, unknown>;
      const rem = Number(br.remaining_fraction);
      if (!Number.isFinite(rem)) continue;
      const remainingPercent = clampPercent(rem * 100);
      const usedPercent = clampPercent((1 - rem) * 100);
      const windowVal = typeof br.window === "string" ? br.window : "";
      buckets.push({
        id: typeof br.id === "string" ? br.id : `${windowVal}`,
        name: typeof br.name === "string" ? br.name : windowVal,
        window: windowVal,
        remainingPercent,
        usedPercent,
        ...(typeof br.reset_time === "string" && br.reset_time ? { resetsAt: br.reset_time } : {}),
        ...(typeof br.description === "string" && br.description ? { description: br.description } : {}),
      });
    }
    groups.push({
      name: typeof gr.name === "string" ? gr.name : "Models",
      ...(typeof gr.description === "string" ? { description: gr.description } : {}),
      fiveHour: buckets.find((b) => b.window === "5h"),
      weekly: buckets.find((b) => b.window === "weekly"),
      buckets,
    });
  }

  const geminiGroup =
    groups.find((g) => /gemini/i.test(g.name)) ?? groups[0];

  return {
    usage: {
      ...(typeof data.description === "string" ? { description: data.description } : {}),
      groups,
      ...(geminiGroup?.fiveHour
        ? {
            fiveHourPercent: geminiGroup.fiveHour.usedPercent,
            fiveHourResetsAt: geminiGroup.fiveHour.resetsAt,
          }
        : {}),
      ...(geminiGroup?.weekly
        ? {
            weeklyPercent: geminiGroup.weekly.usedPercent,
            weeklyResetsAt: geminiGroup.weekly.resetsAt,
          }
        : {}),
    },
  };
}

function slugifyModel(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function parseAgyModels(raw: string): AntigravityModel[] {
  const cleaned = stripAnsiAndSpinner(raw);
  const byName = new Map<string, AntigravityModel>();

  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\S+)(?:\t+|\s{2,})(.+)$/.exec(trimmed);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label || /fetching/i.test(label)) continue;

    const effortMatch = /^(.+?)\s*\((Low|Medium|High|XHigh|Extra High|Max)\)$/i.exec(label);
    if (effortMatch) {
      const baseName = effortMatch[1].trim();
      const effort = EFFORT_MAP[effortMatch[2].toLowerCase()];
      const existing = byName.get(baseName);
      if (existing) {
        if (effort && !existing.efforts.includes(effort)) {
          existing.efforts.push(effort);
          existing.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
        }
      } else {
        byName.set(baseName, {
          displayName: baseName,
          value: slugifyModel(baseName),
          efforts: effort ? [effort] : [],
        });
      }
    } else if (!byName.has(label)) {
      byName.set(label, {
        displayName: label,
        value: id,
        efforts: [],
      });
    }
  }

  return Array.from(byName.values());
}

const MODELS_MAX_AGE_MS = 10 * 60 * 1000;
let modelsCache: { at: number; models: AntigravityModel[] } | null = null;

export async function getAntigravityModels(binary = findAgyBinary()): Promise<AntigravityModel[]> {
  if (modelsCache && Date.now() - modelsCache.at < MODELS_MAX_AGE_MS) {
    return modelsCache.models;
  }
  if (!binary) return [];
  const raw = await runAgy(binary, ["models"]);
  const models = parseAgyModels(raw);
  if (models.length > 0) {
    modelsCache = { at: Date.now(), models };
  }
  return models;
}

export async function getAntigravitySnapshot(): Promise<AntigravitySnapshot> {
  const binary = findAgyBinary();
  if (!binary) {
    return {
      installed: false,
      binary: null,
      models: [],
      usage: null,
      usageError: "Antigravity CLI (agy) not found",
    };
  }

  let models: AntigravityModel[] = [];
  try {
    models = await getAntigravityModels(binary);
  } catch {
    models = modelsCache?.models ?? [];
  }

  try {
    const rawUsage = await runAgy(binary, ["usage", "--json"]);
    const { usage, error } = parseAgyUsage(rawUsage);
    return {
      installed: true,
      binary,
      models,
      usage,
      ...(error ? { usageError: error } : {}),
    };
  } catch (err) {
    return {
      installed: true,
      binary,
      models,
      usage: null,
      usageError: err instanceof Error ? err.message : String(err),
    };
  }
}
