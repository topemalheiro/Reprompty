import { contextBridge, ipcRenderer } from "electron";

// Expose protected methods to the renderer process
contextBridge.exposeInMainWorld("electronAPI", {
  platform: process.platform,

  spawnWindow: (args: unknown) => ipcRenderer.invoke("spawn-window", args),
  listSpawnTargets: () => ipcRenderer.invoke("spawn-targets-list"),
  listVirtualDesktops: () => ipcRenderer.invoke("virtual-desktops-list"),
  addSpawnTarget: (args: unknown) => ipcRenderer.invoke("spawn-targets-add", args),
  updateSpawnTarget: (id: string, updates: unknown) => ipcRenderer.invoke("spawn-targets-update", id, updates),
  removeSpawnTarget: (id: string) => ipcRenderer.invoke("spawn-targets-remove", id),
  addConnection: (args: unknown) => ipcRenderer.invoke("add-connection", args),
  listConnections: () => ipcRenderer.invoke("list-connections"),
  removeConnection: (args: unknown) => ipcRenderer.invoke("remove-connection", args),
  daisyChain: (args: unknown) => ipcRenderer.invoke("daisy-chain", args),
  sendToDetected: (args: { window: unknown; prompt: string }) => ipcRenderer.invoke("send-to-detected", args),

  // Window detection
  detectWindows: () => ipcRenderer.invoke("detect-windows"),
  onWindowsDetected: (callback: (windows: unknown[]) => void) => {
    ipcRenderer.on("windows-detected", (_event, windows) => callback(windows));
  },
  removeWindowListeners: () => {
    ipcRenderer.removeAllListeners("windows-detected");
  },

  // Script management
  listScripts: () => ipcRenderer.invoke("scripts-list"),
  addScript: (args: unknown) => ipcRenderer.invoke("scripts-add", args),
  removeScript: (id: string) => ipcRenderer.invoke("scripts-remove", id),
  runScript: (id: string) => ipcRenderer.invoke("scripts-run", id),
  stopScript: (id: string) => ipcRenderer.invoke("scripts-stop", id),
  updateScript: (id: string, updates: unknown) => ipcRenderer.invoke("scripts-update", id, updates),
  rescanScriptMcpActions: (id: string) => ipcRenderer.invoke("scripts-rescan-mcp-actions", id),
  setScriptLayoutRole: (id: string, role: string | null) => ipcRenderer.invoke("scripts-set-layout-role", id, role),
  getScriptOutput: (id: string) => ipcRenderer.invoke("scripts-get-output", id),
  pickScriptFile: () => ipcRenderer.invoke("scripts-pick-file"),

  // Layout slots
  listLayoutSlots: () => ipcRenderer.invoke("layouts-list"),
  addLayoutSlot: (slot: unknown) => ipcRenderer.invoke("layouts-add", slot),
  updateLayoutSlot: (id: string, updates: unknown) => ipcRenderer.invoke("layouts-update", id, updates),
  removeLayoutSlot: (id: string) => ipcRenderer.invoke("layouts-remove", id),
  applyLayoutSlot: (id: string) => ipcRenderer.invoke("layouts-apply", id),
  getLayoutScriptPath: () => ipcRenderer.invoke("layouts-get-script-path"),
  setLayoutScriptPath: (path: string) => ipcRenderer.invoke("layouts-set-script-path", path),

  // Script event listeners (streaming from main process)
  onScriptOutput: (callback: (data: unknown) => void) => {
    ipcRenderer.on("script-output", (_event, data) => callback(data));
  },
  onScriptStatusChanged: (callback: (data: unknown) => void) => {
    ipcRenderer.on("script-status-changed", (_event, data) => callback(data));
  },
  removeScriptListeners: () => {
    ipcRenderer.removeAllListeners("script-output");
    ipcRenderer.removeAllListeners("script-status-changed");
  },

  // Portainer proxy (bypasses renderer self-signed cert restrictions) & optional auto-login
  portainerFetch: (method: string, url: string, body?: string) =>
    ipcRenderer.invoke("portainer-fetch", method, url, body),
  portainerGetAuthStatus: () => ipcRenderer.invoke("portainer-get-auth-status"),
  portainerSaveAuth: (args: { username: string; password?: string; autoLogin: boolean }) =>
    ipcRenderer.invoke("portainer-save-auth", args),
  portainerClearAuth: () => ipcRenderer.invoke("portainer-clear-auth"),
  portainerAutoLoginWebview: (webContentsId: number) =>
    ipcRenderer.invoke("portainer-auto-login-webview", webContentsId),

  // KDE Activities & Activities Presets
  listActivities: () => ipcRenderer.invoke("activities-list"),
  ensureActivity: (name: string) => ipcRenderer.invoke("activities-ensure", name),
  switchActivity: (activity: string) => ipcRenderer.invoke("activities-switch", activity),
  listActivityPresets: () => ipcRenderer.invoke("activity-presets-list"),
  saveActivityPreset: (args: {
    name: string;
    activity?: string;
    includeApps?: boolean;
    skipAutostart?: boolean;
    loadOnStartup?: boolean;
  }) => ipcRenderer.invoke("activity-presets-save", args),
  loadActivityPreset: (args: { name: string; targetActivity?: string; skipAutostart?: boolean }) =>
    ipcRenderer.invoke("activity-presets-load", args),
  deleteActivityPreset: (name: string) => ipcRenderer.invoke("activity-presets-delete", name),
  setPresetLoadOnStartup: (name: string, loadOnStartup: boolean) =>
    ipcRenderer.invoke("activity-presets-set-startup", name, loadOnStartup),
  setPresetWindowEnabled: (name: string, windowId: string, enabled: boolean) =>
    ipcRenderer.invoke("activity-presets-set-window-enabled", name, windowId, enabled),
  setRestorePresetsOnStartup: (enabled: boolean) =>
    ipcRenderer.invoke("activity-presets-set-global-startup", enabled),
  restoreStartupPresetsNow: () => ipcRenderer.invoke("activity-presets-restore-now"),
  onLastSessionUpdated: (callback: (summary: unknown) => void) => {
    ipcRenderer.on("last-session-updated", (_event, summary) => callback(summary));
  },
  removeLastSessionListener: () => {
    ipcRenderer.removeAllListeners("last-session-updated");
  },
  setActiveTabState: (tab: string) => ipcRenderer.invoke("app-set-active-tab", tab),
  getInitialTab: () => ipcRenderer.invoke("app-get-initial-tab"),

  // Llama.cpp preset management + server control
  llamaListPresets: () => ipcRenderer.invoke("llama-list-presets"),
  llamaLoadPreset: (name: string) => ipcRenderer.invoke("llama-load-preset", name),
  llamaSavePreset: (name: string, data: unknown) => ipcRenderer.invoke("llama-save-preset", name, data),
  llamaDeletePreset: (name: string) => ipcRenderer.invoke("llama-delete-preset", name),
  llamaStart: (presetName: string) => ipcRenderer.invoke("llama-start", presetName),
  llamaStop: () => ipcRenderer.invoke("llama-stop"),
  llamaStopPreset: (presetName: string) => ipcRenderer.invoke("llama-stop-preset", presetName),
  llamaStatus: () => ipcRenderer.invoke("llama-status"),
  llamaGetBinaryPath: () => ipcRenderer.invoke("llama-get-binary-path"),
  llamaSetBinaryPath: (path: string) => ipcRenderer.invoke("llama-set-binary-path", path),
  llamaGetAutostart: () => ipcRenderer.invoke("llama-get-autostart"),
  llamaSetAutostart: (presetName: string, enabled: boolean) => ipcRenderer.invoke("llama-set-autostart", presetName, enabled),

  // Graphiti MCP control
  graphitiStart: () => ipcRenderer.invoke("graphiti-start"),
  graphitiStop: () => ipcRenderer.invoke("graphiti-stop"),
  graphitiStatus: () => ipcRenderer.invoke("graphiti-status"),
  setGraphitiComposeDir: (dir: string) => ipcRenderer.invoke("graphiti-set-compose-dir", dir),

  // Claude Code account, 5-hour usage and the usage throttle
  getClaudeUsage: () => ipcRenderer.invoke("claude-usage-get"),
  refreshClaudeUsage: () => ipcRenderer.invoke("claude-usage-refresh"),
  setClaudeUsageViewing: (viewing: boolean) => ipcRenderer.invoke("claude-usage-viewing", viewing),
  setUsageThrottle: (patch: unknown) => ipcRenderer.invoke("claude-usage-set-throttle", patch),
  onClaudeUsageUpdated: (callback: (state: unknown) => void) => {
    ipcRenderer.on("claude-usage-updated", (_event, state) => callback(state));
  },
  removeClaudeUsageListeners: () => {
    ipcRenderer.removeAllListeners("claude-usage-updated");
  },

  // Antigravity & Codex accounts, usage and throttles
  getAntigravityUsage: () => ipcRenderer.invoke("antigravity-usage-get"),
  refreshAntigravityUsage: () => ipcRenderer.invoke("antigravity-usage-refresh"),
  setAntigravityThrottle: (patch: unknown) => ipcRenderer.invoke("antigravity-usage-set-throttle", patch),
  onAntigravityUsageUpdated: (callback: (state: unknown) => void) => {
    ipcRenderer.on("antigravity-usage-updated", (_event, state) => callback(state));
  },
  getCodexUsage: () => ipcRenderer.invoke("codex-usage-get"),
  refreshCodexUsage: () => ipcRenderer.invoke("codex-usage-refresh"),
  setCodexThrottle: (patch: unknown) => ipcRenderer.invoke("codex-usage-set-throttle", patch),
  onCodexUsageUpdated: (callback: (state: unknown) => void) => {
    ipcRenderer.on("codex-usage-updated", (_event, state) => callback(state));
  },
  setAgentAccountsViewing: (viewing: boolean) => ipcRenderer.invoke("agent-accounts-set-viewing", viewing),
  removeAgentAccountListeners: () => {
    ipcRenderer.removeAllListeners("antigravity-usage-updated");
    ipcRenderer.removeAllListeners("codex-usage-updated");
  },

  // Generic MCP tool runner (for save/load task presets, etc.)
  runMcpTool: (toolName: string, args?: Record<string, unknown>) =>
    ipcRenderer.invoke("run-mcp-tool", toolName, args || {}),

  // File or folder chooser; resolves to the chosen path, or null when cancelled.
  pickPath: (opts?: {
    directory?: boolean;
    filters?: Array<{ name: string; extensions: string[] }>;
    defaultPath?: string;
    title?: string;
  }) => ipcRenderer.invoke("pick-path", opts ?? {}),

  openPath: (path: string) => ipcRenderer.invoke("open-path", path),
  openExternal: (url: string) => ipcRenderer.send("open-external", url),
});
