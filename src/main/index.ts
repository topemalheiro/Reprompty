// ============================================================================
// REPROMPTY - Electron Main Process
// ============================================================================

// Restore session env vars before any Electron/KWin/D-Bus code runs.
// .desktop autostart sometimes strips XDG_/WAYLAND_/DBUS_ variables.
import { ensureLinuxSessionEnv } from "../platform/linux.js";
ensureLinuxSessionEnv();

import fs from "node:fs";
import nodePath from "node:path";
import { join } from "node:path";
import { scriptManager } from "../core/script-manager.js";
import { spawnTargetManager } from "../core/spawn-target-manager.js";
import { connectionManager } from "../core/connection-manager.js";
import { layoutManager } from "../core/layout-manager.js";
import { listVirtualDesktops } from "../core/virtual-desktop-manager.js";
import {
  ensureActivity,
  isActivitiesSupported,
  listActivities,
  setCurrentActivity,
} from "../core/activity-manager.js";
import {
  deleteActivityPreset,
  listActivityPresets,
  loadActivityPreset,
  loadStartupActivityPresets,
  readLastSessionSnapshot,
  saveActivityPreset,
  saveLastSessionSnapshot,
  setPresetLoadOnStartup,
  setPresetWindowEnabled,
  waitForCompositorReady,
} from "../core/activity-preset-manager.js";
import { getOrCreateIpcClient, removeIpcClient } from "../core/ipc-client.js";
import { getCdpWindowSignature } from "../core/cdp-client.js";
import type { VSCodeWindowConfig } from "../core/connection-manager.js";
import { findExecutable } from "../core/which.js";
import { readSettings, writeSettings } from "../core/settings.js";
import { setupClaudeUsage } from "./claude-usage.js";
import { setupAgentAccounts } from "./agent-accounts.js";
import * as platform from "../platform/index.js";

// CRITICAL EARLY LOG - write directly to stderr to bypass any console override
let logFile: string;

