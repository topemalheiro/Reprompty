import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseUsageThrottle, type UsageThrottle } from "./usage-throttle.js";
import { parseCodexThrottle, type CodexThrottle } from "./provider-accounts.js";

export interface RepromptySettings {
  cdpPort?: number;
  graphitiComposeDir?: string;
  usageThrottle?: UsageThrottle;
  antigravityThrottle?: UsageThrottle;
  codexThrottle?: CodexThrottle;
  restorePresetsOnStartup?: boolean;
}

export function repromptyDir(): string {
  return path.join(os.homedir(), ".reprompty");
}

export function settingsPath(): string {
  return path.join(repromptyDir(), "settings.json");
}

/** The parsed JSON in a file, or undefined when it is missing or isn't JSON. */
export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

/** Writes through a temporary file, so a reader never sees a half-written file. */
export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", "utf-8");
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

// Never cached: the app and the MCP server both read and write this file.
// Unknown keys are kept so writeSettings doesn't drop them.
export function readSettings(): RepromptySettings {
  const parsed = readJsonFile(settingsPath());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const settings = { ...parsed } as Record<string, unknown>;
  const port = settings.cdpPort;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    delete settings.cdpPort;
  }
  if (typeof settings.graphitiComposeDir !== "string" || !settings.graphitiComposeDir) {
    delete settings.graphitiComposeDir;
  }
  if (typeof settings.restorePresetsOnStartup !== "boolean") {
    delete settings.restorePresetsOnStartup;
  }
  const throttle = parseUsageThrottle(settings.usageThrottle);
  if (throttle) settings.usageThrottle = throttle;
  else delete settings.usageThrottle;
  const agyThrottle = parseUsageThrottle(settings.antigravityThrottle);
  if (agyThrottle) settings.antigravityThrottle = agyThrottle;
  else delete settings.antigravityThrottle;
  const codexThrottle = parseCodexThrottle(settings.codexThrottle);
  if (codexThrottle) settings.codexThrottle = codexThrottle;
  else delete settings.codexThrottle;
  return settings as RepromptySettings;
}

/** Merge the patch into settings.json (a key set to undefined is removed). */
export function writeSettings(patch: Partial<RepromptySettings>): RepromptySettings {
  const merged: RepromptySettings = { ...readSettings(), ...patch };
  writeJsonFile(settingsPath(), merged);
  return merged;
}
