import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  detectAllWindows,
  detectWindows,
  getCdpPort,
  getWorkspacePathFromPid,
  isSupportedEditorProcessName,
  normalizeEditorProcessName,
  spawnWindow,
  type AllWindowInfo,
  type DetectedWindow,
} from "../platform/index.js";
import {
  checkKwinReady,
  ensureActivity,
  getCurrentActivityId,
  getKwinSnapshot,
  isActivitiesSupported,
  listActivities,
  moveKwinWindow,
  setCurrentActivity,
  type KwinWindowGeometry,
} from "./activity-manager.js";
import { isAutostartWindow, listAutostartEntries } from "./autostart.js";
import { isEditorWindowTitle, stripEditorSuffix, workspaceNameFromTitle } from "./editor-titles.js";
import { findFolderByName } from "./folder-lookup.js";
import { readSidePanelSash, setSidePanelSash } from "./side-panel.js";
import {
  ensureVirtualDesktop,
  listVirtualDesktops,
  moveWindowToVirtualDesktop,
} from "./virtual-desktop-manager.js";
import { readSettings } from "./settings.js";

function configDir(): string {
  return path.join(os.homedir(), ".config", "reprompty");
}

function presetDir(): string {
  return path.join(configDir(), "presets");
}

export function lastSessionPath(): string {
  return path.join(configDir(), "last-session.json");
}

