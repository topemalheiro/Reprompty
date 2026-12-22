import { execSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import nodePath from "node:path";
import {
  findWindowAgentState,
  getWindowAgentStates,
  type AgentKind,
} from "../core/cdp-client.js";
import {
  getKwinSnapshot,
  type KwinWindowGeometry,
} from "../core/activity-manager.js";
import {
  getWindowDesktopAssignments,
} from "../core/virtual-desktop-manager.js";
import {
  EDITOR_TITLE_SUFFIXES,
  isEditorWindowTitle,
  workspaceNameFromTitle,
} from "../core/editor-titles.js";
import { findFolderByName } from "../core/folder-lookup.js";
import { readSettings } from "../core/settings.js";
import { getCdpPort } from "../core/vscode-paths.js";
import { findExecutable, findKdotool } from "../core/which.js";

export { getCdpPort };

export interface WindowInfo {
  pid: number;
  title: string;
  socketPath: string;
  processName?: string;
  /** KDE Wayland kdotool UUID handle (if available) */
  kdotoolHandle?: string;
}

const VS_CODE_PROCESS_NAMES = new Set(["code", "code-oss", "code-insiders", "vscodium", "codium"]);
const KILO_CODE_PROCESS_NAMES = new Set(["kilocode"]);
const KIMI_CODE_PROCESS_NAMES = new Set(["kimi-code"]);
const ANTIGRAVITY_PROCESS_NAMES = new Set(["antigravity"]);
const SUPPORTED_EDITOR_PROCESS_NAMES = new Set([
  ...VS_CODE_PROCESS_NAMES,
  ...KILO_CODE_PROCESS_NAMES,
  ...KIMI_CODE_PROCESS_NAMES,
  ...ANTIGRAVITY_PROCESS_NAMES,
]);

// kdotool matches titles as a regex, so "Visual Studio Code" also finds Insiders.
const KDOTOOL_TITLE_SEARCH_TERMS = EDITOR_TITLE_SUFFIXES.filter(
  (suffix) => !EDITOR_TITLE_SUFFIXES.some((other) => other !== suffix && suffix.includes(other))
);
const KILO_PIPE_PREFIXES = ["kilo-ipc-", "kilo-code-", "roo-code-"];

/**
 * Restore session env vars that may have been stripped by .desktop autostart
 * or MCP client spawns. Critical for kdotool / KWin / D-Bus to work.
 */
export function ensureLinuxSessionEnv(): void {
  if (process.platform !== "linux") return;
  const uid = process.getuid?.() ?? 0;

  if (!process.env.XDG_RUNTIME_DIR) {
    const runtimeDir = `/run/user/${uid}`;
    if (fs.existsSync(runtimeDir)) {
      process.env.XDG_RUNTIME_DIR = runtimeDir;
    }
  }

  if (!process.env.DBUS_SESSION_BUS_ADDRESS && process.env.XDG_RUNTIME_DIR) {
    const busPath = nodePath.join(process.env.XDG_RUNTIME_DIR, "bus");
    if (fs.existsSync(busPath)) {
      process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${busPath}`;
    }
  }

  if (!process.env.XDG_SESSION_TYPE) {
    const waylandSocket = process.env.XDG_RUNTIME_DIR
      ? nodePath.join(process.env.XDG_RUNTIME_DIR, "wayland-0")
      : `/run/user/${uid}/wayland-0`;
    if (fs.existsSync(waylandSocket)) {
      process.env.XDG_SESSION_TYPE = "wayland";
      if (!process.env.WAYLAND_DISPLAY) {
        process.env.WAYLAND_DISPLAY = "wayland-0";
      }
    } else {
      process.env.XDG_SESSION_TYPE = "x11";
      if (!process.env.DISPLAY) {
        process.env.DISPLAY = ":0";
      }
    }
  }
}

function isWaylandSession(): boolean {
  // If the env vars are present, trust them.
  if (process.env.XDG_SESSION_TYPE === "wayland" || !!process.env.WAYLAND_DISPLAY) {
    return true;
  }
  // If env vars are stripped, infer from the Wayland socket so we never
  // accidentally run X11-only code (globalShortcut) on a Wayland session.
  const runtimeDir =
    process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`;
  if (fs.existsSync(nodePath.join(runtimeDir, "wayland-0"))) {
    return true;
  }
  return false;
}

function getKdotoolPath(): string {
  return findKdotool() ?? "kdotool";
}

// Apply immediately so the rest of the module (and importers) get a working env.
ensureLinuxSessionEnv();

function hasKdotool(): boolean {
  return findKdotool() !== null;
}

// Per-PID kdotool handle cache to avoid repeatedly querying KWin for the
// same windows during detection loops.
const kdotoolHandleCache = new Map<number, { handle: string | null; at: number }>();
const KDOTOOL_HANDLE_CACHE_TTL_MS = 5000;

function getCachedKdotoolHandleByPid(pid: number): string | null | undefined {
  const entry = kdotoolHandleCache.get(pid);
  if (entry && Date.now() - entry.at < KDOTOOL_HANDLE_CACHE_TTL_MS) {
    return entry.handle;
  }
  return undefined;
}

function setCachedKdotoolHandleByPid(pid: number, handle: string | null): void {
  kdotoolHandleCache.set(pid, { handle, at: Date.now() });
}

// Global throttle for detectWindows() so the renderer, polling, and MCP calls
// cannot stack overlapping KWin queries.
let lastDetectWindowsResult: DetectedWindow[] | null = null;
let lastDetectWindowsAt = 0;
const DETECT_WINDOWS_THROTTLE_MS = 5000;

function listWindowsKdotool(): Array<{ pid: number; title: string; processName: string; handle: string }> {
  const kdotoolPath = getKdotoolPath();
  const results: Array<{ pid: number; title: string; processName: string; handle: string }> = [];
  const seenHandles = new Set<string>();

  for (const term of KDOTOOL_TITLE_SEARCH_TERMS) {
    try {
      const output = execSync(
        `"${kdotoolPath}" search --title ${JSON.stringify(term)} --limit 0`,
        { encoding: "utf-8", timeout: 5000 }
      ).trim();

      const lines = output.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
      for (const handleStr of lines) {
        try {
          if (seenHandles.has(handleStr)) {
            continue;
          }
          seenHandles.add(handleStr);

          const title = execSync(
            `"${kdotoolPath}" getwindowname ${handleStr}`,
            { encoding: "utf-8", timeout: 2000 }
          ).trim();

          if (!title || !isEditorWindowTitle(title)) {
            continue;
          }

          let pid = 0;
          try {
            const pidStr = execSync(
              `"${kdotoolPath}" getwindowpid ${handleStr}`,
              { encoding: "utf-8", timeout: 2000 }
            ).trim();
            pid = parseInt(pidStr, 10);
          } catch {
            pid = 0;
          }

          // Intentionally not deduping by PID here: a single process may own
          // multiple editor windows (e.g. VS Code with multiple folders open).

          let processName = "";
          if (pid) {
            try {
              processName = execSync(`ps -p ${pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
            } catch {
              processName = "";
            }
          }

          if (!processName) {
            processName = fallbackProcessNameFromTitle(title);
          }

          if (!isSupportedEditorProcessName(processName)) {
            continue;
          }

          results.push({ pid, title, processName, handle: handleStr });
        } catch {
          // skip individual window errors
        }
      }
    } catch {
      // search term failed
    }
  }

  return results;
}

function findKdotoolHandleByPid(pid: number): string | null {
  if (!hasKdotool() || !Number.isFinite(pid) || pid <= 0) return null;

  const cached = getCachedKdotoolHandleByPid(pid);
  if (cached !== undefined) {
    return cached;
  }

  const kdotoolPath = getKdotoolPath();
  try {
    const output = execSync(
      `"${kdotoolPath}" search --pid ${pid}`,
      { encoding: "utf-8", timeout: 5000 }
    ).trim();
    const handles = output
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{"));

    // Prefer a handle whose title looks like an editor window.
    for (const handle of handles) {
      try {
        const title = execSync(
          `"${kdotoolPath}" getwindowname ${handle}`,
          { encoding: "utf-8", timeout: 2000 }
        ).trim();
        if (isEditorWindowTitle(title)) {
          setCachedKdotoolHandleByPid(pid, handle);
          return handle;
        }
      } catch {
        // continue
      }
    }

    const result = handles[0] ?? null;
    setCachedKdotoolHandleByPid(pid, result);
    return result;
  } catch {
    setCachedKdotoolHandleByPid(pid, null);
    return null;
  }
}

function getWritableTempDir(): string {
  const candidates = [
    process.env.XDG_RUNTIME_DIR,
    process.env.TMPDIR,
    process.env.TEMP,
    process.env.TMP,
    "/tmp",
    ".",
  ].filter((value): value is string => Boolean(value));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Try next candidate
    }
  }

  return ".";
}

export function normalizeEditorProcessName(name?: string | null): string {
  return (name ?? "").trim().replace(/\.exe$/i, "").toLowerCase();
}

export function isSupportedEditorProcessName(name?: string | null): boolean {
  const normalizedName = normalizeEditorProcessName(name);
  return SUPPORTED_EDITOR_PROCESS_NAMES.has(normalizedName);
}

export function fallbackProcessNameFromTitle(title: string): string {
  if (title.includes("Kimi Code")) return "kimi-code";
  if (title.includes("Kilo Code")) return "kilocode";
  if (title.includes("Antigravity")) return "antigravity";
  return "code";
}

export function buildKiloPipeCandidates(pid: number): string[] {
  const tmpDir = getWritableTempDir();
  return KILO_PIPE_PREFIXES.map((prefix) =>
    nodePath.join(tmpDir, `${prefix}${pid}.sock`)
  );
}

function findLegacyKiloPipeFallback(): string | null {
  try {
    const tmpDir = getWritableTempDir();
    const names = fs
      .readdirSync(tmpDir)
      .filter((name) =>
        KILO_PIPE_PREFIXES.some((prefix) => name.toLowerCase().startsWith(prefix))
      );
    if (names.length === 1) {
      return nodePath.join(tmpDir, names[0]);
    }
  } catch {
    // Ignore pipe enumeration failures
  }
  return null;
}

export function resolveKiloPipePath(pid: number): string | null {
  const candidates = buildKiloPipeCandidates(pid);
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }

  return findLegacyKiloPipeFallback();
}

export function resolveDetectedWindowProcessName(
  processName: string | null | undefined,
  title: string
): string {
  const trimmedProcessName = (processName ?? "").trim();
  return trimmedProcessName || fallbackProcessNameFromTitle(title);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Spawn a new VS Code window using the CLI
 */
export function spawnWindow(
  folderPath: string,
  _windowName?: string,
  _desktop?: string
): Promise<{ success: boolean; pid?: number; message: string; desktop?: string }> {
  return (async () => {
    try {
      let codePath = findExecutable(["code", "code-oss", "codium", "code-insiders"]);

      if (!codePath) {
        // Try common locations
        const commonPaths = [
          "/usr/bin/code",
          "/usr/local/bin/code",
          "/opt/visual-studio-code/bin/code",
          "/usr/share/code/bin/code",
          "/snap/bin/code",
          "/usr/bin/codium",
          "/usr/local/bin/codium",
          "/snap/bin/codium",
        ];
        for (const p of commonPaths) {
          if (fs.existsSync(p)) {
            codePath = p;
            break;
          }
        }
      }

      if (!codePath || !fs.existsSync(codePath)) {
        return { success: false, message: "code executable not found in PATH" };
      }

      const port = readSettings().cdpPort ?? 9222;
      const result = execSync(
        `${shellQuote(codePath)} --remote-debugging-port=${port} -n ${shellQuote(folderPath)} &`,
        { encoding: "utf-8", timeout: 15000, stdio: ["pipe", "pipe", "pipe"] }
      ).trim();

      return {
        success: true,
        message: `Spawned VS Code window for ${folderPath}${result ? ` (${result})` : ""}`,
      };
    } catch (error: any) {
      const stderr = error.stderr ? String(error.stderr).trim() : "";
      const msg = stderr || error.message || String(error);
      return {
        success: false,
        message: `Failed to spawn window: ${msg}`,
      };
    }
  })();
}

/**
 * Find a VS Code window by title.
 * On Wayland falls back to process-based matching since xdotool does not work
 * for native Wayland windows.
 */
export function findWindowByTitle(windowTitle: string): WindowInfo | null {
  // Try X11/xdotool first
  try {
    const output = execSync(
      `xdotool search --name "${windowTitle}"`,
      { encoding: "utf-8", timeout: 5000 }
    ).trim();

    if (!output) throw new Error("xdotool empty output");

    const handles = output.split("\n").map((l) => l.trim()).filter(Boolean);
    if (handles.length === 0) throw new Error("xdotool no handles");

    const handle = parseInt(handles[0], 10);
    const title = execSync(`xdotool getwindowname ${handle}`, { encoding: "utf-8" }).trim();

    if (!isEditorWindowTitle(title)) {
      return null;
    }

    let pid = 0;
    try {
      pid = parseInt(
        execSync(`xdotool getwindowpid ${handle}`, { encoding: "utf-8" }).trim(),
        10
      );
    } catch {
      pid = 0;
    }

    const socketPath = resolveKiloPipePath(pid) ?? `/tmp/kilo-ipc-${pid}.sock`;

    return {
      pid,
      title,
      socketPath,
    };
  } catch {
    // xdotool failed — fall through to Wayland/process fallback
  }

  // Wayland fallback: match by process title
  if (isWaylandSession()) {
    for (const proc of listEditorProcesses()) {
      if (proc.title.toLowerCase().includes(windowTitle.toLowerCase())) {
        return {
          pid: proc.pid,
          title: proc.title,
          socketPath: resolveKiloPipePath(proc.pid) ?? `/tmp/kilo-ipc-${proc.pid}.sock`,
        };
      }
    }
  }

  return null;
}

/**
 * Get the default IPC socket path for Kilo Code
 */
export function getDefaultSocketPath(): string {
  return resolveKiloPipePath(process.pid) ?? `/tmp/kilo-ipc-${process.pid}.sock`;
}

/**
 * Fallback window detection for Wayland using process listing.
 * wmctrl/xdotool do not work for native Wayland windows.
 */
function listEditorProcesses(): Array<{ pid: number; processName: string; title: string }> {
  const results: Array<{ pid: number; processName: string; title: string }> = [];
  try {
    // Find all candidate editor processes
    const psOutput = execSync(
      "ps -eo pid,comm,args",
      { encoding: "utf-8", timeout: 5000 }
    );

    const lines = psOutput.split("\n").map((l) => l.trim()).filter(Boolean);
    const seenPids = new Set<number>();

    for (const line of lines) {
      // Parse: PID COMMAND ARGS...
      const match = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) continue;

      const pid = parseInt(match[1], 10);
      const comm = match[2];
      const args = match[3];

      if (seenPids.has(pid)) continue;

      const normalizedComm = normalizeEditorProcessName(comm);
      if (!SUPPORTED_EDITOR_PROCESS_NAMES.has(normalizedComm)) {
        continue;
      }

      // Skip helper processes (zygote, gpu, renderer, crashpad, utility, broker, etc.)
      if (args.includes("--type=")) {
        continue;
      }

      // Extract folder path from args if available
      let title = "";
      const folderMatch = args.match(/\s+(-n|--new-window)\s+"?([^"]+)"?/);
      if (folderMatch) {
        title = folderMatch[2];
      } else {
        // Try to find a folder path in the args
        const pathMatch = args.match(/\s+([^\s-][^\s]*)\s*$/);
        if (pathMatch && !pathMatch[1].startsWith("-")) {
          title = pathMatch[1];
        }
      }

      // Build a synthetic title similar to X11 window titles
      const displayTitle = title ? `${nodePath.basename(title)} - Visual Studio Code` : "Visual Studio Code";

      seenPids.add(pid);
      results.push({
        pid,
        processName: normalizedComm,
        title: displayTitle,
      });
    }
  } catch (err) {
    console.error("[listEditorProcesses] Error:", err);
  }

  return results;
}

/**
 * List all VS Code / Kilo Code windows
 */
export function listWindows(): WindowInfo[] {
  const windows: WindowInfo[] = [];

  try {
    const output = execSync(
      "wmctrl -l -p",
      { encoding: "utf-8", timeout: 5000 }
    );

    const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) continue;

      const handle = parseInt(parts[0], 16);
      const pid = parseInt(parts[2], 10);
      const title = parts.slice(3).join(" ");

      if (!isEditorWindowTitle(title)) {
        continue;
      }

      let processName = "";
      try {
        processName = execSync(`ps -p ${pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
      } catch {
        processName = "";
      }

      if (!isSupportedEditorProcessName(processName)) {
        continue;
      }

      windows.push({
        pid,
        title,
        socketPath: resolveKiloPipePath(pid) ?? `/tmp/kilo-ipc-${pid}.sock`,
        processName,
      });
    }
  } catch {
    // wmctrl failed — likely on Wayland or not installed
  }

  // KDE Wayland: use kdotool for real window titles before falling back to ps
  if (windows.length === 0 && hasKdotool()) {
    for (const win of listWindowsKdotool()) {
      windows.push({
        pid: win.pid,
        title: win.title,
        socketPath: resolveKiloPipePath(win.pid) ?? `/tmp/kilo-ipc-${win.pid}.sock`,
        processName: win.processName,
        kdotoolHandle: win.handle,
      });
    }
  }

  // Wayland fallback: if no editor windows found via wmctrl or kdotool, use process listing
  if (windows.length === 0 && isWaylandSession()) {
    for (const proc of listEditorProcesses()) {
      windows.push({
        pid: proc.pid,
        title: proc.title,
        socketPath: resolveKiloPipePath(proc.pid) ?? `/tmp/kilo-ipc-${proc.pid}.sock`,
        processName: proc.processName,
      });
    }
  }

  return windows;
}

/**
 * Resolve the workspace/folder path for a VS Code window.
 * First looks up the folder named in the window title, then falls back to
 * /proc/<pid>/cmdline.
 */
export function getWorkspacePathFromPid(pid: number, windowTitle?: string): string | null {
  // Try title-based resolution first (needed because all VS Code windows
  // on Linux share the same PID, so /proc/<pid>/cmdline is unreliable)
  if (windowTitle) {
    if (/\buntitled\s*\(workspace\)/i.test(windowTitle)) {
      return null;
    }
    const name = workspaceNameFromTitle(windowTitle);
    if (name) {
      const path = findFolderByName(name);
      if (path) return path;
    }
  }

  // Fallback: read /proc/<pid>/cmdline
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    const args = cmdline.split("\0").filter((a) => a.trim());
    for (let i = 1; i < args.length; i++) {
      const arg = args[i].trim();
      if (!arg) continue;
      if (arg.startsWith("--") || arg.startsWith("-")) continue;
      if (arg.includes(".vscode/extensions/") && arg.endsWith(".js")) continue;
      if (fs.existsSync(arg) && (fs.statSync(arg).isDirectory() || arg.endsWith(".code-workspace"))) {
        return arg;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Execute a VS Code command via the Command Palette using foreground key simulation.
 * On Wayland uses kdotool windowactivate + wtype/ydotool.
 * On X11 uses xdotool.
 * @deprecated Use background methods (CLI spawn or CDP) instead.
 */
export async function executeCommandForeground(
  windowHandle: number,
  command: string
): Promise<boolean> {
  try {
    if (isWaylandSession()) {
      const kdotoolPath = getKdotoolPath();
      const kdotoolHandle = hasKdotool() ? findKdotoolHandleByPid(windowHandle) : null;

      const script = `
#!/bin/bash
# Focus window
${kdotoolHandle ? `"${kdotoolPath}" windowactivate ${kdotoolHandle}` : "# kdotool handle not found"}
${kdotoolHandle ? "sleep 0.2" : "# skipping focus wait"}

# Open Command Palette (Ctrl+Shift+P)
wtype_ok=false
if command -v wtype >/dev/null 2>&1; then
  if wtype -M ctrl -M shift -k p -m shift -m ctrl 2>/dev/null; then
    sleep 0.3
    if wtype '${command.replace(/'/g, "'\"'\"'")}' 2>/dev/null; then
      sleep 0.2
      if wtype -k Return 2>/dev/null; then
        wtype_ok=true
      fi
    fi
  fi
fi

if [ "$wtype_ok" != "true" ] && command -v ydotool >/dev/null 2>&1; then
  if [ ! -S /run/user/$(id -u)/ydotoold_socket ]; then
    ydotoold --socket-path=/run/user/$(id -u)/ydotoold_socket --socket-own=$(id -u):$(id -g) &
    sleep 0.5
  fi
  export YDOTOOL_SOCKET=/run/user/$(id -u)/ydotoold_socket
  # Ctrl+Shift+P
  ydotool key 29:1 42:1 25:1 25:0 42:0 29:0
  sleep 0.3
  echo -n '${command.replace(/'/g, "'\"'\"'")}' | ydotool type --file -
  sleep 0.2
  ydotool key 28:1 28:0
  wtype_ok=true
elif [ "$wtype_ok" != "true" ]; then
  echo "No typing tool available (wtype or ydotool)" >&2
  exit 1
fi

echo "executed"
`;
      const shFile = nodePath.join(getWritableTempDir(), `reprompty-cmd-${Date.now()}.sh`);
      fs.writeFileSync(shFile, script, "utf-8");
      fs.chmodSync(shFile, 0o755);

      const result = execSync(`"${shFile}"`, { encoding: "utf-8", timeout: 10000 }).trim();
      try { fs.unlinkSync(shFile); } catch { /* ignore */ }
      return result.includes("executed");
    }

    // X11 path
    const script = `
#!/bin/bash
handle="${windowHandle}"

# Focus window
xdotool windowactivate "$handle"
sleep 0.2

# Open Command Palette (Ctrl+Shift+P)
xdotool key --clearmodifiers ctrl+shift+p
sleep 0.3

# Type command
xdotool type --clearmodifiers '${command.replace(/'/g, "'\"'\"'")}'
sleep 0.2

# Press Enter
xdotool key --clearmodifiers Return
sleep 0.05

echo "executed"
`;
    const shFile = nodePath.join(getWritableTempDir(), `reprompty-cmd-${Date.now()}.sh`);
    fs.writeFileSync(shFile, script, "utf-8");
    fs.chmodSync(shFile, 0o755);

    const result = execSync(`"${shFile}"`, { encoding: "utf-8", timeout: 10000 }).trim();
    try { fs.unlinkSync(shFile); } catch { /* ignore */ }
    return result.includes("executed");
  } catch (err) {
    console.error("[executeCommandForeground] Error:", err);
    return false;
  }
}

/**
 * Send a message to a window via foreground clipboard+key simulation.
 * On X11 uses xdotool. On Wayland uses kdotool windowactivate + wl-copy + wtype/ydotool.
 */
export async function sendMessageForeground(
  windowHandle: number,
  message: string
): Promise<boolean> {
  try {
    const tempDir = getWritableTempDir();
    const msgFile = nodePath.join(tempDir, `reprompty-msg-${Date.now()}.txt`);
    fs.writeFileSync(msgFile, message, "utf-8");

    if (isWaylandSession()) {
      // Wayland path: kdotool focus + wl-copy + wtype/ydotool
      const kdotoolPath = getKdotoolPath();
      const kdotoolHandle = hasKdotool() ? findKdotoolHandleByPid(windowHandle) : null;

      const script = `
#!/bin/bash
msg_file="${msgFile}"
message=$(cat "$msg_file")
rm -f "$msg_file"

# Copy to clipboard (wl-copy for Wayland) — use setsid so wl-copy's background fork
# doesn't keep our process group alive and cause execSync to hang.
if command -v wl-copy >/dev/null 2>&1; then
  echo -n "$message" | setsid wl-copy &>/dev/null
else
  echo "wl-copy not available" >&2
  exit 1
fi

# Focus window using kdotool if available
${kdotoolHandle ? `"${kdotoolPath}" windowactivate ${kdotoolHandle}` : "# kdotool handle not found"}
${kdotoolHandle ? "sleep 0.15" : "# skipping focus wait"}

# Paste and send — prefer wtype (no daemon), fall back to ydotool
wtype_ok=false
if command -v wtype >/dev/null 2>&1; then
  if wtype -M ctrl -k v -m ctrl 2>/dev/null; then
    sleep 0.1
    if wtype -k Return 2>/dev/null; then
      wtype_ok=true
    fi
  fi
fi

if [ "$wtype_ok" != "true" ] && command -v ydotool >/dev/null 2>&1; then
  # Ensure ydotoold socket is available; start if needed
  if [ ! -S /run/user/$(id -u)/ydotoold_socket ]; then
    ydotoold --socket-path=/run/user/$(id -u)/ydotoold_socket --socket-own=$(id -u):$(id -g) &
    sleep 0.5
  fi
  export YDOTOOL_SOCKET=/run/user/$(id -u)/ydotoold_socket
  ydotool key 29:1 47:1 47:0 29:0
  sleep 0.1
  ydotool key 28:1 28:0
elif [ "$wtype_ok" != "true" ]; then
  echo "No typing tool available (wtype or ydotool)" >&2
  exit 1
fi

echo "sent"
`;
      const shFile = nodePath.join(tempDir, `reprompty-send-${Date.now()}.sh`);
      fs.writeFileSync(shFile, script, "utf-8");
      fs.chmodSync(shFile, 0o755);

      const result = execSync(`"${shFile}"`, { encoding: "utf-8", timeout: 10000 }).trim();
      try { fs.unlinkSync(shFile); } catch { /* ignore */ }
      return result.includes("sent");
    }

    // X11 path: xclip/xsel + xdotool
    const script = `
#!/bin/bash
msg_file="${msgFile}"
handle="${windowHandle}"
message=$(cat "$msg_file")
rm -f "$msg_file"

# Copy to clipboard
if command -v xclip >/dev/null 2>&1; then
  echo -n "$message" | xclip -selection clipboard
elif command -v xsel >/dev/null 2>&1; then
  echo -n "$message" | xsel --clipboard --input
else
  echo "No clipboard tool available" >&2
  exit 1
fi

# Focus window
xdotool windowactivate "$handle"
sleep 0.15

# Paste
xdotool key --clearmodifiers ctrl+v
sleep 0.1

# Press Enter
xdotool key --clearmodifiers Return
sleep 0.05

echo "sent"
`;

    const shFile = nodePath.join(tempDir, `reprompty-send-${Date.now()}.sh`);
    fs.writeFileSync(shFile, script, "utf-8");
    fs.chmodSync(shFile, 0o755);

    const result = execSync(
      `"${shFile}"`,
      { encoding: "utf-8", timeout: 10000 }
    ).trim();

    try { fs.unlinkSync(shFile); } catch { /* ignore */ }

    return result.includes("sent");
  } catch (err) {
    console.error("[sendMessageForeground] Error:", err);
    return false;
  }
}

// ============================================================================
// WINDOW AUTO-DETECTION
// ============================================================================

export interface DetectedWindow {
  pid: number;
  handle: number;
  title: string;
  folderPath: string;
  processName: string;
  desktop?: string;
  desktopId?: string;
  onAllDesktops?: boolean;
  isCurrentDesktop?: boolean;
  activity?: string;
  activityId?: string;
  isCurrentActivity?: boolean;
  geometry?: KwinWindowGeometry;
  resourceClass?: string;
  resourceName?: string;
  extension: AgentKind;
  activeAgent: AgentKind;
  availableAgents: Array<Exclude<AgentKind, "unknown">>;
  backgroundRoute: "ipc-kilo" | "cdp-kilo" | "cdp-claude" | "cdp-codex" | "cdp-kimi" | "cdp-antigravity" | "foreground";
  pipePath: string | null;
  sendMethod: "background" | "foreground";
  /** KDE Wayland kdotool / KWin internalId UUID handle (if available) */
  kdotoolHandle?: string;
}

export function resolveBackgroundRoute(
  activeAgent: AgentKind,
  availableAgents: Array<Exclude<AgentKind, "unknown">>,
  pipeExists: boolean
): DetectedWindow["backgroundRoute"] {
  if (activeAgent === "kilo-code" && pipeExists) {
    return "ipc-kilo";
  }
  if (activeAgent === "kilo-code" && availableAgents.includes("kilo-code")) {
    return "cdp-kilo";
  }
  if (activeAgent === "kimi-code" && availableAgents.includes("kimi-code")) {
    return "cdp-kimi";
  }
  if (activeAgent === "codex" && availableAgents.includes("codex")) {
    return "cdp-codex";
  }
  if (activeAgent === "claude-code" && availableAgents.includes("claude-code")) {
    return "cdp-claude";
  }
  if (activeAgent === "antigravity" && availableAgents.includes("antigravity")) {
    return "cdp-antigravity";
  }
  // When agent is unknown, prefer Kilo Code as the "start with" agent
  if (activeAgent === "unknown" && availableAgents.includes("kilo-code")) {
    return "cdp-kilo";
  }
  if (activeAgent === "unknown" && availableAgents.includes("kimi-code")) {
    return "cdp-kimi";
  }
  if (activeAgent === "unknown" && availableAgents.includes("codex")) {
    return "cdp-codex";
  }
  return "foreground";
}

/**
 * Auto-detect all VS Code / Kilo Code windows with their capabilities.
 * On Wayland falls back to process-based detection since wmctrl/xdotool
 * do not work for native Wayland windows.
 */
export async function detectWindows(options: { force?: boolean } = {}): Promise<DetectedWindow[]> {
  if (process.env.REPROMPTY_SAFE_MODE === "1") {
    return [];
  }

  // force: the caller already knows the window set changed, so the cached
  // result is stale (still one detection per change, not a poll).
  const now = Date.now();
  if (
    !options.force &&
    lastDetectWindowsResult &&
    lastDetectWindowsResult.length > 0 &&
    now - lastDetectWindowsAt < DETECT_WINDOWS_THROTTLE_MS
  ) {
    return lastDetectWindowsResult;
  }

  let lines: string[] = [];
  let useWaylandFallback = false;

  // On native Wayland sessions, skip wmctrl entirely. It only sees XWayland
  // windows and can destabilize Plasma/KWin when mixed with kdotool calls.
  if (!isWaylandSession()) {
    try {
      const raw = execSync("wmctrl -l -p", { encoding: "utf-8", timeout: 10000 }).trim();
      lines = raw.split("\n").map((l) => l.trim()).filter((l) => l);
    } catch {
      // wmctrl not available or no windows
    }
  } else {
    useWaylandFallback = true;
  }

  const seen = new Set<number>();
  const results: DetectedWindow[] = [];
  const port = getCdpPort();
  const agentStates = port ? await getWindowAgentStates(port).catch(() => []) : [];

  // Fetch virtual desktop names for mapping kdotool desktop indices (eagerly loaded)
  let virtualDesktops: Array<{ index: number; name: string; isCurrent: boolean }> = [];
  if (hasKdotool()) {
    try {
      const { listVirtualDesktops } = await import("../core/virtual-desktop-manager.js");
      virtualDesktops = await listVirtualDesktops();
    } catch {
      virtualDesktops = [];
    }
  }

  // Build handle list for desktop assignment lookup
  const x11Handles = lines
    .map((line) => {
      const parts = line.split(/\s+/);
      return parseInt(parts[0], 16);
    })
    .filter((handle) => Number.isFinite(handle) && handle > 0);

  const desktopAssignments = await getWindowDesktopAssignments(x11Handles).catch(() => []);
  const desktopByHandle = new Map(
    desktopAssignments.map((assignment) => [assignment.handle, assignment])
  );

  // Process X11 windows from wmctrl
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 4) continue;

    const handle = parseInt(parts[0], 16);
    const pid = parseInt(parts[2], 10);
    const title = parts.slice(3).join(" ");

    if (!isEditorWindowTitle(title)) continue;
    if (seen.has(handle)) continue;
    seen.add(handle);

    let rawProcessName = "";
    try {
      rawProcessName = execSync(`ps -p ${pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
    } catch {
      rawProcessName = "";
    }

    if (rawProcessName && !isSupportedEditorProcessName(rawProcessName)) continue;

    const titleMatch = title.match(/^(.+?)\s+-\s+(Visual Studio Code|Kilo Code|Kimi Code|Antigravity|VSCodium|Code - OSS)/);
    const folderPath = titleMatch ? titleMatch[1].trim() : "";
    const processName = resolveDetectedWindowProcessName(rawProcessName, title);
    const normalizedProcessName = normalizeEditorProcessName(processName);
    const isKilo = normalizedProcessName === "kilocode" || title.includes("Kilo Code");
    const isKimi = title.includes("Kimi Code");
    const isAntigravity = normalizedProcessName === "antigravity" || title.includes("Antigravity");
    const pipePath = resolveKiloPipePath(pid);
    const pipeExists = Boolean(pipePath);
    const agentState = findWindowAgentState(agentStates, title);
    if (agentState?.isAuxiliary) continue;
    const activeAgent = agentState?.activeAgent ?? "unknown";
    const availableAgents = agentState?.availableAgents ?? [];
    const legacyExtension: DetectedWindow["extension"] = pipeExists
      ? "kilo-code"
      : isKilo
      ? "kilo-code"
      : isKimi
      ? "kimi-code"
      : isAntigravity
      ? "antigravity"
      : "unknown";
    const backgroundRoute = resolveBackgroundRoute(activeAgent, availableAgents, pipeExists);
    const desktopAssignment = desktopByHandle.get(handle);
    const sendMethod: DetectedWindow["sendMethod"] =
      backgroundRoute === "foreground" ? "foreground" : "background";
    const extension: DetectedWindow["extension"] =
      activeAgent === "unknown" ? legacyExtension : activeAgent;

    results.push({
      pid,
      handle,
      title,
      folderPath,
      processName,
      desktop: desktopAssignment?.desktop,
      isCurrentDesktop: desktopAssignment?.isCurrentDesktop,
      extension,
      activeAgent,
      availableAgents,
      backgroundRoute,
      pipePath: pipeExists ? pipePath : null,
      sendMethod,
    });
  }

  // KDE Wayland fast path: one KWin scripting snapshot gives exact Activity,
  // per-activity desktop UUID & name, and geometry for every window without
  // racing kdotool subprocesses or confusing desktops across Activities.
  if (useWaylandFallback) {
    const snapshot = getKwinSnapshot();
    if (snapshot) {
      const currentDesktopId = snapshot.currentDesktop?.id;
      for (const win of snapshot.windows) {
        if (!win.caption || !isEditorWindowTitle(win.caption)) continue;

        let rawProcessName = win.resourceName || win.resourceClass || "";
        if (win.pid) {
          try {
            const comm = execSync(`ps -p ${win.pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
            if (comm) rawProcessName = comm;
          } catch {
            // keep resourceName / resourceClass
          }
        }
        const processName = resolveDetectedWindowProcessName(rawProcessName, win.caption);
        if (!isSupportedEditorProcessName(processName)) continue;

        const titleMatch = win.caption.match(/^(.+?)\s+-\s+(Visual Studio Code|Kilo Code|Kimi Code|Antigravity|VSCodium|Code - OSS)/);
        const folderPath = titleMatch ? titleMatch[1].trim() : "";
        const normalizedProcessName = normalizeEditorProcessName(processName);
        const isKilo = normalizedProcessName === "kilocode" || win.caption.includes("Kilo Code");
        const isKimi = win.caption.includes("Kimi Code");
        const isAntigravity = normalizedProcessName === "antigravity" || win.caption.includes("Antigravity");
        const pipePath = resolveKiloPipePath(win.pid);
        const pipeExists = Boolean(pipePath);
        const agentState = findWindowAgentState(agentStates, win.caption);
        if (agentState?.isAuxiliary) continue;
        const activeAgent = agentState?.activeAgent ?? "unknown";
        const availableAgents = agentState?.availableAgents ?? [];
        const legacyExtension: DetectedWindow["extension"] = pipeExists
          ? "kilo-code"
          : isKilo
          ? "kilo-code"
          : isKimi
          ? "kimi-code"
          : isAntigravity
          ? "antigravity"
          : "unknown";
        const backgroundRoute = resolveBackgroundRoute(activeAgent, availableAgents, pipeExists);
        const sendMethod: DetectedWindow["sendMethod"] =
          backgroundRoute === "foreground" ? "foreground" : "background";
        const extension: DetectedWindow["extension"] =
          activeAgent === "unknown" ? legacyExtension : activeAgent;
        const primaryDesktop = win.desktops[0];

        results.push({
          pid: win.pid,
          handle: win.pid,
          title: win.caption,
          folderPath,
          processName,
          desktop: primaryDesktop?.name,
          desktopId: primaryDesktop?.id,
          onAllDesktops: Boolean(win.onAllDesktops) || undefined,
          isCurrentDesktop: Boolean(
            primaryDesktop && currentDesktopId && primaryDesktop.id === currentDesktopId && win.isCurrentActivity
          ),
          activity: win.activityName ?? undefined,
          activityId: win.activityId ?? undefined,
          isCurrentActivity: win.isCurrentActivity,
          geometry: {
            x: win.x,
            y: win.y,
            width: win.width,
            height: win.height,
            maximizeMode: win.maximizeMode,
            minimized: win.minimized,
          },
          resourceClass: win.resourceClass || undefined,
          resourceName: win.resourceName || undefined,
          extension,
          activeAgent,
          availableAgents,
          backgroundRoute,
          pipePath: pipeExists ? pipePath : null,
          sendMethod,
          kdotoolHandle: win.id,
        });
      }

      if (results.length > 0) {
        lastDetectWindowsResult = results;
        lastDetectWindowsAt = Date.now();
        return results;
      }
    }
  }

  // KDE Wayland kdotool path: when wmctrl found no editor windows, try
  // targeted title searches first. This finds actual windows rather than
  // background helper processes.
  if (results.length === 0 && hasKdotool()) {
    const kdotoolWindows = listWindowsKdotool();
    const seenKdotoolHandles = new Set<string>();
    for (const win of kdotoolWindows) {
      if (seenKdotoolHandles.has(win.handle)) continue;
      seenKdotoolHandles.add(win.handle);

      const titleMatch = win.title.match(/^(.+?)\s+-\s+(Visual Studio Code|Kilo Code|Kimi Code|Antigravity|VSCodium|Code - OSS)/);
      const folderPath = titleMatch ? titleMatch[1].trim() : "";
      const isKilo = win.processName === "kilocode" || win.title.includes("Kilo Code");
      const isKimi = win.title.includes("Kimi Code");
      const isAntigravity = win.processName === "antigravity" || win.title.includes("Antigravity");
      const pipePath = resolveKiloPipePath(win.pid);
      const pipeExists = Boolean(pipePath);
      const agentState = findWindowAgentState(agentStates, win.title);
      if (agentState?.isAuxiliary) continue;
      const activeAgent = agentState?.activeAgent ?? "unknown";
      const availableAgents = agentState?.availableAgents ?? [];
      const legacyExtension: DetectedWindow["extension"] = pipeExists
        ? "kilo-code"
        : isKilo
        ? "kilo-code"
        : isKimi
        ? "kimi-code"
        : isAntigravity
        ? "antigravity"
        : "unknown";
      const backgroundRoute = resolveBackgroundRoute(activeAgent, availableAgents, pipeExists);
      const sendMethod: DetectedWindow["sendMethod"] =
        backgroundRoute === "foreground" ? "foreground" : "background";
      const extension: DetectedWindow["extension"] =
        activeAgent === "unknown" ? legacyExtension : activeAgent;

      // Query desktop assignment via kdotool
      let desktop: string | undefined;
      let isCurrentDesktop: boolean | undefined;
      try {
        const desktopIndexStr = execSync(
          `"${getKdotoolPath()}" get_desktop_for_window ${win.handle}`,
          { encoding: "utf-8", timeout: 2000 }
        ).trim();
        // kdotool returns 1-based desktop numbers; our indices are 0-based
        const desktopIndex = parseInt(desktopIndexStr, 10) - 1;
        const desktopInfo = virtualDesktops.find((d) => d.index === desktopIndex);
        if (desktopInfo) {
          desktop = desktopInfo.name;
          isCurrentDesktop = desktopInfo.isCurrent;
        }
      } catch {
        // ignore desktop query errors
      }

      results.push({
        pid: win.pid,
        handle: win.pid, // On Wayland there is no X11 handle; use PID as surrogate
        title: win.title,
        folderPath,
        processName: win.processName,
        desktop,
        isCurrentDesktop,
        extension,
        activeAgent,
        availableAgents,
        backgroundRoute,
        pipePath: pipeExists ? pipePath : null,
        sendMethod,
        kdotoolHandle: win.handle,
      });
    }
  }

  // Fallback: process-based detection if kdotool is unavailable or found nothing
  if (results.length === 0 && (useWaylandFallback || isWaylandSession())) {
    for (const proc of listEditorProcesses()) {
      if (seen.has(proc.pid)) continue;
      seen.add(proc.pid);

      const titleMatch = proc.title.match(/^(.+?)\s+-\s+(Visual Studio Code|Kilo Code|Kimi Code|Antigravity|VSCodium|Code - OSS)/);
      const folderPath = titleMatch ? titleMatch[1].trim() : "";
      const isKilo = proc.processName === "kilocode" || proc.title.includes("Kilo Code") || proc.title.includes("Kimi Code");
      const pipePath = resolveKiloPipePath(proc.pid);
      const pipeExists = Boolean(pipePath);
      const agentState = findWindowAgentState(agentStates, proc.title);
      if (agentState?.isAuxiliary) continue;
      const activeAgent = agentState?.activeAgent ?? "unknown";
      const availableAgents = agentState?.availableAgents ?? [];
      const legacyExtension: DetectedWindow["extension"] = pipeExists
        ? "kilo-code"
        : isKilo
        ? "kilo-code"
        : "kilo-code";
      const backgroundRoute = resolveBackgroundRoute(activeAgent, availableAgents, pipeExists);
      const sendMethod: DetectedWindow["sendMethod"] =
        backgroundRoute === "foreground" ? "foreground" : "background";
      const extension: DetectedWindow["extension"] =
        activeAgent === "unknown" ? legacyExtension : activeAgent;

      results.push({
        pid: proc.pid,
        handle: proc.pid, // On Wayland there is no X11 handle; use PID as surrogate
        title: proc.title,
        folderPath,
        processName: proc.processName,
        desktop: undefined,
        isCurrentDesktop: undefined,
        extension,
        activeAgent,
        availableAgents,
        backgroundRoute,
        pipePath: pipeExists ? pipePath : null,
        sendMethod,
      });
    }
  }

  lastDetectWindowsResult = results;
  lastDetectWindowsAt = Date.now();
  return results;
}

export interface AllWindowInfo {
  handle: number;
  pid: number;
  title: string;
  processName: string;
  /** KDE Wayland kdotool / KWin internalId UUID handle (if available) */
  kdotoolHandle?: string;
  desktop?: string;
  desktopId?: string;
  onAllDesktops?: boolean;
  isCurrentDesktop?: boolean;
  activity?: string;
  activityId?: string;
  isCurrentActivity?: boolean;
  resourceClass?: string;
  resourceName?: string;
  geometry?: KwinWindowGeometry;
}

/**
 * Detect ALL visible windows on the desktop (not just editors).
 * On Wayland falls back to process listing since wmctrl does not see
 * native Wayland windows.
 */
export function detectAllWindows(): AllWindowInfo[] {
  const windows: AllWindowInfo[] = [];

  // On KDE Wayland, KWin scripting gives every window with exact Activity,
  // per-activity desktop, class, and geometry in one call.
  if (isWaylandSession()) {
    const snapshot = getKwinSnapshot();
    if (snapshot) {
      const currentDesktopId = snapshot.currentDesktop?.id;
      for (const win of snapshot.windows) {
        const primaryDesktop = win.desktops[0];
        let processName = win.resourceName || win.resourceClass || "";
        if (win.pid) {
          try {
            const comm = execSync(`ps -p ${win.pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
            if (comm) processName = comm;
          } catch {
            // keep resourceName / resourceClass
          }
        }
        windows.push({
          handle: win.pid || 0,
          pid: win.pid || 0,
          title: win.caption || win.resourceClass || "unknown",
          processName: processName || "unknown",
          kdotoolHandle: win.id,
          desktop: primaryDesktop?.name,
          desktopId: primaryDesktop?.id,
          onAllDesktops: Boolean(win.onAllDesktops) || undefined,
          isCurrentDesktop: Boolean(
            primaryDesktop && currentDesktopId && primaryDesktop.id === currentDesktopId && win.isCurrentActivity
          ),
          activity: win.activityName ?? undefined,
          activityId: win.activityId ?? undefined,
          isCurrentActivity: win.isCurrentActivity,
          resourceClass: win.resourceClass || undefined,
          resourceName: win.resourceName || undefined,
          geometry: {
            x: win.x,
            y: win.y,
            width: win.width,
            height: win.height,
            maximizeMode: win.maximizeMode,
            minimized: win.minimized,
          },
        });
      }
      if (windows.length > 0) {
        return windows;
      }
    }
  }

  // Fallback to kdotool when KWin scripting helper isn't available.
  if (hasKdotool()) {
    try {
      const kdotoolPath = getKdotoolPath();
      const output = execSync(
        `"${kdotoolPath}" search ".*"`,
        { encoding: "utf-8", timeout: 10000 }
      );
      const lines = output.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"));
      const seenHandles = new Set<string>();

      for (const handle of lines) {
        if (seenHandles.has(handle)) continue;
        seenHandles.add(handle);

        let title = "";
        try {
          title = execSync(
            `"${kdotoolPath}" getwindowname ${handle}`,
            { encoding: "utf-8", timeout: 2000 }
          ).trim();
        } catch {
          continue;
        }
        if (!title) continue;

        let pid = 0;
        try {
          const pidStr = execSync(
            `"${kdotoolPath}" getwindowpid ${handle}`,
            { encoding: "utf-8", timeout: 2000 }
          ).trim();
          pid = parseInt(pidStr, 10);
        } catch {
          pid = 0;
        }

        let processName = "";
        if (pid) {
          try {
            processName = execSync(`ps -p ${pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
          } catch {
            processName = "";
          }
        }

        windows.push({
          handle: pid || 0,
          pid: pid || 0,
          title,
          processName: processName || "unknown",
          kdotoolHandle: handle,
        });
      }
    } catch (err) {
      console.error("[detectAllWindows] kdotool error:", err);
    }
  }

  // Fallback to wmctrl for X11 / XWayland windows kdotool may have missed
  if (windows.length === 0) {
    try {
      const output = execSync("wmctrl -l -p", { encoding: "utf-8", timeout: 10000 });
      const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);

      for (const line of lines) {
        const parts = line.split(/\s+/);
        if (parts.length < 4) continue;

        const handle = parseInt(parts[0], 16);
        const pid = parseInt(parts[2], 10);
        const title = parts.slice(3).join(" ");

        if (!title.trim()) continue;

        let processName = "";
        try {
          processName = execSync(`ps -p ${pid} -o comm=`, { encoding: "utf-8", timeout: 2000 }).trim();
        } catch {
          processName = "";
        }

        windows.push({
          handle,
          pid,
          title,
          processName: processName || "unknown",
        });
      }
    } catch {
      // wmctrl failed
    }
  }

  // Final fallback: process listing if neither kdotool nor wmctrl worked
  if (windows.length === 0 && isWaylandSession()) {
    try {
      const psOutput = execSync("ps -eo pid,comm,args", { encoding: "utf-8", timeout: 5000 });
      const lines = psOutput.split("\n").map((l) => l.trim()).filter(Boolean);
      const seenPids = new Set<number>();

      for (const line of lines) {
        const match = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
        if (!match) continue;

        const pid = parseInt(match[1], 10);
        const comm = match[2];
        const args = match[3];

        if (seenPids.has(pid)) continue;

        // Skip kernel threads and simple helper processes
        if (comm.startsWith("[")) continue;
        if (args.includes("--type=zygote") || args.includes("--type=gpu") || args.includes("--type=renderer") || args.includes("crashpad")) continue;

        seenPids.add(pid);
        windows.push({
          handle: pid,
          pid,
          title: comm,
          processName: comm,
        });
      }
    } catch (err) {
      console.error("[detectAllWindows] Wayland ps fallback error:", err);
    }
  }

  return windows;
}
