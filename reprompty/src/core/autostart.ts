import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface AutostartEntry {
  desktopFile: string;
  name: string;
  exec: string;
  wmClass?: string;
  identifiers: string[];
}

function autostartDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "autostart");
}

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

function extractCommandIdentifiers(execLine: string): string[] {
  const ids = new Set<string>();
  const trimmed = execLine.trim();
  if (!trimmed) return [];

  // Tokenize respecting simple single/double quotes.
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  if (tokens.length === 0) return [];

  const first = path.basename(tokens[0]).toLowerCase();
  if (first === "flatpak" && tokens[1] === "run") {
    const appId = tokens.find((tok) => /^[a-z0-9_-]+(\.[a-z0-9_-]+){2,}$/i.test(tok));
    if (appId) {
      ids.add(appId.toLowerCase());
      const lastSegment = appId.split(".").pop();
      if (lastSegment) ids.add(lastSegment.toLowerCase());
    }
    const cmdArg = tokens.find((tok) => tok.startsWith("--command="));
    if (cmdArg) ids.add(path.basename(cmdArg.slice("--command=".length)).toLowerCase());
  } else if (first === "env" || first === "sh" || first === "bash" || first === "/bin/sh") {
    // Skip wrapper shells unless there's an obvious app binary.
  } else {
    ids.add(first.replace(/\.(sh|py|bin)$/i, ""));
    ids.add(first);
  }

  return Array.from(ids).filter((id) => id.length >= 2);
}

/** Parse a single .desktop file's [Desktop Entry] section. Returns null if disabled/hidden. */
export function parseAutostartDesktopFile(desktopFile: string, content: string): AutostartEntry | null {
  let inDesktopEntry = false;
  let name = "";
  let exec = "";
  let wmClass = "";
  let hidden = false;
  let enabled = true;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key === "Name" && !name) name = val;
    else if (key === "Exec" && !exec) exec = val;
    else if (key === "StartupWMClass") wmClass = val;
    else if (key === "Hidden" && val.toLowerCase() === "true") hidden = true;
    else if (key === "X-GNOME-Autostart-enabled" && val.toLowerCase() === "false") enabled = false;
  }

  if (hidden || !enabled || !exec) return null;

  const ids = new Set<string>(extractCommandIdentifiers(exec));
  const stem = path.basename(desktopFile, ".desktop").toLowerCase();
  if (stem.includes(".")) {
    ids.add(stem);
    const tail = stem.split(".").pop();
    if (tail && tail.length >= 3) ids.add(tail);
  } else if (stem.length >= 2) {
    ids.add(stem);
  }
  if (wmClass) ids.add(normalizeId(wmClass));
  if (name) ids.add(normalizeId(name));

  return {
    desktopFile,
    name: name || path.basename(desktopFile, ".desktop"),
    exec,
    wmClass: wmClass || undefined,
    identifiers: Array.from(ids),
  };
}

export function listAutostartEntries(dir = autostartDir()): AutostartEntry[] {
  if (process.platform !== "linux") return [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries: AutostartEntry[] = [];
  for (const name of names) {
    if (!name.endsWith(".desktop")) continue;
    const full = path.join(dir, name);
    try {
      const content = fs.readFileSync(full, "utf-8");
      const parsed = parseAutostartDesktopFile(full, content);
      if (parsed) entries.push(parsed);
    } catch {
      // Ignore unreadable entries
    }
  }
  return entries;
}

const ALWAYS_SKIP_IDS = new Set(["reprompty", "plasma-desktop", "plasmashell", "kwin_wayland", "kwin_x11"]);

export function isAutostartWindow(
  win: { resourceClass?: string; resourceName?: string; processName?: string; command?: string },
  entries: AutostartEntry[] = listAutostartEntries()
): boolean {
  const candidates = [
    win.resourceClass,
    win.resourceName,
    win.processName,
    win.command ? path.basename(win.command) : undefined,
  ]
    .filter((value): value is string => Boolean(value && value.trim()))
    .map((value) => normalizeId(value));

  for (const candidate of candidates) {
    if (ALWAYS_SKIP_IDS.has(candidate)) return true;
  }

  for (const entry of entries) {
    for (const id of entry.identifiers) {
      if (candidates.some((cand) => cand === id || (id.length >= 4 && cand.includes(id)))) {
        return true;
      }
    }
  }
  return false;
}