function ensurePresetDir(): void {
  const dir = presetDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function sanitizePresetName(name: string): string {
  return name.trim().replace(/[\\/]+/g, "-").replace(/\.\.+/g, ".").replace(/\.json$/i, "").trim();
}

function getPresetPath(name: string): string {
  return path.join(presetDir(), `${sanitizePresetName(name)}.json`);
}

export interface PresetDesktop {
  name: string;
  id?: string;
  activityId?: string;
  order: number;
}

export interface PresetWindowEntry {
  id: string;
  app: "code" | "app";
  label?: string;
  folderPath?: string;
  command?: string;
  args?: string[];
  resourceClass?: string;
  desktopId?: string;
  desktopName: string;
  onAllDesktops?: boolean;
  activityId?: string;
  activityName?: string;
  windowTitleHint: string;
  geometry?: KwinWindowGeometry;
  sidePanelFraction?: number;
  enabled?: boolean;
  skipAutostart?: boolean;
  /** Snap geometry/Activity/desktop when already open, without ever spawning it (e.g. Untitled (Workspace) or floating tabs). */
  snapOnly?: boolean;
}

export interface RepromptyWindowState {
  activityId?: string;
  activityName?: string;
  desktopId?: string;
  desktopName?: string;
  geometry?: KwinWindowGeometry;
  activeTab?: string;
}

export interface ActivityPreset {
  name: string;
  version?: number;
  createdAt: string;
  updatedAt?: string;
  activityId?: string;
  activityName?: string;
  loadOnStartup: boolean;
  desktops: PresetDesktop[];
  windows: PresetWindowEntry[];
  repromptyWindow?: RepromptyWindowState;
}

export interface ActivityPresetSummary {
  name: string;
  version: number;
  createdAt: string;
  updatedAt?: string;
  activityId?: string;
  activityName?: string;
  loadOnStartup: boolean;
  desktopCount: number;
  editorCount: number;
  appCount: number;
  enabledCount: number;
  skippedAutostartCount: number;
  desktops: PresetDesktop[];
  windows: PresetWindowEntry[];
  repromptyWindow?: RepromptyWindowState;
}

export interface SaveActivityPresetOptions {
  activity?: string;
  includeApps?: boolean;
  skipAutostart?: boolean;
  snapAutostart?: boolean;
  includeUntitledEditors?: boolean;
  loadOnStartup?: boolean;
  captureSidePanelWidth?: boolean;
  activeTab?: string;
}

export interface LoadActivityPresetOptions {
  targetActivity?: string;
  skipAutostart?: boolean;
  /** Boot-restore only: briefly visit non-current Activities to snap their desktop UUIDs, then return. */
  allowActivityVisitForRestore?: boolean;
  waitMs?: number;
  pollMs?: number;
}

export interface SaveActivityPresetResult {
  success: boolean;
  preset?: ActivityPreset;
  error?: string;
}

export interface LoadActivityPresetResult {
  success: boolean;
  presetName: string;
  spawned: number;
  snapped: number;
  skippedAlreadyOpen: number;
  skippedAutostart: number;
  errors: string[];
}

export function isPresetEditorWindow(window: { processName: string; title: string }): boolean {
  return (
    isSupportedEditorProcessName(normalizeEditorProcessName(window.processName)) ||
    isEditorWindowTitle(window.title)
  );
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function resolvePresetFolder(window: { folderPath?: string; title: string }): string | null {
  const detected = window.folderPath ?? "";
  if (path.isAbsolute(detected) && isDirectory(detected)) return detected;
  const folderName = workspaceNameFromTitle(window.title);
  return folderName ? findFolderByName(folderName) : null;
}

const SAFE_APP_FLAGS = new Set([
  "--profile-directory",
  "--user-data-dir",
  "--class",
  "--name",
  "--app",
  "-P",
]);

const CHROMIUM_BROWSER_NAMES = new Set([
  "msedge",
  "microsoft-edge",
  "microsoft-edge-stable",
  "google-chrome",
  "google-chrome-stable",
  "chrome",
  "chromium",
  "chromium-browser",
  "brave",
  "brave-browser",
  "vivaldi",
  "vivaldi-bin",
]);

export function isChromiumBrowserCommand(command: string): boolean {
  const base = path.basename(command || "").toLowerCase().replace(/\.exe$/, "");
  return CHROMIUM_BROWSER_NAMES.has(base);
}

/** Add --restore-last-session for Chromium browsers so tabs reopen even after a hard reboot. */
export function withBrowserRestoreArgs(command: string, args: string[] = []): string[] {
  if (!isChromiumBrowserCommand(command)) return [...args];
  if (args.includes("--restore-last-session")) return [...args];
  return ["--restore-last-session", ...args];
}

function browserRestoreKey(command: string, args: string[] = []): string | null {
  if (!isChromiumBrowserCommand(command)) return null;
  const base = path.basename(command).toLowerCase();
  const profile =
    args.find((a) => a.startsWith("--profile-directory=")) ??
    args.find((a) => a.startsWith("--user-data-dir=")) ??
    "default";
  return `${base}|${profile}`;
}

export function parseFlatpakAppIdFromCgroup(cgroupText: string): string | null {
  const match = /app-flatpak-([^/\s]+?)-\d+\.scope/.exec(cgroupText);
  return match && match[1] ? match[1] : null;
}

export function parseCmdlineLaunch(
  parts: string[],
  pathExists: (p: string) => boolean = (p) => fs.existsSync(p)
): { command: string; args: string[] } | null {
  if (parts.length === 0) return null;

  let command = parts[0];
  let argTokens = parts.slice(1);

  // Some Electron/Chromium apps (e.g. Microsoft Edge) pack argv into a single
  // space-delimited argv[0] string in /proc/<pid>/cmdline.
  if (command && command.includes(" ") && !pathExists(command)) {
    const split = command.trim().split(/\s+/).filter(Boolean);
    if (split.length > 1 && pathExists(split[0])) {
      command = split[0];
      argTokens = [...split.slice(1), ...argTokens];
    }
  }

  if (!command || command.startsWith("/proc/") || command.startsWith("/app/")) return null;

  const args: string[] = [];
  for (let i = 0; i < argTokens.length; i++) {
    const token = argTokens[i];
    const eq = token.indexOf("=");
    if (eq > 0 && SAFE_APP_FLAGS.has(token.slice(0, eq))) {
      args.push(token);
      continue;
    }
    if (SAFE_APP_FLAGS.has(token) && argTokens[i + 1]) {
      args.push(token, argTokens[i + 1]);
      i++;
    }
  }
  return { command, args };
}

/** Extract a safe relaunch command + profile flags from /proc/<pid>/cmdline (or Flatpak cgroup) on Linux. */
export function extractLaunchCommandFromProc(pid: number): { command: string; args: string[] } | null {
  if (process.platform !== "linux" || !pid || pid <= 0) return null;

  // Flatpak apps expose container-internal argv[0] (e.g. /app/discord/Discord),
  // so relaunch them via `flatpak run <app-id>` from the systemd cgroup name.
  try {
    const cgroup = fs.readFileSync(`/proc/${pid}/cgroup`, "utf-8");
    const flatpakId = parseFlatpakAppIdFromCgroup(cgroup);
    if (flatpakId) {
      return { command: "flatpak", args: ["run", flatpakId] };
    }
  } catch {
    // ignore and fall back to cmdline
  }

  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
  } catch {
    return null;
  }
  return parseCmdlineLaunch(raw.split("\0").filter(Boolean));
}

function stableWindowId(prefix: string, seed: string): string {
  return `${prefix}-${crypto.createHash("sha1").update(seed).digest("hex").slice(0, 10)}`;
}

/** Normalize both legacy TaskPreset (v1) and new ActivityPreset (v2) JSON files. */
export function normalizePreset(raw: unknown, fallbackName: string): ActivityPreset {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const desktops: PresetDesktop[] = Array.isArray(obj.desktops)
    ? obj.desktops
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === "object"))
        .map((d, index) => ({
          name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : `Desktop ${index + 1}`,
          id: typeof d.id === "string" ? d.id : undefined,
          activityId: typeof d.activityId === "string" ? d.activityId : undefined,
          order: typeof d.order === "number" ? d.order : index,
        }))
    : [];

  const windows: PresetWindowEntry[] = Array.isArray(obj.windows)
    ? obj.windows
        .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === "object"))
        .map((w, index) => {
          const app: "code" | "app" = w.app === "app" ? "app" : "code";
          const title = typeof w.windowTitleHint === "string" ? w.windowTitleHint : "";
          const folderPath = typeof w.folderPath === "string" && w.folderPath.trim() ? w.folderPath : undefined;
          const command = typeof w.command === "string" && w.command.trim() ? w.command : undefined;
          const desktopName = typeof w.desktopName === "string" ? w.desktopName : "";
          const label =
            typeof w.label === "string" && w.label.trim()
              ? w.label.trim()
              : folderPath
              ? path.basename(folderPath)
              : title || command || `Window ${index + 1}`;
          const geomRaw = w.geometry;
          const geometry =
            geomRaw && typeof geomRaw === "object"
              ? {
                  x: Number((geomRaw as Record<string, unknown>).x),
                  y: Number((geomRaw as Record<string, unknown>).y),
                  width: Number((geomRaw as Record<string, unknown>).width),
                  height: Number((geomRaw as Record<string, unknown>).height),
                  maximizeMode:
                    typeof (geomRaw as Record<string, unknown>).maximizeMode === "number"
                      ? ((geomRaw as Record<string, unknown>).maximizeMode as number)
                      : undefined,
                  minimized:
                    typeof (geomRaw as Record<string, unknown>).minimized === "boolean"
                      ? ((geomRaw as Record<string, unknown>).minimized as boolean)
                      : undefined,
                }
              : undefined;
          const validGeom =
            geometry &&
            Number.isFinite(geometry.x) &&
            Number.isFinite(geometry.y) &&
            Number.isFinite(geometry.width) &&
            Number.isFinite(geometry.height) &&
            geometry.width > 0 &&
            geometry.height > 0
              ? geometry
              : undefined;

          return {
            id:
              typeof w.id === "string" && w.id.trim()
                ? w.id
                : stableWindowId(app, `${folderPath ?? command ?? title}:${desktopName}:${index}`),
            app,
            label,
            folderPath,
            command,
            args: Array.isArray(w.args) ? w.args.filter((a): a is string => typeof a === "string") : undefined,
            resourceClass: typeof w.resourceClass === "string" ? w.resourceClass : undefined,
            desktopId: typeof w.desktopId === "string" ? w.desktopId : undefined,
            desktopName,
            ...(w.onAllDesktops ? { onAllDesktops: true } : {}),
            activityId: typeof w.activityId === "string" ? w.activityId : undefined,
            activityName: typeof w.activityName === "string" ? w.activityName : undefined,
            windowTitleHint: title,
            geometry: validGeom,
            sidePanelFraction:
              typeof w.sidePanelFraction === "number" &&
              w.sidePanelFraction > 0.05 &&
              w.sidePanelFraction < 0.95
                ? w.sidePanelFraction
                : undefined,
            enabled: typeof w.enabled === "boolean" ? w.enabled : true,
            skipAutostart: Boolean(w.skipAutostart),
            ...(w.snapOnly ? { snapOnly: true } : {}),
          };
        })
    : [];

  const repromptyRaw =
    obj.repromptyWindow && typeof obj.repromptyWindow === "object"
      ? (obj.repromptyWindow as Record<string, unknown>)
      : null;
  let repromptyWindow: RepromptyWindowState | undefined;
  if (repromptyRaw) {
    const gr = repromptyRaw.geometry && typeof repromptyRaw.geometry === "object"
      ? (repromptyRaw.geometry as Record<string, unknown>)
      : null;
    const g = gr
      ? {
          x: Number(gr.x),
          y: Number(gr.y),
          width: Number(gr.width),
          height: Number(gr.height),
          maximizeMode: typeof gr.maximizeMode === "number" ? gr.maximizeMode : undefined,
          minimized: typeof gr.minimized === "boolean" ? gr.minimized : undefined,
        }
      : undefined;
    const validRepromptyGeom =
      g &&
      Number.isFinite(g.x) &&
      Number.isFinite(g.y) &&
      Number.isFinite(g.width) &&
      Number.isFinite(g.height) &&
      g.width > 0 &&
      g.height > 0
        ? g
        : undefined;
    repromptyWindow = {
      activityId: typeof repromptyRaw.activityId === "string" ? repromptyRaw.activityId : undefined,
      activityName: typeof repromptyRaw.activityName === "string" ? repromptyRaw.activityName : undefined,
      desktopId: typeof repromptyRaw.desktopId === "string" ? repromptyRaw.desktopId : undefined,
      desktopName: typeof repromptyRaw.desktopName === "string" ? repromptyRaw.desktopName : undefined,
      geometry: validRepromptyGeom,
      activeTab: typeof repromptyRaw.activeTab === "string" ? repromptyRaw.activeTab : undefined,
    };
  }

  return {
    name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName,
    version: 2,
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : new Date().toISOString(),
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : undefined,
    activityId: typeof obj.activityId === "string" ? obj.activityId : undefined,
    activityName: typeof obj.activityName === "string" ? obj.activityName : undefined,
    loadOnStartup: Boolean(obj.loadOnStartup),
    desktops,
    windows,
    ...(repromptyWindow ? { repromptyWindow } : {}),
  };
}

