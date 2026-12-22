import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { appResource } from "./resources.js";

export interface ActivityInfo {
  id: string;
  name: string;
  description: string;
  icon: string;
  state: number;
  isCurrent: boolean;
}

export interface KwinDesktopRef {
  id: string;
  name: string;
  x11DesktopNumber: number;
}

export interface KwinWindowGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  maximizeMode?: number;
  minimized?: boolean;
}

export interface KwinWindowInfo {
  id: string;
  caption: string;
  resourceClass: string;
  resourceName: string;
  pid: number;
  desktops: KwinDesktopRef[];
  activities: string[];
  activityId: string | null;
  activityName: string | null;
  isCurrentActivity: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  maximizeMode: number;
  minimized: boolean;
  fullScreen: boolean;
  onAllDesktops: boolean;
}

export interface KwinSnapshot {
  success: boolean;
  currentActivity?: string;
  currentDesktop?: KwinDesktopRef | null;
  desktops: KwinDesktopRef[];
  activities: ActivityInfo[];
  windows: KwinWindowInfo[];
  error?: string;
}

export interface ActivityMutationResult {
  success: boolean;
  created?: boolean;
  cloned?: boolean;
  activity?: ActivityInfo;
  removed?: ActivityInfo;
  error?: string;
}

export interface MoveWindowOptions {
  activity?: string;
  desktopId?: string;
  desktopName?: string;
  onAllDesktops?: boolean;
  geometry?: KwinWindowGeometry;
}

export interface MoveWindowResult {
  success: boolean;
  handle?: string;
  activities?: string[];
  desktops?: Array<{ id: string; name: string }>;
  onAllDesktops?: boolean;
  desktopMatched?: boolean | { id: string; name: string } | null;
  desktopMatchError?: string;
  frameGeometry?: KwinWindowGeometry;
  error?: string;
}

export interface KwinReadyResult {
  ready: boolean;
  currentActivity?: string;
  currentDesktop?: string;
  desktopCount?: number;
  reason?: string;
}

const HELPER_TIMEOUT_MS = 12000;

function helperPath(): string {
  return appResource("linux", "kwin-activities.py");
}

function runHelper<T>(args: string[], timeoutMs = HELPER_TIMEOUT_MS): T | null {
  if (process.platform !== "linux") return null;
  const script = helperPath();
  if (!fs.existsSync(script)) return null;
  try {
    const raw = execFileSync("python3", [script, ...args], {
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    const stdout =
      err && typeof err === "object" && "stdout" in err
        ? String((err as { stdout?: unknown }).stdout ?? "").trim()
        : "";
    if (stdout) {
      try {
        return JSON.parse(stdout) as T;
      } catch {
        // Fall through to error return
      }
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    } as T;
  }
}

export function isActivitiesSupported(): boolean {
  return process.platform === "linux" && fs.existsSync(helperPath());
}

export function checkKwinReady(timeoutMs = 3500): KwinReadyResult {
  if (process.platform !== "linux") return { ready: true };
  const res = runHelper<KwinReadyResult>(["check-ready"], timeoutMs);
  if (!res) return { ready: false, reason: "kwin-activities.py is unavailable" };
  return {
    ready: Boolean(res.ready),
    currentActivity: res.currentActivity,
    currentDesktop: res.currentDesktop,
    desktopCount: res.desktopCount,
    reason: res.reason ?? (res as { error?: string }).error,
  };
}

export function listActivities(): ActivityInfo[] {
  const res = runHelper<{ success: boolean; activities?: ActivityInfo[] }>(["list-activities"]);
  return res?.success && Array.isArray(res.activities) ? res.activities : [];
}

export function getCurrentActivityId(): string | null {
  const res = runHelper<{ success: boolean; id?: string | null }>(["current-activity"]);
  return res?.success && res.id ? res.id : null;
}

export function setCurrentActivity(activityRef: string): ActivityMutationResult {
  if (process.platform !== "linux") {
    return { success: false, error: "KDE Activities are only supported on Linux (KDE Plasma 6)" };
  }
  const res = runHelper<ActivityMutationResult>(["switch-activity", activityRef]);
  return res ?? { success: false, error: "kwin-activities.py is unavailable" };
}

export function ensureActivity(
  name: string,
  options: { cloneBase?: boolean } = {}
): ActivityMutationResult {
  if (process.platform !== "linux") {
    return { success: false, error: "KDE Activities are only supported on Linux (KDE Plasma 6)" };
  }
  const trimmed = name.trim();
  if (!trimmed) {
    return { success: false, error: "Activity name is required" };
  }
  const args = ["create-activity", trimmed];
  if (options.cloneBase === false) args.push("--no-clone");
  const res = runHelper<ActivityMutationResult>(args);
  return res ?? { success: false, error: "kwin-activities.py is unavailable" };
}

export function renameActivity(activityRef: string, newName: string): ActivityMutationResult {
  if (process.platform !== "linux") {
    return { success: false, error: "KDE Activities are only supported on Linux (KDE Plasma 6)" };
  }
  const res = runHelper<ActivityMutationResult>(["rename-activity", activityRef, newName]);
  return res ?? { success: false, error: "kwin-activities.py is unavailable" };
}

export function removeActivity(activityRef: string): ActivityMutationResult {
  if (process.platform !== "linux") {
    return { success: false, error: "KDE Activities are only supported on Linux (KDE Plasma 6)" };
  }
  const res = runHelper<ActivityMutationResult>(["remove-activity", activityRef]);
  return res ?? { success: false, error: "kwin-activities.py is unavailable" };
}

export function getKwinSnapshot(): KwinSnapshot | null {
  const res = runHelper<KwinSnapshot>(["list-windows"]);
  if (!res || !res.success || !Array.isArray(res.windows)) return null;
  return res;
}

export function moveKwinWindow(handle: string, options: MoveWindowOptions): MoveWindowResult {
  if (process.platform !== "linux") {
    return { success: false, error: "KDE Activities are only supported on Linux (KDE Plasma 6)" };
  }
  if (!handle || !handle.startsWith("{")) {
    return { success: false, error: "A KWin window UUID handle ({...}) is required" };
  }
  const args = ["move-window", handle];
  if (options.activity) args.push("--activity", options.activity);
  if (typeof options.onAllDesktops === "boolean") {
    args.push("--on-all-desktops", options.onAllDesktops ? "true" : "false");
  }
  if (options.desktopId) args.push("--desktop-id", options.desktopId);
  if (options.desktopName) args.push("--desktop-name", options.desktopName);
  if (options.geometry) {
    const g = options.geometry;
    if (
      Number.isFinite(g.x) &&
      Number.isFinite(g.y) &&
      Number.isFinite(g.width) &&
      Number.isFinite(g.height) &&
      g.width > 0 &&
      g.height > 0
    ) {
      args.push(
        "--x",
        String(Math.round(g.x)),
        "--y",
        String(Math.round(g.y)),
        "--width",
        String(Math.round(g.width)),
        "--height",
        String(Math.round(g.height))
      );
    }
    if (typeof g.maximizeMode === "number" && Number.isInteger(g.maximizeMode)) {
      args.push("--maximize", String(g.maximizeMode));
    }
    if (typeof g.minimized === "boolean") {
      args.push("--minimized", g.minimized ? "true" : "false");
    }
  }
  const res = runHelper<MoveWindowResult>(args);
  return res ?? { success: false, error: "kwin-activities.py is unavailable" };
}