function setupEarlyLogging() {
  try {
    const homeDir = process.env.USERPROFILE || process.env.HOME || ".";
    const logDir = nodePath.join(homeDir, "reprompty-logs");
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    logFile = nodePath.join(logDir, `reprompty-${new Date().toISOString().split('T')[0]}.log`);
    
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;

    console.log = (...args: any[]) => {
      const msg = args.map((a: any) => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
      const timestamp = new Date().toISOString();
      const logLine = `[${timestamp}] ${msg}\n`;
      try { fs.appendFileSync(logFile!, logLine); } catch { /* ignore */ }
      origLog.apply(console, args);
    };
    console.warn = (...args: any[]) => {
      const msg = args.map((a: any) => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
      const timestamp = new Date().toISOString();
      const logLine = `[${timestamp}] WARN: ${msg}\n`;
      try { fs.appendFileSync(logFile!, logLine); } catch { /* ignore */ }
      origWarn.apply(console, args);
    };
    console.error = (...args: any[]) => {
      const msg = args.map((a: any) => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
      const timestamp = new Date().toISOString();
      const logLine = `[${timestamp}] ERROR: ${msg}\n`;
      try { fs.appendFileSync(logFile!, logLine); } catch { /* ignore */ }
      origErr.apply(console, args);
    };
    
    console.log("=== EARLY LOGGING SETUP ===");
    console.log("process.resourcesPath:", process.resourcesPath);
    console.log("User home:", homeDir);
    console.log("Log file:", logFile);
    console.log("process.versions.electron:", process.versions?.electron);
  } catch (e) {
    process.stderr.write(`Failed to setup early logging: ${e}\n`);
  }
}

setupEarlyLogging();

// Verify we're actually in Electron
const isInElectron = !!process.versions?.electron;
console.log("[Main] Running in Electron:", isInElectron);
console.log("[Main] Electron version:", process.versions?.electron);

if (!isInElectron) {
  console.error("❌ FATAL: Not running in Electron main process!");
  process.exit(1);
}

// Use a single require('electron') call and destructure
let electronModule = require('electron');

// If ELECTRON_RUN_AS_NODE is set, require('electron') returns the npm package string.
// Detect this and force a re-require after clearing the env var.
if (typeof electronModule === 'string' || !electronModule.app) {
  if (process.env.ELECTRON_RUN_AS_NODE || process.env.ELECTRON_NO_ATTACH_CONSOLE) {
    console.warn('[Main] Detected Electron Node mode (ELECTRON_RUN_AS_NODE is set). Clearing and re-requiring electron...');
    delete process.env.ELECTRON_RUN_AS_NODE;
    delete process.env.ELECTRON_NO_ATTACH_CONSOLE;
    // Clear the module cache so require('electron') re-resolves
    delete (require as any).cache[(require as any).resolve('electron')];
    electronModule = require('electron');
  }
}

if (typeof electronModule === 'string' || !electronModule.app) {
  console.error('❌ FATAL: require("electron") returned the npm package string instead of the Electron API.');
  console.error('   This usually means ELECTRON_RUN_AS_NODE is set in the launch environment.');
  console.error('   Value received:', electronModule);
  process.exit(1);
}

const electron = {
  app: electronModule.app,
  BrowserWindow: electronModule.BrowserWindow,
  Tray: electronModule.Tray,
  Menu: electronModule.Menu,
  nativeImage: electronModule.nativeImage,
  ipcMain: electronModule.ipcMain,
  shell: electronModule.shell,
  dialog: electronModule.dialog,
  globalShortcut: (electronModule as any).globalShortcut,
  safeStorage: electronModule.safeStorage,
  powerMonitor: (electronModule as any).powerMonitor,
  webContents: electronModule.webContents,
};

console.log("[Main] Electron modules loaded");
console.log("[Main] app:", typeof electron.app);
console.log("[Main] nativeImage:", typeof electron.nativeImage);
console.log("[Main] BrowserWindow:", typeof electron.BrowserWindow);
console.log("[Main] Session env:", {
  XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE,
  WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
  DISPLAY: process.env.DISPLAY,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS?.replace(/=.*/, "=..."),
});

// ============================================================================
// APP SETUP
// ============================================================================

// Only import MCP tools when needed (lazy load)
let runMCPTool: (toolName: string, args: Record<string, unknown>) => Promise<string>;

// Electron main process
let mainWindow: any = null;
let tray: any = null;

const isDev = !electron.app.isPackaged;

// A second launch focuses the running app instead of starting another one.
if (!electron.app.requestSingleInstanceLock()) {
  console.log("[Main] Reprompty is already running; focusing it instead");
  electron.app.quit();
  process.exit(0);
}

electron.app.on("second-instance", () => {
  if (!mainWindow) {
    if (electron.app.isReady()) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function createWindow() {
  console.log("[Main] isDev:", isDev);
  console.log("[Main] app.isPackaged:", electron.app.isPackaged);
  
  // Mouse mascot icon for taskbar
  const mouseIcon = electron.nativeImage.createFromDataURL("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAo0lEQVR4nO1VQQ7AIAjz/2/0L9udSYsdsmShybIIFhoRHKOBMOf1+E5wYCBme8sJB2I+hQMF7PoVTmjzqpZMQJQjqy05gU/vgEcq6wJLtjVd2ZEvHZ6AI8m8xIo/LXlEQKoI73KxtSSC1df+rQB2UaV2RAnZOuUUPDtqQRZrS0zEHt0nCWDBU0cwSpTpk0REX8GSYbQSUDKSUSeUvAeNRuNvuAGWDeYFCd9ApQAAAABJRU5ErkJggg==");

  mainWindow = new electron.BrowserWindow({
    width: 900,
    height: 700,
    title: "Reprompty",
    icon: mouseIcon,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: join(__dirname, "../preload/index.js"),
      webviewTag: true,
    },
  });

  // Set by `vite` (vite-plugin-electron) in dev, for hot reload.
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    mainWindow.loadURL(devServerUrl);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  mainWindow.on("close", (event: any) => {
    if (tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function createTray() {
  console.log("=== CREATE TRAY START ===");
  console.log("[Tray] isDev:", isDev);
  console.log("[Tray] __dirname:", __dirname);
  console.log("[Tray] process.resourcesPath:", process.resourcesPath);
  
  let icon;
  
  // build-resources/ when run from source, resources/ in an installed app.
  const iconPaths = [
    join(__dirname, "../../build-resources/tray.png"),
    join(__dirname, "../../build-resources/icon.png"),
    ...(process.resourcesPath
      ? [
          join(process.resourcesPath, "tray.png"),
          join(process.resourcesPath, "icon.png"),
          join(process.resourcesPath, "icon.ico"),
        ]
      : []),
  ];
  
  // Try createFromPath for each file (works better with ICO files)
  for (const iconPath of iconPaths) {
    try {
      console.log("[Tray] Trying createFromPath:", iconPath);
      if (fs.existsSync(iconPath)) {
        const size = fs.statSync(iconPath).size;
        console.log("[Tray] File exists, size:", size);
        
        icon = electron.nativeImage.createFromPath(iconPath);
        console.log("[Tray] Created icon from path, size:", icon.getSize(), "isEmpty:", icon.isEmpty());
        
        if (!icon.isEmpty() && icon.getSize().width > 0) {
          console.log("[Tray] ✅ Successfully loaded icon from:", iconPath);
          break;
        } else {
          console.log("[Tray] Icon is empty, trying next source");
        }
      }
    } catch (e) {
      console.log("[Tray] Failed to load from path:", e);
    }
  }
  
  // If no icon loaded, use fallback base64
  if (!icon || icon.isEmpty()) {
    console.log("[Tray] Using fallback base64 icon");
    // Fallback: 32x32 mouse mascot icon (cyan)
    const iconDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAo0lEQVR4nO1VQQ7AIAjz/2/0L9udSYsdsmShybIIFhoRHKOBMOf1+E5wYCBme8sJB2I+hQMF7PoVTmjzqpZMQJQjqy05gU/vgEcq6wJLtjVd2ZEvHZ6AI8m8xIo/LXlEQKoI73KxtSSC1df+rQB2UaV2RAnZOuUUPDtqQRZrS0zEHt0nCWDBU0cwSpTpk0REX8GSYbQSUDKSUSeUvAeNRuNvuAGWDeYFCd9ApQAAAABJRU5ErkJggg==";
    
    try {
      icon = electron.nativeImage.createFromDataURL(iconDataUrl);
      console.log("[Tray] Created from data URL, size:", icon.getSize(), "isEmpty:", icon.isEmpty());
    } catch (e) {
      console.log("[Tray] Error creating from data URL:", e);
    }
  }
  
  const size = icon?.getSize();
  console.log("[Tray] Final icon size:", size);
  console.log("[Tray] Is empty:", icon?.isEmpty());
  
  if (!icon || icon.isEmpty()) {
    console.error("[Tray] ❌ ERROR: Icon is empty! Cannot create tray without valid icon.");
    return; // Don't create tray with empty icon
  }
  
  console.log("[Tray] ✅ Icon loaded successfully");
  console.log("[Tray] Creating new Tray...");
  tray = new electron.Tray(icon);
  console.log("[Tray] ✅ Tray created:", tray);
  
  const contextMenu = electron.Menu.buildFromTemplate([
    {
      label: "Show Reprompty",
      click: () => {
        mainWindow?.show();
        mainWindow?.focus();
      }
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        tray?.destroy();
        tray = null;
        electron.app.quit();
      }
    }
  ]);
  
  tray.setToolTip("Reprompty");
  tray.setContextMenu(contextMenu);
  
  tray.on("double-click", () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
  
  console.log("=== CREATE TRAY END ===");
}

// Forward script events to renderer
scriptManager.on("script-output", (data: any) => {
  mainWindow?.webContents?.send("script-output", data);
});
scriptManager.on("script-status-changed", (data: any) => {
  mainWindow?.webContents?.send("script-status-changed", data);
});

// Claude Code account, 5-hour usage and the usage throttle (the Accounts tab)
const claudeUsage = setupClaudeUsage(electron.ipcMain, (state) => {
  mainWindow?.webContents?.send("claude-usage-updated", state);
});

// Antigravity & Codex accounts, usage, and throttles (the Accounts tab)
const agentAccounts = setupAgentAccounts(
  electron.ipcMain,
  (state) => mainWindow?.webContents?.send("antigravity-usage-updated", state),
  (state) => mainWindow?.webContents?.send("codex-usage-updated", state)
);

// App lifecycle
electron.app.whenReady().then(() => {
  console.log("=== APP READY ===");
  createWindow();
  createTray();

  // Auto-start registered scripts
  try {
    scriptManager.autoStartScripts();
    console.log("[Main] Script auto-start complete");
  } catch (err) {
    console.error("[Main] Script auto-start failed:", err);
  }

  // Auto-start Llama.cpp presets flagged for startup
  try {
    const config = readLlamaConfig();
    const autostart = Array.isArray(config.autostart) ? (config.autostart as string[]) : [];
    if (autostart.length > 0) {
      console.log("[Main] Auto-starting Llama.cpp presets:", autostart);
      for (const presetName of autostart) {
        try {
          const binary = getLlamaServerPath();
          if (!binary) {
            console.warn(`[Main] Cannot auto-start '${presetName}': llama-server binary not found`);
            continue;
          }
          const presetPath = nodePath.join(LLAMA_PRESETS_DIR, `${presetName}.json`);
          if (!fs.existsSync(presetPath)) {
            console.warn(`[Main] Cannot auto-start '${presetName}': preset file not found`);
            continue;
          }
          // Re-use the existing start logic via IPC isn't possible here,
          // so we inline the spawn directly.
          const preset = JSON.parse(fs.readFileSync(presetPath, "utf-8"));
          if (!preset.modelPath) {
            console.warn(`[Main] Cannot auto-start '${presetName}': no model file chosen`);
            continue;
          }
          if (getRunningServerForPreset(presetName)) {
            console.log(`[Main] Preset '${presetName}' already running, skipping autostart`);
            continue;
          }
          const args = [
            "-m", preset.modelPath,
            "--port", String(preset.port || 8080),
            "-c", String(preset.contextSize || 4096),
            "-t", String(preset.threads || 4),
            "-b", String(preset.batchSize || 512),
            "-ub", String(preset.ubatchSize || 512),
            "--temp", String(preset.temperature ?? 0.8),
            "--top-p", String(preset.topP ?? 0.9),
            "--top-k", String(preset.topK ?? 40),
            "--repeat-penalty", String(preset.repeatPenalty ?? 1.1),
            "-n", String(preset.maxTokens ?? -1),
          ];
          if (preset.gpuLayers) args.push("-ngl", String(preset.gpuLayers));
          if (preset.chatTemplate) args.push("--chat-template", preset.chatTemplate);
          if (preset.extraArgs) args.push(...preset.extraArgs.split(/\s+/).filter(Boolean));
          const logPath = nodePath.join(LLAMA_LOGS_DIR, `${presetName}-${Date.now()}.log`);
          const logFd = fs.openSync(logPath, "a");
          const proc = spawn(binary, args, {
            detached: true,
            stdio: ["ignore", logFd, logFd],
            windowsHide: true,
          });
          proc.unref();
          fs.closeSync(logFd);
          const servers = readServersRegistry();
          servers.push({
            pid: proc.pid!,
            port: preset.port || 8080,
            preset: presetName,
            startedAt: new Date().toISOString(),
            logPath,
          });
          writeServersRegistry(servers);
          console.log(`[Main] Auto-started '${presetName}' on port ${preset.port || 8080} (PID ${proc.pid})`);
        } catch (err) {
          console.error(`[Main] Failed to auto-start preset '${presetName}':`, err);
        }
      }
    }
  } catch (err) {
    console.error("[Main] Llama.cpp autostart failed:", err);
  }

  // Register global shortcuts for layout slots (skip on Wayland — Electron's
  // globalShortcut is X11-based and can destabilize Plasma/KWin).
  // Also skip in safe-start mode or when explicitly disabled.
  const safeStart = process.env.REPROMPTY_SAFE_START === "1";
  const isWaylandSession =
    process.env.XDG_SESSION_TYPE === "wayland" ||
    !!process.env.WAYLAND_DISPLAY ||
    fs.existsSync("/run/user/" + (process.getuid?.() || 0) + "/wayland-0");
  const disableGlobalShortcuts =
    safeStart || process.env.REPROMPTY_DISABLE_GLOBAL_SHORTCUTS === "1";
  if (!isWaylandSession && !disableGlobalShortcuts) {
    try {
      const slots = layoutManager.listSlots();
      for (const slot of slots) {
        if (slot.hotkey) {
          const registered = electron.globalShortcut.register(slot.hotkey, () => {
            console.log(`[GlobalShortcut] Triggered slot ${slot.letter}: ${slot.name}`);
            layoutManager.applySlotByLetter(slot.letter);
          });
          if (registered) {
            console.log(`[GlobalShortcut] Registered ${slot.hotkey} for slot ${slot.letter}`);
          } else {
            console.warn(`[GlobalShortcut] Failed to register ${slot.hotkey} for slot ${slot.letter}`);
          }
        }
      }
    } catch (err) {
      console.error("[GlobalShortcut] Registration failed:", err);
    }
  } else {
    if (disableGlobalShortcuts) {
      console.log("[GlobalShortcut] Skipping registration (safe-start or disabled)");
    } else {
      console.log("[GlobalShortcut] Skipping registration on Wayland session");
    }
  }

  // Start window auto-detection polling (off by default on Linux; enable with
  // REPROMPTY_ENABLE_WINDOW_POLL=1). Constant kdotool/KWin traffic at login
  // destabilizes Plasma on Wayland.
  const pollingEnabled = process.env.REPROMPTY_ENABLE_WINDOW_POLL === "1";
  if (pollingEnabled) {
    console.log("[WindowPolling] Enabled via REPROMPTY_ENABLE_WINDOW_POLL");
    setTimeout(async () => {
      try {
        const windows = await platform.detectWindows();
        mainWindow?.webContents?.send("windows-detected", windows);
      } catch (err) {
        console.error("[WindowPolling] Initial detection error:", err);
      }
    }, 3000);

    setInterval(async () => {
      try {
        const windows = await platform.detectWindows();
        mainWindow?.webContents?.send("windows-detected", windows);
      } catch (err) {
        console.error("[WindowPolling] Poll error:", err);
      }
    }, 10000);
  } else if (process.env.REPROMPTY_DISABLE_WINDOW_WATCH === "1") {
    console.log("[WindowWatch] Disabled via REPROMPTY_DISABLE_WINDOW_WATCH");
  } else {
    startWindowWatch();
  }

  claudeUsage.start();
  agentAccounts.start();

  // Optional reboot restore: wait until KWin VirtualDesktopManager and
  // ActivityManager answer cleanly before restoring the last-session snapshot
  // (plus any presets marked loadOnStartup=true). Auto-snapshot stays paused
  // throughout startup restore and shutdown so partial states never clobber it.
  if (readSettings().restorePresetsOnStartup) {
    startupRestoreInProgress = true;
    console.log("[ActivityPresets] restorePresetsOnStartup enabled; waiting for compositor readiness");
    startupRestoreTimer = setTimeout(() => {
      startupRestoreTimer = null;
      void (async () => {
        const readiness = await waitForCompositorReady({
          initialDelayMs: 0,
          pollMs: 1500,
          timeoutMs: 60000,
          consecutiveOk: 2,
          shouldAbort: () => shuttingDown,
        });
        if (readiness.aborted || shuttingDown) {
          console.log("[ActivityPresets] Startup restore aborted during shutdown");
          return;
        }
        if (!readiness.ready) {
          console.warn(
            `[ActivityPresets] Compositor readiness timed out after ${readiness.attempts} checks (${readiness.lastReason ?? "unknown"}); proceeding with restore`
          );
        } else {
          console.log(`[ActivityPresets] Compositor ready after ${readiness.attempts} check(s); starting restore`);
        }
        const res = await loadStartupActivityPresets();
        console.log("[ActivityPresets] Startup restore complete:", JSON.stringify(res.results));
      })()
        .catch((err) => {
          console.error("[ActivityPresets] Startup restore failed:", err);
        })
        .finally(() => {
          startupRestoreInProgress = false;
          syncAutoSnapshotTimer();
        });
    }, 3000);
  } else {
    syncAutoSnapshotTimer();
  }

  electron.powerMonitor?.on?.("shutdown", () => {
    beginCleanShutdown("powerMonitor-shutdown");
  });
});

const ALLOWED_TABS = new Set(["windows", "send", "spawn", "scripts", "portainer", "llamacpp", "accounts"]);
let lastActiveTab: string = "windows";

const AUTO_SNAPSHOT_INTERVAL_MS = 20_000;
let autoSnapshotTimer: ReturnType<typeof setInterval> | null = null;
let startupRestoreTimer: ReturnType<typeof setTimeout> | null = null;
let autoSnapshotBusy = false;
let startupRestoreInProgress = false;
let shuttingDown = false;
let cleanShutdownStarted = false;

function markShuttingDown(): void {
  shuttingDown = true;
  if (startupRestoreTimer) {
    clearTimeout(startupRestoreTimer);
    startupRestoreTimer = null;
  }
  if (autoSnapshotTimer) {
    clearInterval(autoSnapshotTimer);
    autoSnapshotTimer = null;
  }
}

function beginCleanShutdown(source: string): void {
  if (cleanShutdownStarted) return;
  cleanShutdownStarted = true;
  console.log(`[Main] Clean shutdown triggered (${source})`);
  markShuttingDown();
  if (tray) {
    try {
      tray.destroy();
    } catch {
      // Ignore tray teardown errors during shutdown
    }
    tray = null;
  }
  try { claudeUsage.stop(); } catch { /* ignore */ }
  try { agentAccounts.stop(); } catch { /* ignore */ }
  try { scriptManager.stopAll(); } catch { /* ignore */ }
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(signal, () => {
    beginCleanShutdown(signal);
    electron.app.quit();
    const forceExit = setTimeout(() => electron.app.exit(0), 1500);
    forceExit.unref?.();
  });
}

async function runAutoSnapshot(): Promise<void> {
  if (shuttingDown || startupRestoreInProgress || autoSnapshotBusy) return;
  if (!readSettings().restorePresetsOnStartup) return;
  autoSnapshotBusy = true;
  try {
    const res = await saveLastSessionSnapshot({ minWindows: 1, activeTab: lastActiveTab });
    if (res.success) {
      const summary = readLastSessionSnapshot();
      mainWindow?.webContents?.send("last-session-updated", summary);
    }
  } catch (err) {
    console.error("[ActivityPresets] Auto-snapshot failed:", err);
  } finally {
    autoSnapshotBusy = false;
  }
}

function syncAutoSnapshotTimer(): void {
  const shouldRun = Boolean(readSettings().restorePresetsOnStartup) && !shuttingDown;
  if (shouldRun && !autoSnapshotTimer) {
    autoSnapshotTimer = setInterval(() => {
      void runAutoSnapshot();
    }, AUTO_SNAPSHOT_INTERVAL_MS);
  } else if (!shouldRun && autoSnapshotTimer) {
    clearInterval(autoSnapshotTimer);
    autoSnapshotTimer = null;
  }
}

// Keep the Windows tab current without polling KWin: watch VS Code's CDP target
// list (one localhost HTTP request) and run full detection only when the set of
// editor windows or agent panels changes. Showing Reprompty from the tray also
// refreshes, which covers editors that don't expose CDP.
const WINDOW_WATCH_START_DELAY_MS = 15000;
const WINDOW_WATCH_INTERVAL_MS = 3000;

function startWindowWatch(): void {
  let lastSignature: string | null = null;
  let pendingSignature: string | null = null;
  let busy = false;

  const pushWindows = async (force: boolean) => {
    const windows = await platform.detectWindows({ force });
    mainWindow?.webContents?.send("windows-detected", windows);
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const port = platform.getCdpPort();
      // No VS Code (or no CDP) reads as "no windows", so closing the last one still refreshes.
      const signature = port ? await getCdpWindowSignature(port).catch(() => "") : "";
      if (signature === lastSignature) {
        pendingSignature = null;
        return;
      }
      // Wait one more tick for the list to settle, so VS Code restoring several
      // windows at once costs one detection instead of one per window.
      if (signature !== pendingSignature) {
        pendingSignature = signature;
        return;
      }
      // Recorded before detecting so a failing detection isn't retried every tick.
      lastSignature = signature;
      pendingSignature = null;
      await pushWindows(true);
    } catch (err) {
      console.error("[WindowWatch] Detection error:", err);
    } finally {
      busy = false;
    }
  };

  console.log("[WindowWatch] Watching CDP targets for window changes");
  setTimeout(() => {
    void tick();
    setInterval(() => void tick(), WINDOW_WATCH_INTERVAL_MS);
    mainWindow?.on("show", () => {
      pushWindows(false).catch((err) => console.error("[WindowWatch] Detection error:", err));
    });
  }, WINDOW_WATCH_START_DELAY_MS);
}

electron.app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    electron.app.quit();
  }
});

electron.app.on("activate", () => {
  if (electron.BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// IPC handlers for MCP tools
electron.ipcMain.handle("run-mcp-tool", async (_event: any, toolName: string, args: Record<string, unknown>) => {
  console.log("[IPC] run-mcp-tool request:", toolName, args);
  if (!runMCPTool) {
    const mcpModule = await import("../mcp/index.js");
    runMCPTool = mcpModule.runMCPTool;
  }
  const result = await runMCPTool(toolName, args);
  console.log("[IPC] run-mcp-tool result:", toolName, result);
  return result;
});

// ============================================================================
// CONNECTION MANAGEMENT IPC HANDLERS (persisted via ConnectionManager)
// ============================================================================

electron.ipcMain.handle("list-connections", async () => {
  return connectionManager.listConnections();
});

electron.ipcMain.handle("add-connection", async (_event: any, args: { name: string; type: string; config: Record<string, unknown> }) => {
  const connection = connectionManager.addConnection(
    args.type as any,
    args.name,
    args.config as any
  );
  console.log("[IPC] add-connection:", connection.id, connection.name);
  return connection;
});

electron.ipcMain.handle("remove-connection", async (_event: any, id: string) => {
  // Clean up any IPC client for this connection
  const conn = connectionManager.getConnection(id);
  if (conn?.type === "vscode-window") {
    const cfg = conn.config as VSCodeWindowConfig;
    if (cfg.socketPath) {
      removeIpcClient(cfg.socketPath);
    }
  }
  return connectionManager.removeConnection(id);
});

// ============================================================================
// SPAWN WINDOW IPC HANDLER
// ============================================================================

// ============================================================================
// WINDOW DETECTION IPC HANDLER
// ============================================================================

electron.ipcMain.handle("detect-windows", async () => {
  try {
    return await platform.detectWindows({ force: true });
  } catch (err) {
    console.error("[IPC] detect-windows error:", err);
    return [];
  }
});

// ============================================================================
// SEND TO DETECTED WINDOW (no persistent connection needed)
// ============================================================================

electron.ipcMain.handle("send-to-detected", async (_event: any, args: { window: any; prompt: string }) => {
  const win = args.window;
  const prompt = args.prompt;

  // Direct file logging (bypasses console wrapper which may be broken)
  const dbg = (msg: string) => {
    try { fs.appendFileSync(nodePath.join(os.homedir(), "reprompty-logs", "cdp-debug.log"), `${new Date().toISOString()} ${msg}\n`); } catch {}
  };

  dbg(
    `send-to-detected called: activeAgent=${win.activeAgent} backgroundRoute=${win.backgroundRoute} pipePath=${win.pipePath} handle=${win.handle}`
  );

  // Try background IPC pipe (Kilo Code)
  if (win.backgroundRoute === "ipc-kilo" && win.pipePath) {
    try {
      const client = getOrCreateIpcClient(win.pipePath);
      const ready = await client.waitForReady();
      if (ready) {
        client.sendTaskMessage(prompt);
        return { success: true, method: "background-ipc" };
      }
    } catch (err) {
      console.error("[send-to-detected] IPC failed:", err);
    }
  }

  // Try CDP for the currently active side-panel agent
  if (
    win.backgroundRoute === "cdp-claude" ||
    win.backgroundRoute === "cdp-codex" ||
    win.backgroundRoute === "cdp-kilo" ||
    win.backgroundRoute === "cdp-kimi" ||
    win.backgroundRoute === "cdp-antigravity"
  ) {
    try {
      dbg("Trying CDP...");
      const port = platform.getCdpPort();
      dbg(`CDP port: ${port}`);
      if (port) {
        dbg("Importing cdp-client...");
        const { sendViaAgentCdp } = await import("../core/cdp-client.js");
        dbg(`sendViaAgentCdp imported, calling for ${win.activeAgent}...`);
        const result = await sendViaAgentCdp(port, prompt, {
          agent: win.activeAgent,
          windowTitle: win.title,
        });
        dbg(`CDP result: ${JSON.stringify(result)}`);
        if (result.success) {
          return { success: true, method: win.backgroundRoute };
        }
        dbg("CDP send returned failure, falling through");
      } else {
        dbg("No CDP port available");
      }
    } catch (err) {
      dbg(`CDP error: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }

  return {
    success: false,
    error:
      win.backgroundRoute === "foreground"
        ? "No background route available for this window"
        : `Failed to send via ${win.backgroundRoute}`,
  };
});

electron.ipcMain.handle("spawn-window", async (_event: any, args: { folderPath: string; windowName?: string; desktop?: string; activateDesktop?: boolean }) => {
  try {
    const { callTool } = await import("../mcp/index.js");
    const result = await callTool("spawn_window", {
      folderPath: args.folderPath,
      windowName: args.windowName,
      desktop: args.desktop,
      activateDesktop: args.activateDesktop,
    });
    const payload = result.content[0]?.text ?? "";

    try {
      return JSON.parse(payload);
    } catch {
      return {
        success: false,
        error: payload || "Failed to spawn VS Code window",
      };
    }
  } catch (err) {
    return { success: false, error: String(err) };
  }
});

electron.ipcMain.handle("spawn-targets-list", async () => {
  return spawnTargetManager.listTargets();
});

electron.ipcMain.handle("virtual-desktops-list", async () => {
  return listVirtualDesktops();
});

electron.ipcMain.handle(
  "spawn-targets-add",
  async (
    _event: any,
    args: {
      id?: string;
      label: string;
      folderPath: string;
      windowName?: string;
      desktop?: string;
    }
  ) => {
    return spawnTargetManager.addTarget(args);
  }
);

electron.ipcMain.handle(
  "spawn-targets-update",
  async (_event: any, id: string, updates: Record<string, unknown>) => {
    return spawnTargetManager.updateTarget(id, updates as any);
  }
);

electron.ipcMain.handle("spawn-targets-remove", async (_event: any, id: string) => {
  return spawnTargetManager.removeTarget(id);
});

// ============================================================================
// DAISY CHAIN IPC HANDLER
// ============================================================================

electron.ipcMain.handle("daisy-chain", async (_event: any, args: { prompts: Array<{ connectionId: string; prompt: string }>; continueOnError?: boolean }) => {
  const results: Array<{ connectionId: string; success: boolean; error?: string }> = [];

  for (const item of args.prompts) {
    const conn = connectionManager.getConnection(item.connectionId);
    if (!conn) {
      results.push({ connectionId: item.connectionId, success: false, error: "Connection not found" });
      if (!args.continueOnError) break;
      continue;
    }

    if (conn.type === "vscode-window") {
      const cfg = conn.config as VSCodeWindowConfig;
      try {
        if (cfg.method === "background" && cfg.socketPath) {
          const client = getOrCreateIpcClient(cfg.socketPath);
          const ready = await client.waitForReady();
          if (!ready) throw new Error("IPC client not ready");
          client.sendTaskMessage(item.prompt);
        } else if (cfg.windowHandle) {
          await platform.sendMessageForeground(cfg.windowHandle, item.prompt);
        } else {
          throw new Error("No socketPath or windowHandle");
        }
        results.push({ connectionId: item.connectionId, success: true });
      } catch (err) {
        results.push({ connectionId: item.connectionId, success: false, error: String(err) });
        if (!args.continueOnError) break;
      }
    } else {
      results.push({ connectionId: item.connectionId, success: false, error: `Unsupported type: ${conn.type}` });
      if (!args.continueOnError) break;
    }
  }

  return { results };
});

// Handle external links
electron.ipcMain.on("open-external", (_event: any, url: string) => {
  if (/^https?:\/\//i.test(url)) electron.shell.openExternal(url);
});

// ============================================================================
// SCRIPT MANAGEMENT IPC HANDLERS
// ============================================================================

electron.ipcMain.handle("scripts-list", async () => {
  return scriptManager.listScripts();
});

electron.ipcMain.handle("scripts-add", async (_event: any, args: { name: string; path: string; type?: string; args?: string[] }) => {
  return scriptManager.addScript(args.name, args.path, args.type as any, args.args || []);
});

electron.ipcMain.handle("scripts-remove", async (_event: any, id: string) => {
  return scriptManager.removeScript(id);
});

electron.ipcMain.handle("scripts-run", async (_event: any, id: string) => {
  return scriptManager.runScript(id);
});

electron.ipcMain.handle("scripts-stop", async (_event: any, id: string) => {
  return scriptManager.stopScript(id);
});

electron.ipcMain.handle("scripts-update", async (_event: any, id: string, updates: Record<string, unknown>) => {
  return scriptManager.updateScript(id, updates);
});

electron.ipcMain.handle("scripts-rescan-mcp-actions", async (_event: any, id: string) => {
  return scriptManager.rescanMcpActions(id);
});

electron.ipcMain.handle("scripts-set-layout-role", async (_event: any, id: string, role: string | null) => {
  return scriptManager.setLayoutRole(id, role as any);
});

electron.ipcMain.handle("scripts-get-output", async (_event: any, id: string) => {
  return scriptManager.getOutput(id);
});

electron.ipcMain.handle("scripts-pick-file", async () => {
  const { dialog } = require("electron");
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openFile"],
    filters: [
      { name: "Scripts", extensions: process.platform === "win32" ? ["ps1", "bat", "cmd", "vbs", "exe", "sh", "py"] : ["sh", "py", "bash", "zsh", "ps1"] },
      { name: "All Files", extensions: ["*"] },
    ],
  });
  return result.canceled ? null : result.filePaths[0];
});

electron.ipcMain.handle(
  "pick-path",
  async (
    _event: any,
    opts: {
      directory?: boolean;
      filters?: Array<{ name: string; extensions: string[] }>;
      defaultPath?: string;
      title?: string;
    } = {}
  ) => {
    const options = {
      properties: [opts.directory ? "openDirectory" : "openFile"],
      filters: opts.directory ? undefined : opts.filters,
      defaultPath: opts.defaultPath || undefined,
      title: opts.title,
    };
    const result = mainWindow
      ? await electron.dialog.showOpenDialog(mainWindow, options)
      : await electron.dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  }
);

// ============================================================================
// LAYOUT SLOTS IPC HANDLERS
// ============================================================================

electron.ipcMain.handle("layouts-list", async () => {
  return layoutManager.listSlots();
});

electron.ipcMain.handle("layouts-add", async (_event: any, slot: any) => {
  return layoutManager.addSlot(slot);
});

electron.ipcMain.handle("layouts-update", async (_event: any, id: string, updates: any) => {
  return layoutManager.updateSlot(id, updates);
});

electron.ipcMain.handle("layouts-remove", async (_event: any, id: string) => {
  return layoutManager.removeSlot(id);
});

electron.ipcMain.handle("layouts-apply", async (_event: any, id: string) => {
  return layoutManager.applySlot(id);
});

electron.ipcMain.handle("layouts-get-script-path", async () => {
  return layoutManager.getScriptPath();
});

electron.ipcMain.handle("layouts-set-script-path", async (_event: any, scriptPath: string) => {
  layoutManager.setScriptPath(scriptPath);
  return true;
});

// ============================================================================
// KDE ACTIVITIES & ACTIVITIES PRESETS IPC HANDLERS
// ============================================================================

electron.ipcMain.handle("activities-list", async () => {
  return {
    supported: isActivitiesSupported(),
    activities: isActivitiesSupported() ? listActivities() : [],
  };
});

electron.ipcMain.handle("activities-ensure", async (_event: any, name: string) => {
  return ensureActivity(name, { cloneBase: true });
});

electron.ipcMain.handle("activities-switch", async (_event: any, activity: string) => {
  return setCurrentActivity(activity);
});

electron.ipcMain.handle("activity-presets-list", async () => {
  return {
    restorePresetsOnStartup: Boolean(readSettings().restorePresetsOnStartup),
    lastSession: readLastSessionSnapshot(),
    presets: listActivityPresets(),
  };
});

electron.ipcMain.handle("activity-presets-save", async (_event: any, args: {
  name: string;
  activity?: string;
  includeApps?: boolean;
  skipAutostart?: boolean;
  loadOnStartup?: boolean;
}) => {
  return saveActivityPreset(args.name, args);
});

electron.ipcMain.handle("activity-presets-load", async (_event: any, args: {
  name: string;
  targetActivity?: string;
  skipAutostart?: boolean;
}) => {
  return loadActivityPreset(args.name, args);
});

electron.ipcMain.handle("activity-presets-delete", async (_event: any, name: string) => {
  return deleteActivityPreset(name);
});

electron.ipcMain.handle("activity-presets-set-startup", async (_event: any, name: string, loadOnStartup: boolean) => {
  return setPresetLoadOnStartup(name, loadOnStartup);
});

electron.ipcMain.handle("activity-presets-set-window-enabled", async (_event: any, name: string, windowId: string, enabled: boolean) => {
  return setPresetWindowEnabled(name, windowId, enabled);
});

electron.ipcMain.handle("activity-presets-set-global-startup", async (_event: any, enabled: boolean) => {
  const saved = writeSettings({ restorePresetsOnStartup: Boolean(enabled) });
  syncAutoSnapshotTimer();
  if (saved.restorePresetsOnStartup) {
    void runAutoSnapshot();
  }
  return { restorePresetsOnStartup: Boolean(saved.restorePresetsOnStartup) };
});

electron.ipcMain.handle("activity-presets-restore-now", async () => {
  return loadStartupActivityPresets({ force: true });
});

electron.ipcMain.handle("app-set-active-tab", async (_event: any, tab: string) => {
  if (typeof tab === "string" && ALLOWED_TABS.has(tab)) {
    lastActiveTab = tab;
  }
  return lastActiveTab;
});

electron.ipcMain.handle("app-get-initial-tab", async () => {
  if (readSettings().restorePresetsOnStartup) {
    const saved = readLastSessionSnapshot()?.repromptyWindow?.activeTab;
    if (saved && ALLOWED_TABS.has(saved)) {
      lastActiveTab = saved;
      return saved;
    }
  }
  return lastActiveTab;
});

// ============================================================================
// PORTAINER OPTIONAL AUTO-LOGIN (main-process only; password never returned)
// ============================================================================

const PORTAINER_AUTH_FILE = nodePath.join(os.homedir(), ".reprompty", "portainer-auth.json");

interface StoredPortainerAuth {
  username: string;
  encrypted: boolean;
  secret: string;
  autoLogin: boolean;
}

function readPortainerAuth(): StoredPortainerAuth | null {
  try {
    if (!fs.existsSync(PORTAINER_AUTH_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(PORTAINER_AUTH_FILE, "utf-8"));
    if (!raw || typeof raw.username !== "string" || typeof raw.secret !== "string") return null;
    return {
      username: raw.username,
      encrypted: Boolean(raw.encrypted),
      secret: raw.secret,
      autoLogin: raw.autoLogin !== false,
    };
  } catch {
    return null;
  }
}

function decodePortainerPassword(entry: StoredPortainerAuth): string {
  if (!entry.encrypted) return entry.secret;
  return electron.safeStorage.decryptString(Buffer.from(entry.secret, "base64"));
}

function writePortainerAuth(username: string, password: string, autoLogin: boolean): void {
  fs.mkdirSync(nodePath.dirname(PORTAINER_AUTH_FILE), { recursive: true });
  const canEncrypt = Boolean(electron.safeStorage?.isEncryptionAvailable?.());
  const payload: StoredPortainerAuth = {
    username: username.trim(),
    encrypted: canEncrypt,
    secret: canEncrypt
      ? electron.safeStorage.encryptString(password).toString("base64")
      : password,
    autoLogin,
  };
  fs.writeFileSync(PORTAINER_AUTH_FILE, JSON.stringify(payload, null, 2) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
}

electron.ipcMain.handle("portainer-get-auth-status", async () => {
  const entry = readPortainerAuth();
  return {
    hasCredentials: Boolean(entry && entry.username && entry.secret),
    username: entry?.username ?? "",
    autoLogin: Boolean(entry?.autoLogin),
    encrypted: Boolean(entry?.encrypted),
  };
});

electron.ipcMain.handle("portainer-save-auth", async (_event: any, args: {
  username: string;
  password?: string;
  autoLogin: boolean;
}) => {
  const username = (args.username || "").trim();
  if (!username) return { success: false, error: "Username is required" };
  const existing = readPortainerAuth();
  let password = typeof args.password === "string" && args.password.length > 0 ? args.password : "";
  if (!password && existing) {
    try {
      password = decodePortainerPassword(existing);
    } catch {
      return { success: false, error: "Could not read saved password; enter it again" };
    }
  }
  if (!password) return { success: false, error: "Password is required" };
  try {
    writePortainerAuth(username, password, Boolean(args.autoLogin));
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
});

electron.ipcMain.handle("portainer-clear-auth", async () => {
  try {
    if (fs.existsSync(PORTAINER_AUTH_FILE)) fs.unlinkSync(PORTAINER_AUTH_FILE);
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
});

electron.ipcMain.handle("portainer-auto-login-webview", async (_event: any, webContentsId: number) => {
  const entry = readPortainerAuth();
  if (!entry || !entry.autoLogin) {
    return { success: false, skipped: true };
  }
  const wc = electron.webContents?.fromId(webContentsId);
  if (!wc || wc.isDestroyed()) {
    return { success: false, error: "Portainer webview not ready" };
  }
  let password: string;
  try {
    password = decodePortainerPassword(entry);
  } catch {
    return { success: false, error: "Could not decrypt saved Portainer password" };
  }
  const script = `
    (() => {
      const userInput =
        document.querySelector('input[name="username"]') ||
        document.querySelector('#username') ||
        document.querySelector('input[type="text"][autocomplete="username"]');
      const passInput =
        document.querySelector('input[name="password"]') ||
        document.querySelector('#password') ||
        document.querySelector('input[type="password"]');
      if (!userInput || !passInput) return { state: "not_login_page" };
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      setVal(userInput, ${JSON.stringify(entry.username)});
      setVal(passInput, ${JSON.stringify(password)});
      const submitBtn =
        document.querySelector('button[type="submit"]') ||
        Array.from(document.querySelectorAll("button")).find((b) => /^\\s*log\\s*in\\s*$/i.test(b.textContent || ""));
      if (!submitBtn) return { state: "no_submit_button" };
      submitBtn.click();
      return { state: "submitted" };
    })()
  `;
  try {
    const res = await wc.executeJavaScript(script, true);
    return { success: res?.state === "submitted", state: res?.state ?? "unknown" };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
});

// ============================================================================
// PORTAINER PROXY (bypasses renderer self-signed cert restrictions)
// ============================================================================

import https from "node:https";

electron.ipcMain.handle("portainer-fetch", async (_event: any, method: string, url: string, body?: string) => {
  return new Promise<{ ok: boolean; status: number; data: string }>((resolve) => {
    const options = new URL(url);
    const reqOptions: https.RequestOptions = {
      hostname: options.hostname,
      port: options.port,
      path: options.pathname + options.search,
      method: method.toUpperCase(),
      rejectUnauthorized: false,
      headers: {
        "Content-Type": "application/json",
      },
    };

    const req = https.request(reqOptions, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        resolve({ ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, data });
      });
    });

    req.on("error", (err) => {
      resolve({ ok: false, status: 0, data: String(err) });
    });

    if (body) {
      req.write(body);
    }
    req.end();
  });
});

// ============================================================================
// LLAMA.CPP PRESET MANAGEMENT + SERVER CONTROL
// ============================================================================

import os from "node:os";
import { spawn, exec } from "node:child_process";
import net from "node:net";

const REPROMPTY_CONFIG_DIR = nodePath.join(os.homedir(), ".config", "reprompty");
const LLAMA_PRESETS_DIR = nodePath.join(REPROMPTY_CONFIG_DIR, "llama-cpp-presets");
const LLAMA_SERVERS_FILE = nodePath.join(REPROMPTY_CONFIG_DIR, "llama-servers.json");
const LLAMA_CONFIG_FILE = nodePath.join(REPROMPTY_CONFIG_DIR, "llama-config.json");
const LLAMA_LOGS_DIR = nodePath.join(REPROMPTY_CONFIG_DIR, "llama-logs");

function ensureConfigDir() {
  if (!fs.existsSync(REPROMPTY_CONFIG_DIR)) {
    fs.mkdirSync(REPROMPTY_CONFIG_DIR, { recursive: true });
  }
  if (!fs.existsSync(LLAMA_PRESETS_DIR)) {
    fs.mkdirSync(LLAMA_PRESETS_DIR, { recursive: true });
  }
  if (!fs.existsSync(LLAMA_LOGS_DIR)) {
    fs.mkdirSync(LLAMA_LOGS_DIR, { recursive: true });
  }
}

// ============================================================================
// Multi-server registry helpers
// ============================================================================

interface ServerEntry {
  pid: number;
  port: number;
  preset: string;
  startedAt: string;
  logPath?: string;
}

function readServersRegistry(): ServerEntry[] {
  if (!fs.existsSync(LLAMA_SERVERS_FILE)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(LLAMA_SERVERS_FILE, "utf-8"));
    if (Array.isArray(data)) return data;
    // Legacy single-object format migration
    if (data && typeof data.pid === "number") return [data as ServerEntry];
  } catch {
    // ignore parse errors
  }
  return [];
}

function writeServersRegistry(servers: ServerEntry[]) {
  fs.writeFileSync(LLAMA_SERVERS_FILE, JSON.stringify(servers, null, 2));
}

function isPortListening(port: number): boolean {
  try {
    const conn = net.createConnection({ port, host: "127.0.0.1" });
    conn.destroy();
    return true;
  } catch {
    return false;
  }
}

function isProcessAlive(entry: ServerEntry): boolean {
  if (!entry.pid || entry.pid <= 0) {
    // Fallback: check port if PID is invalid
    return isPortListening(entry.port);
  }
  try {
    process.kill(entry.pid, 0);
    return true;
  } catch (err: any) {
    if (err.code === 'EPERM') {
      // Process exists but no signal permission → alive
      return true;
    }
    // ESRCH or other error → process is dead, but verify via port just in case
    return isPortListening(entry.port);
  }
}

function pruneDeadServers(): ServerEntry[] {
  const servers = readServersRegistry();
  const alive: ServerEntry[] = [];
  const dead: ServerEntry[] = [];
  for (const s of servers) {
    if (isProcessAlive(s)) {
      alive.push(s);
    } else {
      dead.push(s);
      console.log(`[Llama] Pruned dead server: ${s.preset} (PID ${s.pid}, port ${s.port})`);
    }
  }
  if (dead.length > 0) {
    console.log(`[Llama] Pruned ${dead.length} dead server(s), ${alive.length} remaining`);
    writeServersRegistry(alive);
  }
  return alive;
}

function getRunningServerForPreset(presetName: string): ServerEntry | undefined {
  return pruneDeadServers().find((s) => s.preset === presetName);
}

async function stopServerByPreset(presetName: string): Promise<boolean> {
  const servers = readServersRegistry();
  const entry = servers.find((s) => s.preset === presetName);
  if (!entry) return false;

  try {
    process.kill(entry.pid, "SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      process.kill(entry.pid, 0);
      process.kill(entry.pid, "SIGKILL");
    } catch {}
  } catch {}

  writeServersRegistry(servers.filter((s) => s.preset !== presetName));
  return true;
}

function readLlamaConfig(): Record<string, unknown> {
  if (!fs.existsSync(LLAMA_CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(LLAMA_CONFIG_FILE, "utf-8"));
  } catch {
    return {};
  }
}

function writeLlamaConfig(config: Record<string, unknown>) {
  fs.writeFileSync(LLAMA_CONFIG_FILE, JSON.stringify(config, null, 2));
}

function getLlamaServerPath(): string | null {
  const configured = readLlamaConfig().binaryPath;
  if (typeof configured === "string" && configured && fs.existsSync(configured)) {
    return configured;
  }
  const onPath = findExecutable("llama-server");
  if (onPath) return onPath;
  const candidates = [
    nodePath.join(os.homedir(), ".local", "bin", "llama-server"),
    "/usr/local/bin/llama-server",
    "/usr/bin/llama-server",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function getHardwareDefaults() {
  const cpus = os.cpus().length;
  const ramBytes = os.totalmem();
  const ramGiB = Math.round(ramBytes / (1024 ** 3));
  return {
    threads: Math.min(cpus, 32),
    contextSize: ramGiB > 100 ? 65536 : 32768,
    batchSize: ramGiB > 50 ? 1024 : 512,
    ubatchSize: 512,
    ramGiB,
    cpus,
  };
}

// Only when there are no presets yet; the model file is chosen in the editor.
function createExamplePreset() {
  ensureConfigDir();
  if (fs.readdirSync(LLAMA_PRESETS_DIR).some((f) => f.endsWith(".json"))) return;
  const hw = getHardwareDefaults();
  const example = {
    name: "example",
    modelPath: "",
    modelType: "chat",
    quantization: "Q8_0",
    port: 8080,
    contextSize: hw.contextSize,
    gpuLayers: 0,
    threads: hw.threads,
    batchSize: hw.batchSize,
    ubatchSize: hw.ubatchSize,
    temperature: 0.8,
    topP: 0.9,
    topK: 40,
    repeatPenalty: 1.1,
    maxTokens: -1,
    chatTemplate: "",
    extraArgs: "",
  };
  fs.writeFileSync(nodePath.join(LLAMA_PRESETS_DIR, "example.json"), JSON.stringify(example, null, 2));
}

// Llama.cpp IPC handlers
electron.ipcMain.handle("llama-list-presets", async () => {
  createExamplePreset();
  const files = fs.readdirSync(LLAMA_PRESETS_DIR).filter((f) => f.endsWith(".json"));
  return files.map((f) => f.replace(".json", ""));
});

electron.ipcMain.handle("llama-load-preset", async (_event: any, name: string) => {
  ensureConfigDir();
  const path = nodePath.join(LLAMA_PRESETS_DIR, `${name}.json`);
  if (!fs.existsSync(path)) return null;
  return JSON.parse(fs.readFileSync(path, "utf-8"));
});

electron.ipcMain.handle("llama-save-preset", async (_event: any, name: string, data: unknown) => {
  ensureConfigDir();
  const path = nodePath.join(LLAMA_PRESETS_DIR, `${name}.json`);
  fs.writeFileSync(path, JSON.stringify(data, null, 2));
  return true;
});

electron.ipcMain.handle("llama-delete-preset", async (_event: any, name: string) => {
  const path = nodePath.join(LLAMA_PRESETS_DIR, `${name}.json`);
  if (fs.existsSync(path)) fs.unlinkSync(path);
  return true;
});

electron.ipcMain.handle("llama-start", async (_event: any, presetName: string) => {
  const binary = getLlamaServerPath();
  if (!binary) return { success: false, error: "llama-server not found. Install llama.cpp or set binary path in config." };

  ensureConfigDir();
  const presetPath = nodePath.join(LLAMA_PRESETS_DIR, `${presetName}.json`);
  if (!fs.existsSync(presetPath)) return { success: false, error: `Preset '${presetName}' not found` };
  const preset = JSON.parse(fs.readFileSync(presetPath, "utf-8"));
  if (!preset.modelPath) {
    return { success: false, error: `Preset '${presetName}' has no model file. Edit it and choose a .gguf model.` };
  }

  // Check if this preset is already running
  const existing = getRunningServerForPreset(presetName);
  if (existing) {
    return { success: false, error: `Preset '${presetName}' is already running on port ${existing.port}. Stop it first.` };
  }

  const args = [
    "-m", preset.modelPath,
    "--port", String(preset.port || 8080),
    "-c", String(preset.contextSize || 4096),
    "-t", String(preset.threads || 4),
    "-b", String(preset.batchSize || 512),
    "-ub", String(preset.ubatchSize || 512),
    "--temp", String(preset.temperature ?? 0.8),
    "--top-p", String(preset.topP ?? 0.9),
    "--top-k", String(preset.topK ?? 40),
    "--repeat-penalty", String(preset.repeatPenalty ?? 1.1),
    "-n", String(preset.maxTokens ?? -1),
  ];
  if (preset.gpuLayers) args.push("-ngl", String(preset.gpuLayers));
  if (preset.chatTemplate) args.push("--chat-template", preset.chatTemplate);
  if (preset.extraArgs) args.push(...preset.extraArgs.split(/\s+/).filter(Boolean));

  const logPath = nodePath.join(LLAMA_LOGS_DIR, `${presetName}-${Date.now()}.log`);
  const logFd = fs.openSync(logPath, "a");
  const proc = spawn(binary, args, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
  });
  proc.unref();
  fs.closeSync(logFd);

  const servers = readServersRegistry();
  servers.push({
    pid: proc.pid!,
    port: preset.port || 8080,
    preset: presetName,
    startedAt: new Date().toISOString(),
    logPath,
  });
  writeServersRegistry(servers);

  return { success: true, pid: proc.pid, port: preset.port || 8080 };
});

electron.ipcMain.handle("llama-stop", async () => {
  const servers = pruneDeadServers();
  for (const entry of servers) {
    try {
      process.kill(entry.pid, "SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 500));
      try { process.kill(entry.pid, 0); process.kill(entry.pid, "SIGKILL"); } catch {}
    } catch {}
  }
  writeServersRegistry([]);
  return { success: true };
});

electron.ipcMain.handle("llama-stop-preset", async (_event: any, presetName: string) => {
  const stopped = await stopServerByPreset(presetName);
  return { success: stopped };
});

electron.ipcMain.handle("llama-status", async () => {
  // Return raw registry without pruning — pruning happens on start/stop actions
  const servers = readServersRegistry();
  const result: Array<{ running: boolean; pid: number; port: number; preset: string; logPath?: string }> = [];
  for (const s of servers) {
    const alive = isProcessAlive(s);
    result.push({ running: alive, pid: s.pid, port: s.port, preset: s.preset, logPath: s.logPath });
    if (!alive) {
      console.log(`[Llama] Status check found dead server: ${s.preset} (PID ${s.pid}, port ${s.port})`);
    }
  }
  return result;
});

electron.ipcMain.handle("llama-get-autostart", async () => {
  const config = readLlamaConfig();
  return Array.isArray(config.autostart) ? config.autostart : [];
});

electron.ipcMain.handle("llama-set-autostart", async (_event: any, presetName: string, enabled: boolean) => {
  const config = readLlamaConfig();
  const list = Array.isArray(config.autostart) ? [...(config.autostart as string[])] : [];
  const idx = list.indexOf(presetName);
  if (enabled && idx === -1) {
    list.push(presetName);
  } else if (!enabled && idx !== -1) {
    list.splice(idx, 1);
  }
  config.autostart = list;
  writeLlamaConfig(config);
  return list;
});

electron.ipcMain.handle("llama-get-binary-path", async () => {
  return getLlamaServerPath();
});

electron.ipcMain.handle("llama-set-binary-path", async (_event: any, binaryPath: string) => {
  ensureConfigDir();
  const config = fs.existsSync(LLAMA_CONFIG_FILE) ? JSON.parse(fs.readFileSync(LLAMA_CONFIG_FILE, "utf-8")) : {};
  config.binaryPath = binaryPath;
  fs.writeFileSync(LLAMA_CONFIG_FILE, JSON.stringify(config, null, 2));
  return true;
});

// Graphiti MCP IPC handlers
const GRAPHITI_FOLDER_MISSING = "Choose your Graphiti docker compose folder first";
const COMPOSE_FILE_NAMES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

function graphitiComposeDir(): string | null {
  const dir = readSettings().graphitiComposeDir;
  return dir && fs.existsSync(dir) ? dir : null;
}

electron.ipcMain.handle("graphiti-set-compose-dir", async (_event: any, dir: string) => {
  if (!dir || !COMPOSE_FILE_NAMES.some((name) => fs.existsSync(nodePath.join(dir, name)))) {
    return { success: false, error: `No docker compose file (compose.yaml or docker-compose.yml) in ${dir}` };
  }
  writeSettings({ graphitiComposeDir: dir });
  return { success: true, composeDir: dir };
});

electron.ipcMain.handle("graphiti-start", async () => {
  const cwd = graphitiComposeDir();
  if (!cwd) return { success: false, error: GRAPHITI_FOLDER_MISSING };
  return new Promise((resolve) => {
    exec("docker compose up -d", { cwd, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        resolve({ success: false, error: stderr || String(error) });
      } else {
        resolve({ success: true, output: stdout });
      }
    });
  });
});

electron.ipcMain.handle("graphiti-stop", async () => {
  const cwd = graphitiComposeDir();
  if (!cwd) return { success: false, error: GRAPHITI_FOLDER_MISSING };
  return new Promise((resolve) => {
    exec("docker compose down", { cwd, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        resolve({ success: false, error: stderr || String(error) });
      } else {
        resolve({ success: true, output: stdout });
      }
    });
  });
});

electron.ipcMain.handle("graphiti-status", async () => {
  const cwd = graphitiComposeDir();
  if (!cwd) return { running: false, composeDir: null, error: GRAPHITI_FOLDER_MISSING };
  return new Promise((resolve) => {
    exec("docker compose ps --format json", { cwd, windowsHide: true }, (error, stdout) => {
      if (error) {
        resolve({ running: false, composeDir: cwd });
        return;
      }
      const lines = stdout.trim().split("\n").filter(Boolean);
      const running = lines.some((line) => {
        try {
          const obj = JSON.parse(line);
          return obj.State === "running";
        } catch { return false; }
      });
      resolve({ running, composeDir: cwd });
    });
  });
});

electron.ipcMain.handle("open-path", async (_event: any, filePath: string) => {
  const result = await electron.shell.openPath(filePath);
  return result;
});

// Allow self-signed certificates for local Portainer
electron.app.on("certificate-error", (event: any, _webContents: any, url: string, _error: any, _certificate: any, callback: (trusted: boolean) => void) => {
  if (url.includes("localhost:9443") || url.includes("127.0.0.1:9443")) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

// Clean shutdown - release tray so window close isn't vetoed, stop timers and scripts
electron.app.on("before-quit", () => {
  beginCleanShutdown("before-quit");
});