export function readActivityPreset(name: string): ActivityPreset | null {
  const safeName = sanitizePresetName(name);
  if (!safeName) return null;
  const file = getPresetPath(safeName);
  if (!fs.existsSync(file)) return null;
  try {
    return normalizePreset(JSON.parse(fs.readFileSync(file, "utf-8")), safeName);
  } catch {
    return null;
  }
}

function writeActivityPreset(preset: ActivityPreset): void {
  ensurePresetDir();
  const file = getPresetPath(preset.name);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...preset, version: 2 }, null, 2) + "\n", "utf-8");
  fs.renameSync(temp, file);
}

function summarizePreset(preset: ActivityPreset): ActivityPresetSummary {
  const editorCount = preset.windows.filter((w) => w.app === "code").length;
  const appCount = preset.windows.filter((w) => w.app === "app").length;
  const enabledCount = preset.windows.filter((w) => w.enabled !== false).length;
  const skippedAutostartCount = preset.windows.filter((w) => w.skipAutostart).length;
  return {
    name: preset.name,
    version: preset.version ?? 2,
    createdAt: preset.createdAt,
    updatedAt: preset.updatedAt,
    activityId: preset.activityId,
    activityName: preset.activityName,
    loadOnStartup: Boolean(preset.loadOnStartup),
    desktopCount: preset.desktops.length,
    editorCount,
    appCount,
    enabledCount,
    skippedAutostartCount,
    desktops: preset.desktops,
    windows: preset.windows,
    ...(preset.repromptyWindow ? { repromptyWindow: preset.repromptyWindow } : {}),
  };
}

function matchesActivityFilter(
  win: { activityId?: string; activity?: string },
  target?: { id: string; name: string } | null
): boolean {
  if (!target) return true;
  if (win.activityId && win.activityId === target.id) return true;
  if (win.activity && win.activity.trim().toLowerCase() === target.name.trim().toLowerCase()) return true;
  return false;
}

