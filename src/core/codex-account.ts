import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findExecutable } from "./which.js";
import {
  CODEX_EFFORT_LABELS,
  CODEX_EFFORT_LEVELS,
  type CodexEffortLevel,
} from "./provider-accounts.js";

export { CODEX_EFFORT_LABELS, CODEX_EFFORT_LEVELS, type CodexEffortLevel };

export interface CodexModel {
  slug: string;
  displayName: string;
  efforts: CodexEffortLevel[];
  defaultEffort?: CodexEffortLevel;
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: string;
  expired: boolean;
}

export interface CodexUsage {
  planType?: string;
  primary: CodexRateLimitWindow;
  secondary?: CodexRateLimitWindow;
  /** File mtime ISO string for clarity ("last seen in session log"). */
  recordedAt?: string;
}

export interface CodexSnapshot {
  installed: boolean;
  loginStatus: string | null;
  loggedIn: boolean;
  plan?: string;
  currentModel?: string;
  currentEffort?: CodexEffortLevel;
  models: CodexModel[];
  usage: CodexUsage | null;
  usageError?: string;
}

const VALID_EFFORTS = new Set<CodexEffortLevel>(["low", "medium", "high", "xhigh", "max", "ultra"]);
const clampPercent = (n: number) => Math.min(100, Math.max(0, n));

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

function toIsoFromEpoch(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
}

export function parseCodexModelsCache(raw: unknown): CodexModel[] {
  if (!raw || typeof raw !== "object") return [];
  const list = Array.isArray((raw as Record<string, unknown>).models)
    ? ((raw as Record<string, unknown>).models as unknown[])
    : Array.isArray(raw)
    ? raw
    : [];
  const out: CodexModel[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const slug = typeof m.slug === "string" ? m.slug.trim() : "";
    if (!slug) continue;
    const displayName =
      typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : slug;
    const rawLevels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
    const efforts: CodexEffortLevel[] = [];
    for (const lvl of rawLevels) {
      const val =
        typeof lvl === "string"
          ? lvl.toLowerCase()
          : lvl && typeof lvl === "object" && typeof (lvl as Record<string, unknown>).effort === "string"
          ? String((lvl as Record<string, unknown>).effort).toLowerCase()
          : "";
      if (VALID_EFFORTS.has(val as CodexEffortLevel) && !efforts.includes(val as CodexEffortLevel)) {
        efforts.push(val as CodexEffortLevel);
      }
    }
    const def = typeof m.default_reasoning_level === "string" ? m.default_reasoning_level.toLowerCase() : "";
    out.push({
      slug,
      displayName,
      efforts,
      ...(VALID_EFFORTS.has(def as CodexEffortLevel) ? { defaultEffort: def as CodexEffortLevel } : {}),
    });
  }
  return out;
}

export function parseCodexConfigDefaults(text: string): { model?: string; effort?: CodexEffortLevel } {
  let model: string | undefined;
  let effort: CodexEffortLevel | undefined;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) break; // top-level keys only
    if (!line || line.startsWith("#")) continue;
    const m = /^model\s*=\s*"([^"]*)"/.exec(line);
    if (m && m[1]) model = m[1].trim();
    const e = /^model_reasoning_effort\s*=\s*"([^"]*)"/.exec(line);
    if (e && e[1]) {
      const val = e[1].trim().toLowerCase();
      if (VALID_EFFORTS.has(val as CodexEffortLevel)) effort = val as CodexEffortLevel;
    }
  }
  return { model, effort };
}

