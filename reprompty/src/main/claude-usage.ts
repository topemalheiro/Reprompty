import * as path from "node:path";
import { getClaudeCodeSnapshot } from "../core/claude-code.js";
import { switchAllClaudePanels } from "../core/claude-panel-model.js";
import { readJsonFile, readSettings, repromptyDir, writeJsonFile, writeSettings } from "../core/settings.js";
import { DEFAULT_USAGE_THROTTLE, parseSwitchRecord, type UsageThrottle } from "../core/usage-throttle.js";
import { UsageWatcher, type UsageState } from "../core/usage-watcher.js";
import { CDP_PORT_OFF, getCdpPort } from "../core/vscode-paths.js";

interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void;
}

const lastSwitchFile = () => path.join(repromptyDir(), "usage-throttle-last-switch.json");

function logged(what: string, write: () => void): void {
  try {
    write();
  } catch (err) {
    console.error(`[ClaudeUsage] Couldn't save ${what}:`, err);
  }
}

/**
 * The Accounts tab's backend: a UsageWatcher and its IPC channels. The renderer
 * reads and changes the usage throttle only through these.
 */
export function setupClaudeUsage(ipcMain: IpcMainLike, send: (state: UsageState) => void): UsageWatcher {
  const watcher = new UsageWatcher({
    fetchSnapshot: getClaudeCodeSnapshot,
    switchPanels: async (choice, onRecheck) => {
      const port = getCdpPort();
      if (!port) throw new Error(CDP_PORT_OFF);
      return switchAllClaudePanels(port, choice, { onRecheck });
    },
    loadThrottle: () => readSettings().usageThrottle ?? { ...DEFAULT_USAGE_THROTTLE },
    saveThrottle: (usageThrottle) => logged("the usage throttle", () => writeSettings({ usageThrottle })),
    loadLastSwitch: () => parseSwitchRecord(readJsonFile(lastSwitchFile())),
    saveLastSwitch: (record) => logged("the last switch", () => writeJsonFile(lastSwitchFile(), record)),
    onChange: send,
  });

  ipcMain.handle("claude-usage-get", () => watcher.getState());
  ipcMain.handle("claude-usage-refresh", () => watcher.refresh());
  ipcMain.handle("claude-usage-viewing", (_event, viewing: unknown) => watcher.setViewing(viewing === true));
  ipcMain.handle("claude-usage-set-throttle", (_event, patch: unknown) =>
    watcher.setThrottle(patch && typeof patch === "object" ? (patch as Partial<UsageThrottle>) : {})
  );
  return watcher;
}