async function captureActivityPreset(
  name: string,
  existing: ActivityPreset | null,
  options: SaveActivityPresetOptions = {}
): Promise<SaveActivityPresetResult> {
  try {
    const includeApps = options.includeApps !== false;
    const skipAutostart = options.skipAutostart !== false;
    const loadOnStartup =
      typeof options.loadOnStartup === "boolean"
        ? options.loadOnStartup
        : Boolean(existing?.loadOnStartup);

    let activityTarget: { id: string; name: string } | null = null;
    const requestedActivity = options.activity?.trim();
    if (requestedActivity && requestedActivity.toLowerCase() !== "all") {
      const activities = isActivitiesSupported() ? listActivities() : [];
      const found =
        activities.find((a) => a.id === requestedActivity) ??
        activities.find((a) => a.name.trim().toLowerCase() === requestedActivity.toLowerCase());
      if (found) {
        activityTarget = { id: found.id, name: found.name };
      } else {
        return { success: false, error: `Activity "${requestedActivity}" not found` };
      }
    }

    const [desktops, editorWindows] = await Promise.all([
      listVirtualDesktops(),
      detectWindows({ force: true }),
    ]);

    const snapshot = process.platform === "linux" ? getKwinSnapshot() : null;
    const autostartEntries = skipAutostart ? listAutostartEntries() : [];
    const cdpPort = options.captureSidePanelWidth !== false ? getCdpPort() : null;

    const presetWindows: PresetWindowEntry[] = [];
    const seenEditorHandles = new Set<string>();
    const usedIds = new Set<string>();
    const uniqueWindowId = (baseId: string): string => {
      if (!usedIds.has(baseId)) {
        usedIds.add(baseId);
        return baseId;
      }
      let n = 2;
      while (usedIds.has(`${baseId}-${n}`)) n++;
      const next = `${baseId}-${n}`;
      usedIds.add(next);
      return next;
    };

    for (const w of editorWindows) {
      if (!isPresetEditorWindow(w)) continue;
      if (!matchesActivityFilter(w, activityTarget)) continue;

      const folderPath = resolvePresetFolder(w) ?? getWorkspacePathFromPid(w.pid, w.title);
      if (!folderPath) continue;

      if (w.kdotoolHandle) seenEditorHandles.add(w.kdotoolHandle);

      let sidePanelFraction: number | undefined;
      if (cdpPort) {
        const sash = await readSidePanelSash(cdpPort, w.title).catch(() => null);
        if (sash?.success && sash.reading) {
          sidePanelFraction = Number(sash.reading.sashFraction.toFixed(4));
        }
      }

      presetWindows.push({
        id: uniqueWindowId(
          stableWindowId("code", `${folderPath}:${w.desktopId ?? w.desktop ?? ""}:${w.activityId ?? ""}`)
        ),
        app: "code",
        label: path.basename(folderPath),
        folderPath,
        resourceClass: w.resourceClass,
        desktopId: w.desktopId,
        desktopName: w.desktop || "",
        activityId: w.activityId,
        activityName: w.activity,
        windowTitleHint: w.title,
        geometry: w.geometry,
        sidePanelFraction,
        enabled: true,
        skipAutostart: false,
      });
    }

    let repromptyWindow: RepromptyWindowState | undefined;
    if (includeApps && process.platform === "linux") {
      const allWindows = detectAllWindows();
      for (const win of allWindows) {
        if (win.kdotoolHandle && seenEditorHandles.has(win.kdotoolHandle)) continue;
        // Record Reprompty's own window placement + active tab separately so we
        // never spawn a duplicate copy, only snap & switch tab on boot.
        const normClass = (win.resourceClass || win.processName || "").toLowerCase();
        if (normClass === "reprompty") {
          repromptyWindow = {
            activityId: win.activityId,
            activityName: win.activity,
            desktopId: win.desktopId,
            desktopName: win.desktop || undefined,
            geometry: win.geometry,
            ...(options.activeTab ? { activeTab: options.activeTab } : {}),
          };
          continue;
        }
        if (isPresetEditorWindow({ processName: win.processName, title: win.title })) {
          // Capture Untitled (Workspace) and popped-out floating tab windows for
          // placement snapping only (VS Code itself reopens them).
          if (options.includeUntitledEditors && matchesActivityFilter(win, activityTarget)) {
            presetWindows.push({
              id: uniqueWindowId(
                stableWindowId("snap", `${win.title}:${win.desktopId ?? ""}:${win.activityId ?? ""}`)
              ),
              app: "app",
              label: win.title.slice(0, 80) || "VS Code Window",
              resourceClass: win.resourceClass || win.processName || "code",
              desktopId: win.desktopId,
              desktopName: win.desktop || "",
              activityId: win.activityId,
              activityName: win.activity,
              windowTitleHint: win.title,
              geometry: win.geometry,
              enabled: true,
              skipAutostart: true,
              snapOnly: true,
            });
          }
          continue;
        }
        if (!matchesActivityFilter(win, activityTarget)) continue;

        const isAuto = isAutostartWindow(
          {
            resourceClass: win.resourceClass,
            resourceName: win.resourceName,
            processName: win.processName,
          },
          autostartEntries
        );

        const launch = extractLaunchCommandFromProc(win.pid);
        if (!launch && !isAuto) continue;

        presetWindows.push({
          id: uniqueWindowId(
            stableWindowId("app", `${win.resourceClass ?? win.processName}:${win.title}:${win.desktopId ?? ""}`)
          ),
          app: "app",
          label: win.title.slice(0, 80) || win.resourceClass || win.processName,
          command: launch?.command,
          args: launch?.args,
          resourceClass: win.resourceClass || win.processName,
          desktopId: win.onAllDesktops ? undefined : win.desktopId,
          desktopName: win.onAllDesktops ? "" : win.desktop || "",
          ...(win.onAllDesktops ? { onAllDesktops: true } : {}),
          activityId: win.activityId,
          activityName: win.activity,
          windowTitleHint: win.title,
          geometry: win.geometry,
          enabled: options.snapAutostart ? true : !isAuto,
          skipAutostart: isAuto,
        });
      }
    }
    if (!repromptyWindow && options.activeTab) {
      repromptyWindow = {
        ...(existing?.repromptyWindow ?? {}),
        activeTab: options.activeTab,
      };
    }

    // Collect desktops relevant to this preset (deduplicating by UUID when available,
    // and tagging each desktop with its owning KDE Activity so per-activity desktops
    // don't leak into another Activity on restore).
    const desktopMap = new Map<string, PresetDesktop>();
    const addDesktop = (
      nameValue: string,
      idValue?: string,
      activityIdValue?: string,
      orderHint?: number
    ) => {
      const cleanName = nameValue.trim();
      if (!cleanName) return;
      const key = idValue || `name:${activityIdValue ?? ""}:${cleanName.toLowerCase()}`;
      if (!desktopMap.has(key)) {
        desktopMap.set(key, {
          name: cleanName,
          id: idValue,
          ...(activityIdValue ? { activityId: activityIdValue } : {}),
          order: orderHint ?? desktopMap.size,
        });
      }
    };

    if (activityTarget) {
      // Only record desktops actually used by windows in this Activity (or the Activity's own desktops if current).
      for (const w of presetWindows) {
        if (!w.onAllDesktops && w.desktopName) {
          addDesktop(w.desktopName, w.desktopId, w.activityId ?? activityTarget.id);
        }
      }
      if (snapshot && snapshot.currentActivity === activityTarget.id) {
        snapshot.desktops.forEach((d, idx) => addDesktop(d.name, d.id, activityTarget.id, idx));
      }
    } else if (snapshot?.desktops && snapshot.desktops.length > 0) {
      snapshot.desktops.forEach((d, idx) => {
        addDesktop(d.name || `Desktop ${idx + 1}`, d.id, snapshot.currentActivity, idx);
      });
      for (const w of presetWindows) {
        if (!w.onAllDesktops && w.desktopName) addDesktop(w.desktopName, w.desktopId, w.activityId);
      }
    } else if (desktops.length > 0) {
      desktops.forEach((d, idx) => {
        addDesktop(d.name || `Desktop ${idx + 1}`, undefined, undefined, idx);
      });
      for (const w of presetWindows) {
        if (!w.onAllDesktops && w.desktopName) addDesktop(w.desktopName, w.desktopId, w.activityId);
      }
    }

    const now = new Date().toISOString();
    const preset: ActivityPreset = {
      name,
      version: 2,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      activityId: activityTarget?.id,
      activityName: activityTarget?.name,
      loadOnStartup,
      desktops: Array.from(desktopMap.values()).sort((a, b) => a.order - b.order),
      windows: presetWindows,
      ...(repromptyWindow ? { repromptyWindow } : {}),
    };

    return { success: true, preset };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function saveActivityPreset(
  name: string,
  options: SaveActivityPresetOptions = {}
): Promise<SaveActivityPresetResult> {
  const safeName = sanitizePresetName(name);
  if (!safeName) {
    return { success: false, error: "Preset name is required" };
  }
  ensurePresetDir();
  const existing = readActivityPreset(safeName);
  const result = await captureActivityPreset(safeName, existing, options);
  if (result.success && result.preset) {
    writeActivityPreset(result.preset);
  }
  return result;
}

function readLastSessionPreset(): ActivityPreset | null {
  const file = lastSessionPath();
  if (!fs.existsSync(file)) return null;
  try {
    return normalizePreset(JSON.parse(fs.readFileSync(file, "utf-8")), "Last Session");
  } catch {
    return null;
  }
}

export function readLastSessionSnapshot(): ActivityPresetSummary | null {
  const preset = readLastSessionPreset();
  return preset ? summarizePreset(preset) : null;
}

function writeLastSessionPreset(preset: ActivityPreset): void {
  const file = lastSessionPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ ...preset, version: 2 }, null, 2) + "\n", "utf-8");
  fs.renameSync(temp, file);
}