/** Update top-level model / model_reasoning_effort in config.toml without touching tables or comments. */
export function updateCodexConfigDefaults(
  text: string,
  patch: { model?: string; effort?: CodexEffortLevel }
): string {
  const lines = text ? text.split(/\r?\n/) : [];
  let tableStart = lines.findIndex((line) => line.trim().startsWith("["));
  if (tableStart === -1) tableStart = lines.length;

  const setTopKey = (key: string, value: string) => {
    const regex = new RegExp(`^\\s*${key}\\s*=`);
    const idx = lines.slice(0, tableStart).findIndex((line) => regex.test(line));
    const entry = `${key} = ${JSON.stringify(value)}`;
    if (idx >= 0) {
      lines[idx] = entry;
    } else {
      lines.splice(tableStart, 0, entry);
      tableStart++;
    }
  };

  if (patch.model) setTopKey("model", patch.model);
  if (patch.effort) setTopKey("model_reasoning_effort", patch.effort);

  const out = lines.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

function parseWindow(raw: unknown, nowMs: number): CodexRateLimitWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const w = raw as Record<string, unknown>;
  const pct = Number(w.used_percent);
  if (!Number.isFinite(pct)) return null;
  const resetsAt = toIsoFromEpoch(w.resets_at);
  const expired = resetsAt ? Date.parse(resetsAt) <= nowMs : false;
  return {
    usedPercent: clampPercent(pct),
    ...(typeof w.window_minutes === "number" ? { windowMinutes: w.window_minutes } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    expired,
  };
}

export function parseCodexRateLimitPayload(
  rl: unknown,
  options: { recordedAt?: string; nowMs?: number } = {}
): CodexUsage | null {
  if (!rl || typeof rl !== "object") return null;
  const obj = rl as Record<string, unknown>;
  const nowMs = options.nowMs ?? Date.now();
  const primary = parseWindow(obj.primary, nowMs);
  if (!primary) return null;
  const secondary = parseWindow(obj.secondary, nowMs) ?? undefined;
  const planType = typeof obj.plan_type === "string" && obj.plan_type.trim() ? obj.plan_type.trim() : undefined;
  return {
    planType,
    primary,
    ...(secondary ? { secondary } : {}),
    ...(options.recordedAt ? { recordedAt: options.recordedAt } : {}),
  };
}

function collectRecentSessionFiles(dir: string, limit = 15): Array<{ file: string; mtimeMs: number }> {
  const results: Array<{ file: string; mtimeMs: number }> = [];
  const walk = (cur: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          results.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function readLatestCodexUsage(homeDir: string): CodexUsage | null {
  const files = collectRecentSessionFiles(path.join(homeDir, "sessions"), 20);
  for (const { file, mtimeMs } of files) {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    let lastRl: unknown = null;
    for (const line of content.split(/\r?\n/)) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: { type?: string; rate_limits?: unknown } };
        if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.rate_limits) {
          lastRl = obj.payload.rate_limits;
        }
      } catch {
        // ignore malformed line
      }
    }
    const parsed = parseCodexRateLimitPayload(lastRl, { recordedAt: new Date(mtimeMs).toISOString() });
    if (parsed) return parsed;
  }
  return null;
}

function readCodexLoginStatus(): { status: string | null; loggedIn: boolean } {
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const bin = findExecutable(exe);
  if (!bin) return { status: null, loggedIn: false };
  try {
    const res = spawnSync(bin, ["login", "status"], {
      encoding: "utf-8",
      timeout: 5000,
      windowsHide: true,
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const loggedIn = res.status === 0 && /logged in/i.test(combined);
    return { status: combined || null, loggedIn };
  } catch {
    return { status: null, loggedIn: false };
  }
}

export function applyCodexConfigThrottle(patch: { model?: string; effort?: CodexEffortLevel }): {
  success: boolean;
  error?: string;
} {
  const file = path.join(codexHomeDir(), "config.toml");
  try {
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    const after = updateCodexConfigDefaults(before, patch);
    if (after !== before) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, after, "utf-8");
      fs.renameSync(tmp, file);
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getCodexSnapshot(): Promise<CodexSnapshot> {
  const homeDir = codexHomeDir();
  const hasDir = fs.existsSync(homeDir);
  const exe = findExecutable(process.platform === "win32" ? "codex.exe" : "codex");
  if (!hasDir && !exe) {
    return {
      installed: false,
      loginStatus: null,
      loggedIn: false,
      models: [],
      usage: null,
      usageError: "Codex isn't installed",
    };
  }

  const login = readCodexLoginStatus();

  let models: CodexModel[] = [];
  try {
    const cacheFile = path.join(homeDir, "models_cache.json");
    if (fs.existsSync(cacheFile)) {
      models = parseCodexModelsCache(JSON.parse(fs.readFileSync(cacheFile, "utf-8")));
    }
  } catch {
    models = [];
  }

  let currentModel: string | undefined;
  let currentEffort: CodexEffortLevel | undefined;
  try {
    const cfgFile = path.join(homeDir, "config.toml");
    if (fs.existsSync(cfgFile)) {
      const parsed = parseCodexConfigDefaults(fs.readFileSync(cfgFile, "utf-8"));
      currentModel = parsed.model;
      currentEffort = parsed.effort;
    }
  } catch {
    // ignore
  }

  const usage = readLatestCodexUsage(homeDir);
  const plan = usage?.planType
    ? usage.planType.charAt(0).toUpperCase() + usage.planType.slice(1)
    : undefined;

  return {
    installed: true,
    loginStatus: login.status,
    loggedIn: login.loggedIn,
    plan,
    currentModel,
    currentEffort,
    models,
    usage,
    ...(usage ? {} : { usageError: "No rate-limit data found in ~/.codex/sessions yet" }),
  };
}