/**
 * Snapshot all open Activities, VS Code windows, and non-editor apps to
 * ~/.config/reprompty/last-session.json. Refuses to overwrite an existing
 * snapshot with an empty window list so shutdown races don't wipe it.
 */
export async function saveLastSessionSnapshot(
  options: { minWindows?: number; activeTab?: string } = {}
): Promise<SaveActivityPresetResult> {
  const existing = readLastSessionPreset();
  const result = await captureActivityPreset("Last Session", existing, {
    activity: "all",
    includeApps: true,
    includeUntitledEditors: true,
    skipAutostart: true,
    snapAutostart: true,
    loadOnStartup: true,
    captureSidePanelWidth: true,
    activeTab: options.activeTab,
  });
  if (!result.success || !result.preset) return result;
  const minWindows = options.minWindows ?? 1;
  if (result.preset.windows.length < minWindows) {
    return { success: false, error: "No open windows to snapshot" };
  }
  writeLastSessionPreset(result.preset);
  return result;
}

function appWindowMatches(presetWin: PresetWindowEntry, live: AllWindowInfo): boolean {
  const presetClass = (presetWin.resourceClass || "").toLowerCase();
  const liveClass = (live.resourceClass || live.resourceName || live.processName || "").toLowerCase();
  if (presetClass && liveClass && (liveClass === presetClass || liveClass.includes(presetClass) || presetClass.includes(liveClass))) {
    if (!presetWin.windowTitleHint) return true;
    const hint = presetWin.windowTitleHint.toLowerCase();
    const liveTitle = live.title.toLowerCase();
    if (presetWin.snapOnly) {
      // Snap-only editor entries (Untitled (Workspace) / floating tab windows)
      // must match the stripped title exactly so they never hit another project window.
      return (
        stripEditorSuffix(liveTitle).trim() === stripEditorSuffix(hint).trim() ||
        liveTitle === hint
      );
    }
    // Exact title or shared app suffix (browsers change page titles across sessions).
    if (liveTitle === hint || liveTitle.includes(hint) || hint.includes(liveTitle)) return true;
    const suffix = hint.split(" - ").pop()?.trim();
    if (suffix && suffix.length >= 4 && liveTitle.includes(suffix)) return true;
  }
  return false;
}

function editorWindowMatches(presetWin: PresetWindowEntry, live: DetectedWindow): boolean {
  const folder = presetWin.folderPath;
  if (!folder) return false;
  if (live.folderPath === folder) return true;
  const folderBase = path.basename(folder);
  return workspaceNameFromTitle(live.title) === folderBase || live.title.includes(folderBase);
}

function launchDetachedApp(command: string, args: string[] = []): void {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

async function loadPresetObject(
  preset: ActivityPreset,
  options: LoadActivityPresetOptions = {}
): Promise<LoadActivityPresetResult> {
  const errors: string[] = [];
  let spawned = 0;
  let snapped = 0;
  let skippedAlreadyOpen = 0;
  let skippedAutostart = 0;

  try {
    const skipAutostart = options.skipAutostart !== false;
    const autostartEntries = skipAutostart ? listAutostartEntries() : [];

    // Resolve target Activity override (for merging an Activity preset into another Activity).
    let overrideActivityId: string | undefined;
    let overrideActivityName: string | undefined;
    if (options.targetActivity?.trim() && isActivitiesSupported()) {
      const ensured = ensureActivity(options.targetActivity.trim(), { cloneBase: true });
      if (!ensured.success || !ensured.activity) {
        errors.push(`Failed to ensure activity "${options.targetActivity}": ${ensured.error || "unknown"}`);
      } else {
        overrideActivityId = ensured.activity.id;
        overrideActivityName = ensured.activity.name;
      }
    }

    // Ensure every Activity referenced by the preset exists (without switching).
    const activityIdByName = new Map<string, string>();
    if (isActivitiesSupported() && !overrideActivityId) {
      const wantedNames = new Set<string>();
      if (preset.activityName) wantedNames.add(preset.activityName);
      for (const w of preset.windows) {
        if (w.enabled === false) continue;
        if (w.activityName) wantedNames.add(w.activityName);
      }
      for (const actName of wantedNames) {
        const res = ensureActivity(actName, { cloneBase: true });
        if (res.success && res.activity) {
          activityIdByName.set(actName.toLowerCase(), res.activity.id);
        } else if (res.error) {
          errors.push(`Failed to ensure activity "${actName}": ${res.error}`);
        }
      }
    }

    // Ensure desktops exist (for stock/current Activity).
    const existingDesktops = await listVirtualDesktops();
    const existingDesktopNames = new Set(existingDesktops.map((d) => d.name));
    const kwinSnapshot = isActivitiesSupported() ? getKwinSnapshot() : null;
    const currentActivity = kwinSnapshot?.currentActivity ?? null;
    const canEnsureDesktops =
      !isActivitiesSupported() ||
      !preset.activityId ||
      preset.activityId === currentActivity ||
      overrideActivityId === currentActivity;

    if (canEnsureDesktops) {
      const currentDesktopIds = new Set((kwinSnapshot?.desktops ?? []).map((d) => d.id));
      for (const desktop of preset.desktops) {
        // On patched KWin with per-activity virtual desktops, never create a
        // desktop belonging to a different Activity inside the current Activity,
        // and never create duplicate-named desktops when one already exists.
        if (isActivitiesSupported() && currentActivity) {
          if (desktop.activityId && desktop.activityId !== currentActivity) continue;
          if (desktop.id && currentDesktopIds.has(desktop.id)) continue;
        }
        if (!existingDesktopNames.has(desktop.name)) {
          const result = await ensureVirtualDesktop(desktop.name);
          if (!result.success) {
            errors.push(`Failed to create desktop "${desktop.name}": ${result.error || "unknown"}`);
          } else {
            existingDesktopNames.add(desktop.name);
          }
        }
      }
    }

    const activeWindows = preset.windows.filter((w) => w.enabled !== false);
    const openEditors = (await detectWindows({ force: true })).filter(isPresetEditorWindow);
    const openAll = process.platform === "linux" ? detectAllWindows() : [];

    const spawnedEntries: PresetWindowEntry[] = [];
    const usedSpawnEditorHandles = new Set<string>();
    const usedSpawnAppHandles = new Set<string>();
    const restoredBrowserKeys = new Set<string>();

    for (const w of activeWindows) {
      if (w.snapOnly) continue;
      if (w.app === "app" && skipAutostart) {
        const isAuto =
          Boolean(w.skipAutostart) ||
          isAutostartWindow(
            { resourceClass: w.resourceClass, command: w.command },
            autostartEntries
          );
        if (isAuto) {
          // Don't double-launch autostart apps, but still let the snap phase
          // reposition/maximize them once KDE autostart brings them up.
          skippedAutostart++;
          continue;
        }
      }

      if (w.app === "code") {
        if (!w.folderPath) continue;
        const alreadyOpen = openEditors.find(
          (live) =>
            editorWindowMatches(w, live) &&
            (!live.kdotoolHandle || !usedSpawnEditorHandles.has(live.kdotoolHandle))
        );
        if (alreadyOpen) {
          if (alreadyOpen.kdotoolHandle) usedSpawnEditorHandles.add(alreadyOpen.kdotoolHandle);
          skippedAlreadyOpen++;
          continue;
        }
        // When KDE Activities are active, let moveKwinWindow() handle exact
        // activity + desktop UUID + geometry placement instead of letting
        // spawnWindow() move by desktop name inside the current Activity.
        const result = await spawnWindow(
          w.folderPath,
          w.windowTitleHint,
          isActivitiesSupported() ? "" : w.desktopName
        );
        if (result.success) {
          spawned++;
          spawnedEntries.push(w);
        } else {
          errors.push(`Failed to spawn "${w.folderPath}": ${result.message}`);
        }
      } else {
        const alreadyOpen = openAll.find(
          (live) =>
            appWindowMatches(w, live) &&
            (!live.kdotoolHandle || !usedSpawnAppHandles.has(live.kdotoolHandle))
        );
        if (alreadyOpen) {
          if (alreadyOpen.kdotoolHandle) usedSpawnAppHandles.add(alreadyOpen.kdotoolHandle);
          skippedAlreadyOpen++;
          continue;
        }
        if (!w.command) {
          errors.push(`Skipped "${w.label ?? w.windowTitleHint}": no launch command recorded`);
          continue;
        }
        const browserKey = browserRestoreKey(w.command, w.args);
        if (browserKey) {
          if (restoredBrowserKeys.has(browserKey)) {
            // --restore-last-session already reopens all windows & tabs for this profile.
            spawnedEntries.push(w);
            continue;
          }
          restoredBrowserKeys.add(browserKey);
        }
        const launchArgs = withBrowserRestoreArgs(w.command, w.args);
        try {
          launchDetachedApp(w.command, launchArgs);
          spawned++;
          spawnedEntries.push(w);
        } catch (err) {
          errors.push(`Failed to launch "${w.label ?? w.command}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Wait briefly for newly spawned windows to appear before snapping geometries.
    const waitMs = options.waitMs ?? (spawnedEntries.length > 0 ? 10000 : 0);
    const pollMs = options.pollMs ?? 600;
    const deadline = Date.now() + waitMs;
    if (spawnedEntries.length > 0 && waitMs > 0) {
      while (Date.now() < deadline) {
        const curEditors = (await detectWindows({ force: true })).filter(isPresetEditorWindow);
        const curAll = process.platform === "linux" ? detectAllWindows() : [];
        const allFound = spawnedEntries.every((entry) =>
          entry.app === "code"
            ? curEditors.some((live) => editorWindowMatches(entry, live))
            : curAll.some((live) => appWindowMatches(entry, live))
        );
        if (allFound) break;
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    }

    // Snap & tag every enabled window (both freshly spawned and already open).
    const finalEditors = (await detectWindows({ force: true })).filter(isPresetEditorWindow);
    const finalAll = process.platform === "linux" ? detectAllWindows() : [];
    const cdpPort = getCdpPort();
    const usedHandles = new Set<string>();
    const deferredCrossActivity: Array<{
      handle: string;
      entry: PresetWindowEntry;
      targetActivity: string;
    }> = [];

    const recordSnapResult = (
      handle: string,
      entry: PresetWindowEntry,
      targetActivity: string | undefined,
      moveRes: ReturnType<typeof moveKwinWindow>
    ) => {
      if (moveRes.success) {
        snapped++;
        if (moveRes.desktopMatched === false && !entry.onAllDesktops && entry.desktopName) {
          if (moveRes.desktopMatchError) {
            errors.push(`Failed to place "${entry.label}": ${moveRes.desktopMatchError}`);
          } else if (options.allowActivityVisitForRestore && targetActivity && entry.desktopId) {
            deferredCrossActivity.push({ handle, entry, targetActivity });
          } else {
            errors.push(
              `Desktop "${entry.desktopName}" (${entry.desktopId ?? "no id"}) for "${entry.label}" is not in the active Activity — KWin only exposes desktops of the current Activity`
            );
          }
        }
      } else if (moveRes.error) {
        errors.push(`Failed to snap "${entry.label}": ${moveRes.error}`);
      }
    };

    const moveOptsForEntry = (
      entry: PresetWindowEntry,
      targetActivity: string | undefined
    ) => ({
      activity: targetActivity,
      ...(entry.onAllDesktops
        ? { onAllDesktops: true }
        : {
            desktopId: entry.desktopId,
            desktopName: entry.desktopId ? undefined : entry.desktopName || undefined,
          }),
      geometry: entry.geometry,
    });

    for (const w of activeWindows) {
      const targetActivity =
        overrideActivityId ??
        (w.activityName ? activityIdByName.get(w.activityName.toLowerCase()) : undefined) ??
        w.activityId ??
        (preset.activityName ? activityIdByName.get(preset.activityName.toLowerCase()) : undefined) ??
        preset.activityId;

      if (w.app === "code") {
        const match = finalEditors.find(
          (live) =>
            editorWindowMatches(w, live) &&
            (!live.kdotoolHandle || !usedHandles.has(live.kdotoolHandle))
        );
        if (!match) continue;
        if (match.kdotoolHandle) usedHandles.add(match.kdotoolHandle);

        if (match.kdotoolHandle && isActivitiesSupported()) {
          const moveRes = moveKwinWindow(match.kdotoolHandle, moveOptsForEntry(w, targetActivity));
          recordSnapResult(match.kdotoolHandle, w, targetActivity, moveRes);
        } else if (w.desktopName && match.handle && match.desktop !== w.desktopName) {
          try {
            await moveWindowToVirtualDesktop(match.handle, w.desktopName);
            snapped++;
          } catch (err) {
            errors.push(`Failed to move "${w.folderPath}" to "${w.desktopName}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (cdpPort && typeof w.sidePanelFraction === "number") {
          await setSidePanelSash(cdpPort, match.title, {
            sashFraction: w.sidePanelFraction,
          }).catch(() => {});
        }
      } else {
        const match = finalAll.find(
          (live) =>
            appWindowMatches(w, live) &&
            (!live.kdotoolHandle || !usedHandles.has(live.kdotoolHandle))
        );
        if (!match?.kdotoolHandle || !isActivitiesSupported()) continue;
        usedHandles.add(match.kdotoolHandle);

        const moveRes = moveKwinWindow(match.kdotoolHandle, moveOptsForEntry(w, targetActivity));
        recordSnapResult(match.kdotoolHandle, w, targetActivity, moveRes);
      }
    }

    // Also snap Reprompty's own window (position, maximize state, desktop, Activity).
    // Retry once with a fresh snapshot if its KWin window handle rotated during startup.
    if (preset.repromptyWindow && isActivitiesSupported()) {
      const findRepWin = (list: AllWindowInfo[]) =>
        list.find(
          (live) =>
            (live.resourceClass || live.resourceName || live.processName || "").toLowerCase() ===
              "reprompty" && live.kdotoolHandle
        );
      let repWin = findRepWin(finalAll);
      let repHandle = repWin?.kdotoolHandle;
      if (repHandle) {
        const rw = preset.repromptyWindow;
        const repActivity =
          overrideActivityId ??
          (rw.activityName ? activityIdByName.get(rw.activityName.toLowerCase()) : undefined) ??
          rw.activityId ??
          rw.activityName;
        const repOpts = {
          activity: repActivity,
          desktopId: rw.desktopId,
          desktopName: rw.desktopId ? undefined : rw.desktopName || undefined,
          geometry: rw.geometry,
        };
        let moveRes = moveKwinWindow(repHandle, repOpts);
        if (!moveRes.success && moveRes.error?.includes("Window not found in KWin")) {
          const refreshed = detectAllWindows();
          const freshRepWin = findRepWin(refreshed);
          if (freshRepWin?.kdotoolHandle && freshRepWin.kdotoolHandle !== repHandle) {
            repWin = freshRepWin;
            repHandle = freshRepWin.kdotoolHandle;
            moveRes = moveKwinWindow(repHandle, repOpts);
          }
        }
        if (moveRes.success) {
          snapped++;
          if (
            moveRes.desktopMatched === false &&
            rw.desktopName &&
            options.allowActivityVisitForRestore &&
            repActivity &&
            rw.desktopId
          ) {
            deferredCrossActivity.push({
              handle: repHandle,
              entry: {
                id: "reprompty-window",
                app: "app",
                label: "Reprompty",
                desktopId: rw.desktopId,
                desktopName: rw.desktopName,
                activityId: repActivity,
                activityName: rw.activityName,
                windowTitleHint: "Reprompty",
                geometry: rw.geometry,
              },
              targetActivity: repActivity,
            });
          } else if (moveRes.desktopMatched === false && rw.desktopName) {
            errors.push(
              moveRes.desktopMatchError
                ? `Failed to place Reprompty: ${moveRes.desktopMatchError}`
                : `Desktop "${rw.desktopName}" (${rw.desktopId ?? "no id"}) for Reprompty is not in the active Activity`
            );
          }
        } else if (moveRes.error) {
          errors.push(`Failed to snap Reprompty: ${moveRes.error}`);
        }
      }
    }

    // Boot-restore only: patched KWin exposes workspace.desktops for the active
    // Activity only, so briefly visit each non-current Activity once to place
    // its windows on their exact desktop UUIDs, then return immediately.
    if (options.allowActivityVisitForRestore && deferredCrossActivity.length > 0 && isActivitiesSupported()) {
      const originalActivity = getCurrentActivityId();
      const byActivity = new Map<string, typeof deferredCrossActivity>();
      for (const item of deferredCrossActivity) {
        const list = byActivity.get(item.targetActivity) ?? [];
        list.push(item);
        byActivity.set(item.targetActivity, list);
      }
      let switched = false;
      try {
        for (const [actId, items] of byActivity) {
          if (originalActivity && actId === originalActivity) continue;
          const sw = setCurrentActivity(actId);
          if (!sw.success) {
            for (const item of items) {
              errors.push(`Could not visit Activity "${item.entry.activityName ?? actId}" to snap "${item.entry.label}": ${sw.error || "failed"}`);
            }
            continue;
          }
          switched = true;
          const waitUntil = Date.now() + 1000;
          while (Date.now() < waitUntil) {
            if (getCurrentActivityId() === actId) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
          for (const item of items) {
            const res = moveKwinWindow(item.handle, {
              activity: actId,
              desktopId: item.entry.desktopId,
              geometry: item.entry.geometry,
            });
            if (!res.success) {
              errors.push(`Failed to snap "${item.entry.label}" in "${item.entry.activityName ?? actId}": ${res.error || "unknown"}`);
            } else if (res.desktopMatched === false && item.entry.desktopName) {
              errors.push(`Desktop "${item.entry.desktopName}" (${item.entry.desktopId}) still not found in Activity "${item.entry.activityName ?? actId}"`);
            }
          }
        }
      } finally {
        if (switched && originalActivity) {
          setCurrentActivity(originalActivity);
        }
      }
    }

    // Record any newly ensured override activity name cleanly for caller context.
    void overrideActivityName;

    return {
      success: errors.length === 0 || spawned > 0 || snapped > 0,
      presetName: preset.name,
      spawned,
      snapped,
      skippedAlreadyOpen,
      skippedAutostart,
      errors,
    };
  } catch (error) {
    return {
      success: false,
      presetName: preset.name,
      spawned,
      snapped,
      skippedAlreadyOpen,
      skippedAutostart,
      errors: [...errors, error instanceof Error ? error.message : String(error)],
    };
  }
}

export async function loadActivityPreset(
  name: string,
  options: LoadActivityPresetOptions = {}
): Promise<LoadActivityPresetResult> {
  const preset = readActivityPreset(name);
  if (!preset) {
    return {
      success: false,
      presetName: name,
      spawned: 0,
      snapped: 0,
      skippedAlreadyOpen: 0,
      skippedAutostart: 0,
      errors: [`Preset "${name}" not found`],
    };
  }
  return loadPresetObject(preset, options);
}

export async function loadLastSessionSnapshot(
  options: LoadActivityPresetOptions = {}
): Promise<LoadActivityPresetResult> {
  const preset = readLastSessionPreset();
  if (!preset) {
    return {
      success: false,
      presetName: "Last Session",
      spawned: 0,
      snapped: 0,
      skippedAlreadyOpen: 0,
      skippedAutostart: 0,
      errors: ["No automatic session snapshot saved yet"],
    };
  }
  return loadPresetObject(preset, options);
}

export function listActivityPresetNames(): string[] {
  ensurePresetDir();
  try {
    return fs
      .readdirSync(presetDir())
      .filter((f) => f.endsWith(".json"))
      .map((f) => path.basename(f, ".json"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function listActivityPresets(): ActivityPresetSummary[] {
  const summaries: ActivityPresetSummary[] = [];
  for (const name of listActivityPresetNames()) {
    const preset = readActivityPreset(name);
    if (preset) summaries.push(summarizePreset(preset));
  }
  return summaries;
}

export function setPresetLoadOnStartup(
  name: string,
  loadOnStartup: boolean
): { success: boolean; preset?: ActivityPresetSummary; error?: string } {
  const preset = readActivityPreset(name);
  if (!preset) return { success: false, error: `Preset "${name}" not found` };
  preset.loadOnStartup = Boolean(loadOnStartup);
  preset.updatedAt = new Date().toISOString();
  writeActivityPreset(preset);
  return { success: true, preset: summarizePreset(preset) };
}

export function setPresetWindowEnabled(
  name: string,
  windowId: string,
  enabled: boolean
): { success: boolean; preset?: ActivityPresetSummary; error?: string } {
  const preset = readActivityPreset(name);
  if (!preset) return { success: false, error: `Preset "${name}" not found` };
  const target = preset.windows.find((w) => w.id === windowId);
  if (!target) return { success: false, error: `Window "${windowId}" not found in preset "${name}"` };
  target.enabled = Boolean(enabled);
  preset.updatedAt = new Date().toISOString();
  writeActivityPreset(preset);
  return { success: true, preset: summarizePreset(preset) };
}

export function deleteActivityPreset(name: string): { success: boolean; error?: string } {
  const file = getPresetPath(name);
  if (!fs.existsSync(file)) {
    return { success: false, error: `Preset "${name}" not found` };
  }
  try {
    fs.unlinkSync(file);
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface CompositorReadinessOptions {
  initialDelayMs?: number;
  pollMs?: number;
  timeoutMs?: number;
  consecutiveOk?: number;
  checkReady?: () => { ready: boolean; reason?: string } | Promise<{ ready: boolean; reason?: string }>;
  shouldAbort?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait until KWin VirtualDesktopManager and ActivityManager answer cleanly
 * without injecting KWin scripts, so boot restore doesn't pile onto a startup stall.
 */
export async function waitForCompositorReady(
  options: CompositorReadinessOptions = {}
): Promise<{ ready: boolean; aborted: boolean; attempts: number; lastReason?: string }> {
  const initialDelayMs = options.initialDelayMs ?? 3000;
  const pollMs = options.pollMs ?? 1500;
  const timeoutMs = options.timeoutMs ?? 60000;
  const required = Math.max(1, options.consecutiveOk ?? 2);
  const sleepFn = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const check = options.checkReady ?? (() => checkKwinReady());

  if (!options.checkReady && (process.platform !== "linux" || !isActivitiesSupported())) {
    return { ready: true, aborted: false, attempts: 0 };
  }

  if (options.shouldAbort?.()) return { ready: false, aborted: true, attempts: 0 };
  if (initialDelayMs > 0) await sleepFn(initialDelayMs);

  const deadline = Date.now() + timeoutMs;
  let attempts = 0;
  let okStreak = 0;
  let lastReason: string | undefined;

  while (true) {
    if (options.shouldAbort?.()) {
      return { ready: false, aborted: true, attempts, lastReason };
    }
    attempts++;
    try {
      const res = await check();
      if (res.ready) {
        okStreak++;
        lastReason = undefined;
        if (okStreak >= required) {
          return { ready: true, aborted: false, attempts };
        }
      } else {
        okStreak = 0;
        lastReason = res.reason;
      }
    } catch (err) {
      okStreak = 0;
      lastReason = err instanceof Error ? err.message : String(err);
    }
    if (Date.now() >= deadline) {
      return { ready: false, aborted: false, attempts, lastReason };
    }
    await sleepFn(pollMs);
  }
}

/**
 * Restore the automatic last-session snapshot (if present) and every preset
 * with loadOnStartup=true. Respects global restorePresetsOnStartup unless forced.
 */
export async function loadStartupActivityPresets(
  options: { force?: boolean; waitMs?: number } = {}
): Promise<{
  ran: boolean;
  presets: string[];
  results: LoadActivityPresetResult[];
}> {
  if (!options.force && !readSettings().restorePresetsOnStartup) {
    return { ran: false, presets: [], results: [] };
  }
  const waitMs = options.waitMs ?? 20000;
  const presets: string[] = [];
  const results: LoadActivityPresetResult[] = [];

  const lastSession = readLastSessionPreset();
  if (lastSession && (lastSession.windows.some((w) => w.enabled !== false) || lastSession.repromptyWindow)) {
    presets.push("Last Session");
    results.push(
      await loadPresetObject(lastSession, {
        waitMs,
        skipAutostart: true,
        allowActivityVisitForRestore: true,
      })
    );
  }

  const enabled = listActivityPresets().filter((p) => p.loadOnStartup);
  for (const preset of enabled) {
    presets.push(preset.name);
    results.push(
      await loadActivityPreset(preset.name, {
        waitMs,
        skipAutostart: true,
        allowActivityVisitForRestore: true,
      })
    );
  }
  return {
    ran: true,
    presets,
    results,
  };
}
