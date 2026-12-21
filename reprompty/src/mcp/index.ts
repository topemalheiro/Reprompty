import { spawn } from "node:child_process";
import {
  connectionManager,
  type ConnectionType,
  type ConnectionConfig,
  type VSCodeWindowConfig,
} from "../core/connection-manager.js";
import { getOrCreateIpcClient } from "../core/ipc-client.js";
import { scriptManager } from "../core/script-manager.js";
import {
  layoutManager,
  type LayoutTarget,
} from "../core/layout-manager.js";
import {
  resolveSpawnTargetDesktop,
  spawnTargetManager,
} from "../core/spawn-target-manager.js";
import {
  createVirtualDesktop,
  deriveVirtualDesktopName,
  ensureVirtualDesktop,
  listVirtualDesktops,
  makeUniqueVirtualDesktopName,
  moveWindowToVirtualDesktop,
  renameVirtualDesktop,
  switchToVirtualDesktop,
  type VirtualDesktopInfo,
} from "../core/virtual-desktop-manager.js";
import {
  spawnWindow,
  detectWindows,
  detectAllWindows,
  getCdpPort,
  getWorkspacePathFromPid,
  type DetectedWindow,
} from "../platform/index.js";
import {
  sendViaAgentCdp,
  isCdpAvailable,
  listClaudeSessions,
  selectClaudeSession,
} from "../core/cdp-client.js";
import { getClaudeModels } from "../core/claude-code.js";
import { EFFORT_LEVELS, resolveModelChoice } from "../core/claude-models.js";
import { describePanelState, readClaudePanelModel, setClaudePanelModel } from "../core/claude-panel-model.js";
import { CDP_PORT_OFF } from "../core/vscode-paths.js";
import {
  buildSpawnTitleHints,
  findNewWindowCandidates,
  selectUniqueWindowByTitle,
} from "./window-targeting.js";
import {
  saveTaskPreset,
  loadTaskPreset,
  listTaskPresets,
  deleteTaskPreset,
} from "../core/task-preset-manager.js";
import {
  ensureActivity,
  isActivitiesSupported,
  listActivities,
  moveKwinWindow,
  removeActivity,
  renameActivity,
} from "../core/activity-manager.js";
import {
  deleteActivityPreset,
  listActivityPresets,
  loadActivityPreset,
  saveActivityPreset,
  setPresetLoadOnStartup,
} from "../core/activity-preset-manager.js";
import { readSettings, writeSettings } from "../core/settings.js";

export interface MCPTool {
  name: string;
  description: string;
  inputSchema: object;
}

export interface MCPResource {
  uri: string;
  name: string;
  description: string;
}

type ToolResult = { content: Array<{ type: string; text: string }>; isError?: boolean };

type ResolvedSpawnInput =
  | {
      folderPath: string;
      windowName?: string;
      explicitDesktop?: string;
      defaultDesktop?: string;
      activity?: string;
      createDesktop: boolean;
      activateDesktop: boolean;
      label: string;
      targetLabel?: string;
    }
  | { error: string };

const BUILT_IN_TOOLS: MCPTool[] = [
  {
    name: "spawn_window",
    description: "Spawn a new VS Code window using a saved target alias or a raw project folder",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Saved spawn target alias" },
        folderPath: { type: "string", description: "Path to the project folder" },
        windowName: { type: "string", description: "Optional name for the window" },
        desktop: {
          type: "string",
          description:
            "Optional virtual desktop name to use or auto-create for this spawn",
        },
        activity: {
          type: "string",
          description:
            "Optional KDE Activity name or UUID to place the spawned window in (created if missing, without switching)",
        },
        createDesktop: {
          type: "boolean",
          description:
            "Optional: create a fresh desktop for this spawn when no explicit desktop name is supplied",
        },
        activateDesktop: {
          type: "boolean",
          description:
            "Optional: switch to the target desktop before spawning. Defaults to false.",
        },
      },
    },
  },
  {
    name: "list_spawn_targets",
    description: "List all saved spawn target aliases for opening VS Code windows",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_virtual_desktops",
    description: "List all available Windows virtual desktops and indicate which one is current",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "ensure_virtual_desktop",
    description:
      "Ensure a Windows virtual desktop exists by exact name without switching to it",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Exact desktop name to ensure exists",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "rename_virtual_desktop",
    description:
      "Rename an existing Windows virtual desktop by exact name without switching desktops",
    inputSchema: {
      type: "object",
      properties: {
        currentName: {
          type: "string",
          description: "Current exact desktop name",
        },
        newName: {
          type: "string",
          description: "New exact desktop name",
        },
      },
      required: ["currentName", "newName"],
    },
  },
  {
    name: "send_prompt",
    description: "Send a prompt to a specific connection (appears in chat without focusing window)",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "ID of the connection to send to" },
        prompt: { type: "string", description: "The prompt to send" },
        session: {
          type: "string",
          description:
            "Claude Code only: switch the panel to this session from its Session history before sending. A session ID, or its name (or a unique part of it) as shown in the history list. See list_claude_sessions.",
        },
        waitForResponse: {
          type: "boolean",
          description: "Wait for response (not implemented yet)",
        },
        timeout: { type: "number", description: "Timeout in milliseconds" },
      },
      required: ["connectionId", "prompt"],
    },
  },
  {
    name: "add_connection",
    description: "Add a new connection to the connection pool",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["vscode-window", "vscode-cli", "http-api", "websocket"],
          description: "Type of connection",
        },
        name: { type: "string", description: "Name for this connection" },
        config: {
          type: "object",
          description: "Connection configuration",
          properties: {
            socketPath: { type: "string", description: "IPC socket path" },
            windowTitle: { type: "string", description: "Window title to find" },
            method: {
              type: "string",
              enum: ["foreground", "background"],
              description: "Send method",
            },
            folderPath: { type: "string", description: "Folder path for CLI" },
            url: { type: "string", description: "URL for HTTP/WebSocket" },
          },
        },
      },
      required: ["type", "name", "config"],
    },
  },
  {
    name: "list_connections",
    description: "List all available connections",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "remove_connection",
    description: "Remove a connection from the pool",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "ID of the connection to remove" },
      },
      required: ["connectionId"],
    },
  },
  {
    name: "daisy_chain",
    description: "Chain multiple prompts across connections",
    inputSchema: {
      type: "object",
      properties: {
        prompts: {
          type: "array",
          items: {
            type: "object",
            properties: {
              connectionId: { type: "string" },
              prompt: { type: "string" },
              session: {
                type: "string",
                description: "Claude Code only: session ID or name to switch to before this prompt",
              },
            },
            required: ["connectionId", "prompt"],
          },
        },
        continueOnError: { type: "boolean" },
      },
      required: ["prompts"],
    },
  },
  {
    name: "list_scripts",
    description: "List all registered scripts with their current status",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "run_script",
    description: "Run a registered script by name or ID",
    inputSchema: {
      type: "object",
      properties: {
        scriptId: { type: "string", description: "Script ID or name" },
      },
      required: ["scriptId"],
    },
  },
  {
    name: "stop_script",
    description: "Stop a running script by name or ID",
    inputSchema: {
      type: "object",
      properties: {
        scriptId: { type: "string", description: "Script ID or name" },
      },
      required: ["scriptId"],
    },
  },
  {
    name: "apply_layout",
    description: "Apply a layout slot to position or resize the active VS Code window",
    inputSchema: {
      type: "object",
      properties: {
        slot: {
          type: "string",
          description: "Slot letter (A, B) or slot name (for example 'Dual Bottom')",
        },
        windowTitle: {
          type: "string",
          description: "Optional: target a specific window by title",
        },
        windowHandle: {
          type: ["number", "string"],
          description: "Optional: exact window handle to target. On Linux/Wayland this can be a kdotool UUID handle like {a1b2c3d4-...}. Preferred over windowTitle.",
        },
      },
      required: ["slot"],
    },
  },
  {
    name: "list_layout_slots",
    description: "List all available layout slots with their configurations",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "spawn_and_layout",
    description: "Spawn a new VS Code window from a target or folder path and apply a layout slot",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Saved spawn target alias" },
        folderPath: { type: "string", description: "Path to the project folder" },
        windowName: { type: "string", description: "Optional name for the window" },
        desktop: {
          type: "string",
          description:
            "Optional virtual desktop name to use or auto-create for this spawn",
        },
        activity: {
          type: "string",
          description:
            "Optional KDE Activity name or UUID to place the spawned window in (created if missing, without switching)",
        },
        createDesktop: {
          type: "boolean",
          description:
            "Optional: create a fresh desktop for this spawn when no explicit desktop name is supplied",
        },
        activateDesktop: {
          type: "boolean",
          description:
            "Optional: switch to the target desktop before spawning. Defaults to false.",
        },
        slot: {
          type: "string",
          description: "Layout slot letter (A, B) or name to apply after spawning",
        },
      },
      required: ["slot"],
    },
  },
  {
    name: "detect_windows",
    description: "Auto-detect all VS Code: and Kilo Code: windows with their PIDs and capabilities",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "detect_all_windows",
    description: "Detect ALL visible windows on the desktop (browsers, terminals, editors, etc.)",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "check_cdp",
    description: "Check if Chrome DevTools Protocol is available for background sending",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "list_claude_sessions",
    description:
      "List the sessions in a Claude Code window's Session history (Local tab): session ID, name, relative time, and which one is active. Use before send_prompt with a session.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "Connection whose window to read (ID or name)" },
        windowTitle: {
          type: "string",
          description: "Window title to match instead of a connection",
        },
        query: {
          type: "string",
          description: "Filter with the history's own search box (finds sessions outside the initial list)",
        },
      },
    },
  },
  {
    name: "select_claude_session",
    description:
      "Switch a Claude Code window's panel to a session from its Session history without sending anything.",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "string",
          description: "Session ID, or its name (or a unique part of it) as shown in the history list",
        },
        connectionId: { type: "string", description: "Connection whose window to use (ID or name)" },
        windowTitle: {
          type: "string",
          description: "Window title to match instead of a connection",
        },
      },
      required: ["session"],
    },
  },
  {
    name: "list_claude_models",
    description:
      "List the models Claude Code offers this login, read from Claude Code itself (never a fixed list), with the effort levels each one supports. With a window, also shows the model and effort its Claude Code panel uses now.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string", description: "Connection whose panel to read too (ID or name)" },
        windowTitle: {
          type: "string",
          description: "Window title to match instead of a connection",
        },
      },
    },
  },
  {
    name: "set_claude_model",
    description:
      "Switch a Claude Code panel to another model, and optionally another reasoning effort, through the panel's own model picker. Works while the agent is mid-turn. A few seconds later it checks that the switch held and applies it again if the panel went back. The picker also saves the model as Claude Code's default for new sessions.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description: "A model from list_claude_models: its value (sonnet, opus, claude-opus-4-6) or its name (Sonnet 5.5)",
        },
        effort: { type: "string", description: "low, medium, high, xhigh or max (optional)" },
        connectionId: { type: "string", description: "Connection whose window to use (ID or name)" },
        windowTitle: {
          type: "string",
          description: "Window title to match instead of a connection",
        },
      },
      required: ["model"],
    },
  },
  {
    name: "set_claude_effort",
    description:
      "Set a Claude Code panel's reasoning effort through its model picker, with the same check and retry as set_claude_model.",
    inputSchema: {
      type: "object",
      properties: {
        effort: { type: "string", description: "low, medium, high, xhigh or max" },
        connectionId: { type: "string", description: "Connection whose window to use (ID or name)" },
        windowTitle: {
          type: "string",
          description: "Window title to match instead of a connection",
        },
      },
      required: ["effort"],
    },
  },
  {
    name: "save_task_preset",
    description: "Save the current virtual desktop and VS Code: window layout as a named task preset",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Unique name for the preset (e.g., 'Coding', 'Docs')",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "load_task_preset",
    description: "Restore a saved task preset: recreate virtual desktops and spawn VS Code: windows",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the preset to restore",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_task_presets",
    description: "List all saved task preset names",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "delete_task_preset",
    description: "Delete a saved task preset by name",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the preset to delete",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_activities",
    description: "List KDE Plasma Activities (id, name, description, icon, state, isCurrent)",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "ensure_activity",
    description:
      "Ensure a KDE Plasma Activity exists by name without switching to it. Clones Base wallpaper and desktop layout when supported.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Activity name" },
        cloneBase: {
          type: "boolean",
          description: "Clone Base wallpaper and desktop layout when creating (default true)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "rename_activity",
    description: "Rename an existing KDE Plasma Activity by name or UUID without switching",
    inputSchema: {
      type: "object",
      properties: {
        activity: { type: "string", description: "Current Activity name or UUID" },
        newName: { type: "string", description: "New Activity name" },
      },
      required: ["activity", "newName"],
    },
  },
  {
    name: "remove_activity",
    description: "Remove a KDE Plasma Activity by name or UUID (refuses removing the last remaining activity)",
    inputSchema: {
      type: "object",
      properties: {
        activity: { type: "string", description: "Activity name or UUID to remove" },
      },
      required: ["activity"],
    },
  },
  {
    name: "move_window_to_activity",
    description:
      "Move a window to a KDE Plasma Activity (and optionally a virtual desktop) without switching the user's Activity or desktop",
    inputSchema: {
      type: "object",
      properties: {
        windowHandle: {
          type: "string",
          description: "KWin / kdotool window UUID handle ({...}) from detect_windows or detect_all_windows",
        },
        windowTitle: {
          type: "string",
          description: "Window title substring if windowHandle is not given",
        },
        activity: { type: "string", description: "Target Activity name or UUID (created if missing)" },
        desktop: { type: "string", description: "Optional virtual desktop name" },
        desktopId: { type: "string", description: "Optional virtual desktop UUID" },
      },
      required: ["activity"],
    },
  },
  {
    name: "save_activity_preset",
    description:
      "Save a granular Activity preset (VS Code windows, optional non-editor apps such as browsers, geometries, side panel width, virtual desktops, and KDE Activity)",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Preset name" },
        activity: {
          type: "string",
          description: "Optional KDE Activity name or UUID to snapshot (omit or 'all' for all Activities)",
        },
        includeApps: {
          type: "boolean",
          description: "Include non-editor windows such as browsers (default true)",
        },
        skipAutostart: {
          type: "boolean",
          description: "Mark autostart apps as skipped so reboot restore doesn't double-launch them (default true)",
        },
        loadOnStartup: {
          type: "boolean",
          description: "Restore this preset automatically when Reprompty starts",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "load_activity_preset",
    description:
      "Restore a saved Activity preset: ensure Activities and desktops, spawn missing VS Code and non-autostart app windows, and snap them back to their saved Activity, desktop, geometry, and side panel width",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Preset name to load" },
        targetActivity: {
          type: "string",
          description: "Optional Activity name or UUID to load all windows from this preset into (merge across Activities)",
        },
        skipAutostart: {
          type: "boolean",
          description: "Skip apps detected in autostart (default true)",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_activity_presets",
    description: "List all saved Activities Presets with Activity scope, startup flag, and window counts",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "delete_activity_preset",
    description: "Delete a saved Activity preset by name",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Preset name to delete" },
      },
      required: ["name"],
    },
  },
  {
    name: "set_activity_preset_startup",
    description:
      "Enable or disable loadOnStartup for a specific Activity preset, and/or toggle global restorePresetsOnStartup",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Preset name to update (optional when only toggling global)" },
        loadOnStartup: { type: "boolean", description: "Whether this preset restores on startup" },
        restorePresetsOnStartup: {
          type: "boolean",
          description: "Global switch: restore enabled presets when Reprompty starts after reboot",
        },
      },
    },
  },
  {
    name: "duplicate_workspace_in_new_window",
    description:
      "Duplicate the current workspace as a new VS Code: window. Optionally apply a layout slot to the newly created window.",
    inputSchema: {
      type: "object",
      properties: {
        windowTitle: {
          type: "string",
          description: "Window title substring to identify the target VS Code: window",
        },
        folderPath: {
          type: "string",
          description: "Folder path substring to identify the target VS Code: window",
        },
        slot: {
          type: "string",
          description: "Optional layout slot to apply to the new window (e.g. 'A', 'B', or slot name)",
        },
      },
    },
  },
];

function textResult(text: string, isError = false): ToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

function getGeneratedTools(): MCPTool[] {
  return scriptManager.listGeneratedMcpTools().map((registration) => ({
    name: registration.action.toolName,
    description:
      registration.action.description ||
      `Run ${registration.action.label} from ${registration.scriptName}`,
    inputSchema: {
      type: "object",
      properties: {},
    },
  }));
}

export function getTools(): MCPTool[] {
  return [...BUILT_IN_TOOLS, ...getGeneratedTools()];
}

function parseBooleanArg(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) {
      return true;
    }
  }

  return false;
}

function resolveSpawnInput(args: Record<string, unknown>): ResolvedSpawnInput {
  const target = typeof args.target === "string" ? args.target.trim() : "";
  const explicitFolderPath =
    typeof args.folderPath === "string" ? args.folderPath.trim() : "";
  const explicitWindowName =
    typeof args.windowName === "string" ? args.windowName.trim() : "";
  const explicitDesktop =
    typeof args.desktop === "string" ? args.desktop.trim() : "";
  const explicitActivity =
    typeof args.activity === "string" ? args.activity.trim() : "";
  const createDesktop = parseBooleanArg(args.createDesktop);
  const activateDesktop = parseBooleanArg(args.activateDesktop);

  if (target) {
    const savedTarget = spawnTargetManager.getTarget(target);
    if (!savedTarget) {
      return { error: `Spawn target "${target}" not found` };
    }
    return {
      folderPath: savedTarget.folderPath,
      windowName: explicitWindowName || savedTarget.windowName,
      explicitDesktop: explicitDesktop || undefined,
      defaultDesktop: resolveSpawnTargetDesktop(undefined, savedTarget.desktop),
      activity: explicitActivity || undefined,
      createDesktop,
      activateDesktop,
      label: `${savedTarget.label} (${savedTarget.id})`,
      targetLabel: savedTarget.label,
    };
  }

  if (!explicitFolderPath) {
    return { error: 'Provide either "target" or "folderPath"' };
  }

  return {
    folderPath: explicitFolderPath,
    windowName: explicitWindowName || undefined,
    explicitDesktop: explicitDesktop || undefined,
    defaultDesktop: undefined,
    activity: explicitActivity || undefined,
    createDesktop,
    activateDesktop,
    label: explicitFolderPath,
  };
}

function resolveLayoutSlot(slotKey: string) {
  return (
    layoutManager.getSlotByLetter(slotKey) ??
    layoutManager
      .listSlots()
      .find((slot) => slot.name.toLowerCase() === slotKey.toLowerCase())
  );
}

function parseWindowHandle(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return undefined;
}

function parseKdotoolHandle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  // kdotool handles are UUIDs wrapped in braces, e.g. {a1b2c3d4-...}
  if (/^\{[0-9a-fA-F-]{36}\}$/.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

/** The window a Claude Code panel tool works on: a connection's window, or windowTitle. */
function resolvePanelWindow(args: Record<string, unknown>): { windowTitle?: string } | { error: string } {
  const connectionId = typeof args.connectionId === "string" ? args.connectionId.trim() : "";
  if (connectionId) {
    const connection = connectionManager.getConnection(connectionId) || connectionManager.getConnectionByName(connectionId);
    if (!connection) return { error: `Error: Connection "${connectionId}" not found` };
    return { windowTitle: (connection.config as VSCodeWindowConfig).windowTitle };
  }
  const windowTitle = typeof args.windowTitle === "string" ? args.windowTitle.trim() : "";
  return windowTitle ? { windowTitle } : {};
}

function resolveLayoutTarget(
  args: Record<string, unknown>
): Promise<LayoutTarget & { reason?: string }> {
  return new Promise(async (resolve) => {
    const windowTitle =
      typeof args.windowTitle === "string" ? args.windowTitle.trim() || undefined : undefined;
    const numericHandle = parseWindowHandle(args.windowHandle);
    const kdotoolHandle = parseKdotoolHandle(args.windowHandle);

    // Direct kdotool UUID handle provided
    if (kdotoolHandle) {
      resolve({ kdotoolHandle, reason: "explicit kdotool handle" });
      return;
    }

    // Direct numeric handle (PID on Linux) provided
    if (numericHandle) {
      resolve({ windowHandle: numericHandle, reason: "explicit numeric handle" });
      return;
    }

    // We need to detect windows to resolve by title or to find the active one
    const windows = await detectWindows();

    if (windowTitle) {
      const match = windows.find((w) => w.title.includes(windowTitle));
      if (match?.kdotoolHandle) {
        resolve({
          kdotoolHandle: match.kdotoolHandle,
          windowTitle: match.title,
          reason: `matched title "${windowTitle}"`,
        });
        return;
      }
      // Fall back to passing the title if no kdotool handle is available
      resolve({ windowTitle, reason: `title provided but no kdotool handle found` });
      return;
    }

    // No target specified: try to find the active VS Code: window
    if (windows.length > 0) {
      // Prefer the window on the current desktop if we can tell
      const currentDesktopWindow = windows.find((w) => w.isCurrentDesktop);
      const chosen = currentDesktopWindow ?? windows[0];
      if (chosen?.kdotoolHandle) {
        resolve({
          kdotoolHandle: chosen.kdotoolHandle,
          windowTitle: chosen.title,
          reason: currentDesktopWindow
            ? "active/current desktop window"
            : "first detected window (no active match)",
        });
        return;
      }
    }

    resolve({ reason: "no target specified and no VS Code: windows detected" });
  });
}

function formatWindowSummary(window: DetectedWindow): string {
  return `${window.handle}:${window.pid}:${window.title}`;
}

function logToolEvent(message: string, details?: unknown): void {
  // stderr, never stdout: on stdio transport stdout carries JSON-RPC frames only,
  // and this fires on every tool call.
  if (details === undefined) {
    console.error(`[Reprompty MCP] ${message}`);
    return;
  }

  console.error(
    `[Reprompty MCP] ${message} ${JSON.stringify(details)}`
  );
}

function resolveRequestedDesktopName(
  resolved: Exclude<ResolvedSpawnInput, { error: string }>
): string | undefined {
  const explicitDesktop = resolved.explicitDesktop?.trim();
  if (explicitDesktop) {
    return explicitDesktop;
  }

  if (resolved.createDesktop) {
    return undefined;
  }

  return resolved.defaultDesktop?.trim() || undefined;
}

function formatVirtualDesktopSummary(
  desktop: VirtualDesktopInfo | undefined,
  fallbackName?: string
): string | undefined {
  return desktop?.name || fallbackName;
}

export function resolveDesktopActivationMode(
  desktop: string | undefined,
  activateDesktop: boolean
): "none" | "switch-before-spawn" | "move-after-spawn" {
  if (!desktop) {
    return "none";
  }

  return activateDesktop ? "switch-before-spawn" : "move-after-spawn";
}

async function prepareSpawnDesktop(
  resolved: Exclude<ResolvedSpawnInput, { error: string }>
): Promise<
  | {
      success: true;
      desktop?: string;
      desktopInfo?: VirtualDesktopInfo;
      createdDesktop: boolean;
      desktopMode:
        | "current"
        | "explicit"
        | "target-default"
        | "created-explicit"
        | "created-target-default"
        | "created-derived";
      requestedDesktop?: string;
      derivedDesktopBaseName?: string;
    }
  | { success: false; error: string }
> {
  const explicitDesktop = resolved.explicitDesktop?.trim() || undefined;
  const defaultDesktop = resolved.defaultDesktop?.trim() || undefined;

  if (explicitDesktop) {
    const ensuredDesktop = await ensureVirtualDesktop(explicitDesktop);
    if (!ensuredDesktop.success) {
      return {
        success: false,
        error:
          ensuredDesktop.error ||
          `Failed to ensure virtual desktop "${explicitDesktop}"`,
      };
    }

    return {
      success: true,
      desktop: formatVirtualDesktopSummary(ensuredDesktop.desktop, explicitDesktop),
      desktopInfo: ensuredDesktop.desktop,
      createdDesktop: ensuredDesktop.created,
      desktopMode: ensuredDesktop.created ? "created-explicit" : "explicit",
      requestedDesktop: explicitDesktop,
    };
  }

  if (resolved.createDesktop) {
    const desktops = await listVirtualDesktops();
    const derivedDesktopBaseName = deriveVirtualDesktopName(
      resolved.targetLabel,
      resolved.folderPath
    );
    if (!derivedDesktopBaseName) {
      return {
        success: false,
        error:
          "Could not derive a desktop name from the target label or folder path",
      };
    }

    const freshDesktopName = makeUniqueVirtualDesktopName(
      desktops,
      derivedDesktopBaseName
    );
    const createdDesktop = await createVirtualDesktop(freshDesktopName);
    if (!createdDesktop.success) {
      return {
        success: false,
        error:
          createdDesktop.error ||
          `Failed to create virtual desktop "${freshDesktopName}"`,
      };
    }

    return {
      success: true,
      desktop: formatVirtualDesktopSummary(createdDesktop.desktop, freshDesktopName),
      desktopInfo: createdDesktop.desktop,
      createdDesktop: true,
      desktopMode: "created-derived",
      requestedDesktop: freshDesktopName,
      derivedDesktopBaseName,
    };
  }

  if (defaultDesktop) {
    const ensuredDesktop = await ensureVirtualDesktop(defaultDesktop);
    if (!ensuredDesktop.success) {
      return {
        success: false,
        error:
          ensuredDesktop.error ||
          `Failed to ensure virtual desktop "${defaultDesktop}"`,
      };
    }

    return {
      success: true,
      desktop: formatVirtualDesktopSummary(ensuredDesktop.desktop, defaultDesktop),
      desktopInfo: ensuredDesktop.desktop,
      createdDesktop: ensuredDesktop.created,
      desktopMode: ensuredDesktop.created
        ? "created-target-default"
        : "target-default",
      requestedDesktop: defaultDesktop,
    };
  }

  return {
    success: true,
    createdDesktop: false,
    desktopMode: "current",
  };
}

async function waitForSpawnedWindow(
  baselineWindows: DetectedWindow[],
  titleHints: string[],
  timeoutMs = 15000,
  pollIntervalMs = 500
): Promise<{
  matchedWindow: DetectedWindow | null;
  finalWindows: DetectedWindow[];
  newCandidates: DetectedWindow[];
  reason: string;
}> {
  const startedAt = Date.now();
  let finalWindows = baselineWindows;
  let newCandidates: DetectedWindow[] = [];
  let lastReason = "no new window handles detected after spawn";

  while (Date.now() - startedAt < timeoutMs) {
    finalWindows = await detectWindows();
    newCandidates = findNewWindowCandidates(baselineWindows, finalWindows);

    if (newCandidates.length === 1) {
      return {
        matchedWindow: newCandidates[0],
        finalWindows,
        newCandidates,
        reason: "matched a unique new window handle",
      };
    }

    if (newCandidates.length > 1) {
      const narrowed = selectUniqueWindowByTitle(newCandidates, titleHints);
      if (narrowed.match) {
        return {
          matchedWindow: narrowed.match,
          finalWindows,
          newCandidates,
          reason: `${narrowed.reason} among newly detected windows`,
        };
      }

      lastReason = `${narrowed.reason}; new candidates=${newCandidates
        .map(formatWindowSummary)
        .join(" | ")}`;
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  const fallback = selectUniqueWindowByTitle(finalWindows, titleHints);
  if (fallback.match) {
    return {
      matchedWindow: fallback.match,
      finalWindows,
      newCandidates,
      reason: `${fallback.reason} after timeout`,
    };
  }

  return {
    matchedWindow: null,
    finalWindows,
    newCandidates,
    reason: `${lastReason}; ${fallback.reason}`,
  };
}

async function executeSpawnWorkflow(
  resolved: Exclude<ResolvedSpawnInput, { error: string }>,
  options: {
    slot?: NonNullable<ReturnType<typeof resolveLayoutSlot>>;
    requestedTarget?: string | null;
  } = {}
): Promise<Record<string, unknown>> {
  const requestedDesktop = resolveRequestedDesktopName(resolved) ?? null;
  const desktopResolution = await prepareSpawnDesktop(resolved);
  if (!desktopResolution.success) {
    return {
      success: false,
      stage: "resolve_desktop",
      requestedFolderPath: resolved.folderPath,
      requestedWindowName: resolved.windowName ?? null,
      requestedDesktop,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      spawnTargetLabel: resolved.label,
      slot: options.slot
        ? { id: options.slot.id, letter: options.slot.letter, name: options.slot.name }
        : null,
      error: desktopResolution.error,
    };
  }

  const desktopActivationMode = resolveDesktopActivationMode(
    desktopResolution.desktop,
    resolved.activateDesktop
  );

  logToolEvent("spawn workflow desktop resolution", {
    requestedTarget: options.requestedTarget ?? null,
    requestedFolderPath: resolved.folderPath,
    requestedWindowName: resolved.windowName ?? null,
    requestedDesktop,
    createDesktop: resolved.createDesktop,
    activateDesktop: resolved.activateDesktop,
    desktopMode: desktopResolution.desktopMode,
    desktopActivationMode,
    effectiveDesktop: desktopResolution.desktop ?? null,
    createdDesktop: desktopResolution.createdDesktop,
  });

  if (
    desktopActivationMode === "switch-before-spawn" &&
    desktopResolution.desktop
  ) {
    const desktopResult = await switchToVirtualDesktop(desktopResolution.desktop);
    logToolEvent("spawn workflow desktop switch", {
      requestedTarget: options.requestedTarget ?? null,
      requestedFolderPath: resolved.folderPath,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop,
      activateDesktop: resolved.activateDesktop,
      createDesktop: resolved.createDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      success: desktopResult.success,
      error: desktopResult.error,
    });

    if (!desktopResult.success) {
      return {
        success: false,
        stage: "switch_desktop",
        requestedFolderPath: resolved.folderPath,
        requestedWindowName: resolved.windowName ?? null,
        requestedDesktop,
        effectiveDesktop: desktopResolution.desktop,
        createDesktop: resolved.createDesktop,
        activateDesktop: resolved.activateDesktop,
        desktopMode: desktopResolution.desktopMode,
        desktopActivationMode,
        createdDesktop: desktopResolution.createdDesktop,
        spawnTargetLabel: resolved.label,
        slot: options.slot
          ? { id: options.slot.id, letter: options.slot.letter, name: options.slot.name }
          : null,
        error: desktopResult.error,
      };
    }
  }

  const baselineWindows = await detectWindows();
  const titleHints = buildSpawnTitleHints({
    folderPath: resolved.folderPath,
    windowName: resolved.windowName,
  });

  logToolEvent("spawn workflow baseline", {
    requestedTarget: options.requestedTarget ?? null,
    requestedFolderPath: resolved.folderPath,
    requestedWindowName: resolved.windowName ?? null,
    requestedDesktop,
    effectiveDesktop: desktopResolution.desktop ?? null,
    createDesktop: resolved.createDesktop,
    activateDesktop: resolved.activateDesktop,
    createdDesktop: desktopResolution.createdDesktop,
    desktopMode: desktopResolution.desktopMode,
    desktopActivationMode,
    slot: options.slot?.letter ?? null,
    slotName: options.slot?.name ?? null,
    titleHints,
    baselineHandles: baselineWindows.map(formatWindowSummary),
  });

  const spawnResult = await spawnWindow(resolved.folderPath, resolved.windowName);
  if (!spawnResult.success) {
    logToolEvent("spawn workflow spawn failed", {
      requestedTarget: options.requestedTarget ?? null,
      requestedFolderPath: resolved.folderPath,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop ?? null,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      slot: options.slot?.letter ?? null,
      message: spawnResult.message,
    });

    return {
      success: false,
      stage: "spawn",
      requestedFolderPath: resolved.folderPath,
      requestedWindowName: resolved.windowName ?? null,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop ?? null,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      spawnTargetLabel: resolved.label,
      slot: options.slot
        ? { id: options.slot.id, letter: options.slot.letter, name: options.slot.name }
        : null,
      error: spawnResult.message,
    };
  }

  const selection = await waitForSpawnedWindow(baselineWindows, titleHints);
  logToolEvent("spawn workflow window selection", {
    requestedTarget: options.requestedTarget ?? null,
    requestedFolderPath: resolved.folderPath,
    requestedDesktop,
    effectiveDesktop: desktopResolution.desktop ?? null,
    createDesktop: resolved.createDesktop,
    activateDesktop: resolved.activateDesktop,
    createdDesktop: desktopResolution.createdDesktop,
    desktopMode: desktopResolution.desktopMode,
    desktopActivationMode,
    slot: options.slot?.letter ?? null,
    reason: selection.reason,
    candidateHandles: selection.newCandidates.map(formatWindowSummary),
    finalHandles: selection.finalWindows.map(formatWindowSummary),
    matchedWindow: selection.matchedWindow
      ? formatWindowSummary(selection.matchedWindow)
      : null,
  });

  const requiresExactWindow =
    Boolean(options.slot) ||
    desktopActivationMode === "move-after-spawn" ||
    Boolean(resolved.activity);

  let matchedWindow = selection.matchedWindow;
  let finalWindows = selection.finalWindows;
  let moveResult:
    | Awaited<ReturnType<typeof moveWindowToVirtualDesktop>>
    | undefined;

  if (!matchedWindow && requiresExactWindow) {
    return {
      success: false,
      stage: "select_window",
      requestedFolderPath: resolved.folderPath,
      requestedWindowName: resolved.windowName ?? null,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop ?? null,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      spawnTargetLabel: resolved.label,
      slot: options.slot
        ? { id: options.slot.id, letter: options.slot.letter, name: options.slot.name }
        : null,
      titleHints,
      baselineHandles: baselineWindows.map(formatWindowSummary),
      candidateHandles: selection.newCandidates.map(formatWindowSummary),
      finalHandles: selection.finalWindows.map(formatWindowSummary),
      error: `Unable to isolate a unique spawned VS Code window: ${selection.reason}`,
    };
  }

  let layoutResult: Awaited<ReturnType<typeof layoutManager.applySlot>> | undefined;

  if (
    matchedWindow &&
    desktopActivationMode === "move-after-spawn" &&
    desktopResolution.desktop
  ) {
    // Lay out before the move: Wayland doesn't resize windows on hidden desktops.
    if (options.slot) {
      layoutResult = await layoutManager.applySlot(options.slot.id, {
        windowHandle: matchedWindow.handle,
        windowTitle: matchedWindow.title,
      });
    }

    moveResult = await moveWindowToVirtualDesktop(
      matchedWindow.kdotoolHandle || matchedWindow.handle,
      desktopResolution.desktop
    );

    logToolEvent("spawn workflow desktop move", {
      requestedTarget: options.requestedTarget ?? null,
      requestedFolderPath: resolved.folderPath,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop,
      activateDesktop: resolved.activateDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      matchedWindow: formatWindowSummary(matchedWindow),
      success: moveResult.success,
      error: moveResult.error,
      desktop: moveResult.desktop?.name ?? null,
      isCurrentDesktop: moveResult.isCurrentDesktop ?? null,
    });

    if (!moveResult.success) {
      return {
        success: false,
        stage: "move_window",
        requestedFolderPath: resolved.folderPath,
        requestedWindowName: resolved.windowName ?? null,
        requestedDesktop,
        effectiveDesktop: desktopResolution.desktop,
        createDesktop: resolved.createDesktop,
        activateDesktop: resolved.activateDesktop,
        createdDesktop: desktopResolution.createdDesktop,
        desktopMode: desktopResolution.desktopMode,
        desktopActivationMode,
        spawnTargetLabel: resolved.label,
        slot: options.slot
          ? { id: options.slot.id, letter: options.slot.letter, name: options.slot.name }
          : null,
        matchedWindow,
        error: moveResult.error,
      };
    }

    finalWindows = await detectWindows();
    matchedWindow =
      finalWindows.find((window) => window.handle === matchedWindow?.handle) ??
      matchedWindow;
  }

  if (matchedWindow && resolved.activity && isActivitiesSupported()) {
    const ensuredAct = ensureActivity(resolved.activity, { cloneBase: true });
    if (!ensuredAct.success || !ensuredAct.activity) {
      return {
        success: false,
        stage: "resolve_activity",
        requestedFolderPath: resolved.folderPath,
        requestedActivity: resolved.activity,
        error: ensuredAct.error || `Failed to ensure activity "${resolved.activity}"`,
      };
    }
    if (matchedWindow.kdotoolHandle) {
      const movedAct = moveKwinWindow(matchedWindow.kdotoolHandle, {
        activity: ensuredAct.activity.id,
      });
      if (!movedAct.success) {
        return {
          success: false,
          stage: "move_activity",
          requestedFolderPath: resolved.folderPath,
          requestedActivity: resolved.activity,
          error: movedAct.error || "Failed to move window to activity",
        };
      }
      finalWindows = await detectWindows({ force: true });
      matchedWindow =
        finalWindows.find((window) => window.kdotoolHandle === matchedWindow?.kdotoolHandle) ??
        matchedWindow;
    }
  }

  const summaryParts = [spawnResult.message];
  if (resolved.activity && matchedWindow) {
    summaryParts.push(`Placed window in activity ${resolved.activity}`);
  }
  if (
    desktopActivationMode === "switch-before-spawn" &&
    desktopResolution.desktop
  ) {
    summaryParts.push(`Activated desktop ${desktopResolution.desktop} before spawn`);
  }
  if (
    desktopActivationMode === "move-after-spawn" &&
    desktopResolution.desktop &&
    matchedWindow
  ) {
    summaryParts.push(
      `Moved window handle ${matchedWindow.handle} to desktop ${desktopResolution.desktop}`
    );
  }

  if (!options.slot) {
    return {
      success: true,
      message: summaryParts.join(". "),
      requestedFolderPath: resolved.folderPath,
      requestedWindowName: resolved.windowName ?? null,
      requestedDesktop,
      effectiveDesktop:
        desktopResolution.desktop ?? matchedWindow?.desktop ?? null,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      derivedDesktopBaseName: desktopResolution.derivedDesktopBaseName ?? null,
      spawnTargetLabel: resolved.label,
      titleHints,
      baselineHandles: baselineWindows.map(formatWindowSummary),
      candidateHandles: selection.newCandidates.map(formatWindowSummary),
      finalHandles: finalWindows.map(formatWindowSummary),
      matchedWindow,
      selectionReason: selection.reason,
      selectionWarning:
        matchedWindow || requiresExactWindow ? null : selection.reason,
      moveResult: moveResult ?? null,
    };
  }

  if (!matchedWindow) {
    return {
      success: false,
      stage: "select_window",
      requestedFolderPath: resolved.folderPath,
      requestedWindowName: resolved.windowName ?? null,
      requestedDesktop,
      effectiveDesktop: desktopResolution.desktop ?? null,
      createDesktop: resolved.createDesktop,
      activateDesktop: resolved.activateDesktop,
      createdDesktop: desktopResolution.createdDesktop,
      desktopMode: desktopResolution.desktopMode,
      desktopActivationMode,
      spawnTargetLabel: resolved.label,
      slot: { id: options.slot.id, letter: options.slot.letter, name: options.slot.name },
      error: `Unable to isolate a unique spawned VS Code window: ${selection.reason}`,
    };
  }

  const target: LayoutTarget = {
    windowHandle: matchedWindow.handle,
    windowTitle: matchedWindow.title,
  };
  layoutResult ??= await layoutManager.applySlot(options.slot.id, target);

  logToolEvent("spawn workflow layout result", {
    requestedTarget: options.requestedTarget ?? null,
    requestedFolderPath: resolved.folderPath,
    requestedDesktop,
    effectiveDesktop: desktopResolution.desktop ?? null,
    createDesktop: resolved.createDesktop,
    activateDesktop: resolved.activateDesktop,
    createdDesktop: desktopResolution.createdDesktop,
    desktopMode: desktopResolution.desktopMode,
    desktopActivationMode,
    slot: options.slot.letter,
    slotName: options.slot.name,
    target,
    success: layoutResult.success,
    error: layoutResult.error,
    logPath: layoutResult.logPath,
  });

  return {
    success: layoutResult.success,
    message: summaryParts
      .concat(`Applied layout slot ${options.slot.letter}`)
      .join(". "),
    requestedFolderPath: resolved.folderPath,
    requestedWindowName: resolved.windowName ?? null,
    requestedDesktop,
    effectiveDesktop:
      desktopResolution.desktop ?? matchedWindow.desktop ?? null,
    createDesktop: resolved.createDesktop,
    activateDesktop: resolved.activateDesktop,
    createdDesktop: desktopResolution.createdDesktop,
    desktopMode: desktopResolution.desktopMode,
    desktopActivationMode,
    derivedDesktopBaseName: desktopResolution.derivedDesktopBaseName ?? null,
    spawnTargetLabel: resolved.label,
    slot: { id: options.slot.id, letter: options.slot.letter, name: options.slot.name },
    titleHints,
    baselineHandles: baselineWindows.map(formatWindowSummary),
    candidateHandles: selection.newCandidates.map(formatWindowSummary),
    finalHandles: finalWindows.map(formatWindowSummary),
    matchedWindow,
    selectionReason: selection.reason,
    moveResult: moveResult ?? null,
    logPath: layoutResult.logPath,
    exitCode: layoutResult.exitCode ?? null,
    error: layoutResult.error,
  };
}

export async function callTool(
  toolName: string,
  args: Record<string, unknown>
): Promise<ToolResult> {
  switch (toolName) {
    case "spawn_window": {
      const resolved = resolveSpawnInput(args);
      if ("error" in resolved) {
        return textResult(resolved.error, true);
      }
      const result = await executeSpawnWorkflow(resolved, {
        requestedTarget:
          typeof args.target === "string" ? args.target.trim() || null : null,
      });
      return textResult(
        JSON.stringify(result, null, 2),
        result.success !== true
      );
    }

    case "list_spawn_targets": {
      return textResult(JSON.stringify(spawnTargetManager.listTargets(), null, 2));
    }

    case "list_virtual_desktops": {
      try {
        return textResult(JSON.stringify(await listVirtualDesktops(), null, 2));
      } catch (error) {
        return textResult(
          `Failed to list virtual desktops: ${error instanceof Error ? error.message : String(error)}`,
          true
        );
      }
    }

    case "ensure_virtual_desktop": {
      const requestedName =
        typeof args.name === "string" ? args.name.trim() : "";
      const result = await ensureVirtualDesktop(requestedName);
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "rename_virtual_desktop": {
      const currentName =
        typeof args.currentName === "string" ? args.currentName.trim() : "";
      const newName =
        typeof args.newName === "string" ? args.newName.trim() : "";
      const result = await renameVirtualDesktop(currentName, newName);
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "send_prompt": {
      const connectionId = args.connectionId as string;
      const prompt = args.prompt as string;
      const session =
        typeof args.session === "string" && args.session.trim() ? args.session.trim() : undefined;
      const connection =
        connectionManager.getConnection(connectionId) ||
        connectionManager.getConnectionByName(connectionId);

      if (!connection) {
        return textResult(`Error: Connection "${connectionId}" not found`, true);
      }

      const cfg = connection.config as VSCodeWindowConfig;

      // Try IPC first (fastest for Kilo Code:). A requested session means Claude Code,
      // which only CDP can reach.
      if (!session && cfg.method === "background" && cfg.socketPath) {
        try {
          const client = getOrCreateIpcClient(cfg.socketPath);
          const ready = await client.waitForReady();
          if (ready) {
            client.sendTaskMessage(prompt);
            connectionManager.updateConnectionStatus(connection.id, "active");
            return textResult(`Sent to ${connection.name} via background IPC`);
          }
        } catch (err) {
          console.warn(`[send_prompt] IPC failed for ${connection.name}, falling back to CDP:`, err);
        }
      }

      // Resolve extension: use stored value or auto-detect from current windows
      let extension = cfg.extension;
      if (!extension && (cfg.windowTitle || cfg.folderPath)) {
        const windows = await detectWindows();
        const match = windows.find(
          (w) =>
            (cfg.windowTitle && w.title.includes(cfg.windowTitle)) ||
            (cfg.folderPath && w.folderPath.includes(cfg.folderPath))
        );
        if (match) {
          extension = match.extension;
        }
      }

      // Fall back to CDP for Kilo Code, Kimi Code, Codex, Claude Code, and Antigravity
      if (
        extension === "claude-code" ||
        extension === "codex" ||
        extension === "kilo-code" ||
        extension === "kimi-code" ||
        extension === "antigravity"
      ) {
        const port = getCdpPort();
        if (port) {
          const result = await sendViaAgentCdp(port, prompt, {
            agent: extension,
            windowTitle: cfg.windowTitle,
            session,
          });
          if (result.success) {
            connectionManager.updateConnectionStatus(connection.id, "active");
            const inSession = result.session
              ? ` in session "${result.session.name}" (${result.session.sessionId})`
              : "";
            return textResult(`Sent to ${connection.name} via ${extension} CDP (background)${inSession}`);
          }
          return textResult(
            `CDP send failed for ${connection.name}: ${result.error || "unknown error"}`,
            true
          );
        }
        return textResult(CDP_PORT_OFF, true);
      }

      return textResult(
        `No background method available for ${connection.name} (extension: ${extension ?? "unknown"}). Use foreground from Reprompty UI.`,
        true
      );
    }

    case "add_connection": {
      const type = args.type as ConnectionType;
      const name = args.name as string;
      const config = args.config as ConnectionConfig;
      const connection = connectionManager.addConnection(type, name, config);
      return textResult(`Added connection: ${connection.id} (${connection.name})`);
    }

    case "list_connections": {
      return textResult(JSON.stringify(connectionManager.listConnections(), null, 2));
    }

    case "remove_connection": {
      const connectionId = args.connectionId as string;
      const removed = connectionManager.removeConnection(connectionId);
      return textResult(
        removed
          ? `Removed connection ${connectionId}`
          : `Connection ${connectionId} not found`,
        !removed
      );
    }

    case "daisy_chain": {
      const prompts = args.prompts as Array<{ connectionId: string; prompt: string; session?: string }>;
      const continueOnError = (args.continueOnError as boolean) || false;
      const results: string[] = [];

      for (const promptTask of prompts) {
        const connection =
          connectionManager.getConnection(promptTask.connectionId) ||
          connectionManager.getConnectionByName(promptTask.connectionId);
        if (!connection) {
          results.push(`Connection "${promptTask.connectionId}" not found`);
          if (!continueOnError) {
            break;
          }
          continue;
        }

        const cfg = connection.config as VSCodeWindowConfig;
        const session = promptTask.session?.trim() || undefined;
        try {
          let sent = false;

          // Try IPC first (not for a requested Claude session, which needs CDP)
          if (!session && cfg.method === "background" && cfg.socketPath) {
            try {
              const client = getOrCreateIpcClient(cfg.socketPath);
              const ready = await client.waitForReady();
              if (ready) {
                client.sendTaskMessage(promptTask.prompt);
                results.push(`Sent to ${connection.name} (background IPC)`);
                sent = true;
              }
            } catch (ipcErr) {
              console.warn(`[daisy_chain] IPC failed for ${connection.name}, trying CDP:`, ipcErr);
            }
          }

          // Resolve extension: use stored value or auto-detect from current windows
          let extension = cfg.extension;
          if (!extension && (cfg.windowTitle || cfg.folderPath)) {
            const windows = await detectWindows();
            const match = windows.find(
              (w) =>
                (cfg.windowTitle && w.title.includes(cfg.windowTitle)) ||
                (cfg.folderPath && w.folderPath.includes(cfg.folderPath))
            );
            if (match) {
              extension = match.extension;
            }
          }

          // Fall back to CDP
          if (!sent && (
            extension === "claude-code" ||
            extension === "codex" ||
            extension === "kilo-code" ||
            extension === "kimi-code" ||
            extension === "antigravity"
          )) {
            const port = getCdpPort();
            if (!port) {
              throw new Error("CDP port not available");
            }
            const cdpResult = await sendViaAgentCdp(port, promptTask.prompt, {
              agent: extension,
              windowTitle: cfg.windowTitle,
              session,
            });
            if (!cdpResult.success) {
              throw new Error(cdpResult.error || "CDP failed");
            }
            const inSession = cdpResult.session ? `, session "${cdpResult.session.name}"` : "";
            results.push(`Sent to ${connection.name} (${extension} CDP${inSession})`);
            sent = true;
          }

          if (!sent) {
            throw new Error(`No background method available (extension: ${extension ?? "unknown"})`);
          }
        } catch (err) {
          results.push(`Failed: ${connection.name} - ${err}`);
          if (!continueOnError) {
            break;
          }
        }
      }

      return textResult(results.join("\n"));
    }

    case "list_scripts": {
      return textResult(JSON.stringify(scriptManager.listScripts(), null, 2));
    }

    case "run_script": {
      const scriptId = args.scriptId as string;
      const script = scriptManager.findByIdOrName(scriptId);
      if (!script) {
        return textResult(`Script not found: ${scriptId}`, true);
      }
      const started = scriptManager.runScript(script.id, { background: true });
      return textResult(
        started ? `Started: ${script.name}` : `Failed to start: ${script.name}`,
        !started
      );
    }

    case "stop_script": {
      const scriptId = args.scriptId as string;
      const script = scriptManager.findByIdOrName(scriptId);
      if (!script) {
        return textResult(`Script not found: ${scriptId}`, true);
      }
      const stopped = scriptManager.stopScript(script.id);
      return textResult(
        stopped ? `Stopped: ${script.name}` : `Failed to stop: ${script.name}`,
        !stopped
      );
    }

    case "apply_layout": {
      const slotKey = args.slot as string;
      const slot = resolveLayoutSlot(slotKey);
      if (!slot) {
        const available = layoutManager
          .listSlots()
          .map((item) => `${item.letter}: ${item.name}`)
          .join(", ");
        return textResult(`Slot "${slotKey}" not found. Available: ${available}`, true);
      }
      const target = await resolveLayoutTarget(args);

      logToolEvent("apply_layout request", {
        slot: slot.letter,
        slotName: slot.name,
        target,
      });

      const result = await layoutManager.applySlot(slot.id, target);
      logToolEvent("apply_layout result", {
        slot: slot.letter,
        slotName: slot.name,
        success: result.success,
        error: result.error,
        logPath: result.logPath,
        target,
      });

      return textResult(
        JSON.stringify(
          {
            success: result.success,
            slot: { id: slot.id, letter: slot.letter, name: slot.name },
            target,
            logPath: result.logPath,
            error: result.error,
            exitCode: result.exitCode ?? null,
          },
          null,
          2
        ),
        !result.success
      );
    }

    case "list_layout_slots": {
      return textResult(JSON.stringify(layoutManager.listSlots(), null, 2));
    }

    case "spawn_and_layout": {
      const resolved = resolveSpawnInput(args);
      if ("error" in resolved) {
        return textResult(resolved.error, true);
      }

      const slotKey = args.slot as string;
      const slot = resolveLayoutSlot(slotKey);
      if (!slot) {
        const available = layoutManager
          .listSlots()
          .map((item) => `${item.letter}: ${item.name}`)
          .join(", ");
        return textResult(`Slot "${slotKey}" not found. Available: ${available}`, true);
      }

      const result = await executeSpawnWorkflow(resolved, {
        slot,
        requestedTarget:
          typeof args.target === "string" ? args.target.trim() || null : null,
      });

      return textResult(
        JSON.stringify(result, null, 2),
        result.success !== true
      );
    }

    case "detect_windows": {
      return textResult(JSON.stringify(await detectWindows(), null, 2));
    }

    case "detect_all_windows": {
      return textResult(JSON.stringify(await detectAllWindows(), null, 2));
    }

    case "check_cdp": {
      const port = getCdpPort();
      if (!port) {
        return textResult(
          JSON.stringify(
            { available: false, reason: "DevToolsActivePort not found" },
            null,
            2
          ),
          true
        );
      }
      const available = await isCdpAvailable(port);
      return textResult(
        JSON.stringify(
          {
            available,
            port,
            agentWebview: available,
            reason: available
              ? "Agent webview found via CDP"
              : "No agent webview found among CDP targets",
          },
          null,
          2
        ),
        !available
      );
    }

    case "list_claude_sessions":
    case "select_claude_session": {
      const port = getCdpPort();
      if (!port) {
        return textResult(CDP_PORT_OFF, true);
      }
      const target = resolvePanelWindow(args);
      if ("error" in target) {
        return textResult(target.error, true);
      }
      const { windowTitle } = target;

      if (toolName === "list_claude_sessions") {
        const result = await listClaudeSessions(port, {
          windowTitle,
          query: typeof args.query === "string" ? args.query : undefined,
        });
        return result.success
          ? textResult(JSON.stringify(result.sessions, null, 2))
          : textResult(`Failed to list Claude sessions: ${result.error}`, true);
      }

      const session = typeof args.session === "string" ? args.session.trim() : "";
      if (!session) {
        return textResult("Error: session is required", true);
      }
      const result = await selectClaudeSession(port, { windowTitle, session });
      return result.success
        ? textResult(`Switched to Claude session "${result.session?.name}" (${result.session?.sessionId})`)
        : textResult(`Failed to switch Claude session: ${result.error}`, true);
    }

    case "list_claude_models": {
      const target = resolvePanelWindow(args);
      if ("error" in target) {
        return textResult(target.error, true);
      }
      const output: Record<string, unknown> = {};
      try {
        output.models = (await getClaudeModels()).map(({ value, displayName, description, efforts }) => ({
          value,
          displayName,
          description,
          efforts,
        }));
      } catch (err) {
        output.models = [];
        output.modelsError = err instanceof Error ? err.message : String(err);
      }
      output.effortLevels = EFFORT_LEVELS;
      if (target.windowTitle !== undefined) {
        const port = getCdpPort();
        const current = port ? await readClaudePanelModel(port, { windowTitle: target.windowTitle }) : null;
        if (current?.success) {
          output.panel = { window: current.window, ...current.state };
        } else {
          output.panelError = current ? current.error : CDP_PORT_OFF;
        }
      }
      return textResult(JSON.stringify(output, null, 2), Boolean(output.modelsError) && !output.panel);
    }

    case "set_claude_model":
    case "set_claude_effort": {
      const port = getCdpPort();
      if (!port) {
        return textResult(CDP_PORT_OFF, true);
      }
      const target = resolvePanelWindow(args);
      if ("error" in target) {
        return textResult(target.error, true);
      }
      const model = toolName === "set_claude_model" && typeof args.model === "string" ? args.model.trim() : "";
      const effort = typeof args.effort === "string" ? args.effort.trim() : "";
      if (toolName === "set_claude_model" && !model) {
        return textResult("Error: model is required", true);
      }
      if (toolName === "set_claude_effort" && !effort) {
        return textResult("Error: effort is required", true);
      }
      const models = await getClaudeModels().catch(() => []);
      const resolved = resolveModelChoice(models, model || undefined, effort || undefined);
      if ("error" in resolved) {
        return textResult(`Error: ${resolved.error}`, true);
      }
      const result = await setClaudePanelModel(port, {
        windowTitle: target.windowTitle,
        choice: resolved.choice,
        onRecheck: (later) =>
          console.error(
            `[Reprompty MCP] ${later.window}: the panel went back after its turn ended; ` +
              (later.success ? `switched again to ${describePanelState(later.state)}` : `switching again failed: ${later.error}`)
          ),
      });
      if (!result.success) {
        return textResult(`Failed to switch Claude Code in ${result.window ? `"${result.window}"` : "the window"}: ${result.error}`, true);
      }
      const notes: string[] = [];
      if (result.reverted) {
        notes.push(`the panel went back after the switch, so it was applied ${result.tries} times`);
      } else if (result.tries > 1) {
        notes.push(`the first try didn't take, so it was applied ${result.tries} times`);
      }
      if (result.recheckAfterTurn) {
        notes.push(
          "the agent is mid-turn: until the new model answers, the model button shows the one that answered last, and Reprompty checks again when the turn ends and switches once more if the panel went back"
        );
      }
      return textResult(
        `Claude Code in "${result.window}" now uses ${describePanelState(result.state)}${notes.length ? ` (${notes.join("; ")})` : ""}`
      );
    }

    case "save_task_preset": {
      const presetName =
        typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) {
        return textResult("Preset name is required", true);
      }
      const result = await saveTaskPreset(presetName);
      return textResult(
        JSON.stringify(result, null, 2),
        !result.success
      );
    }

    case "load_task_preset": {
      const presetName =
        typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) {
        return textResult("Preset name is required", true);
      }
      const result = await loadTaskPreset(presetName);
      return textResult(
        JSON.stringify(result, null, 2),
        !result.success
      );
    }

    case "list_task_presets": {
      return textResult(JSON.stringify(listTaskPresets(), null, 2));
    }

    case "delete_task_preset": {
      const presetName =
        typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) {
        return textResult("Preset name is required", true);
      }
      const result = deleteTaskPreset(presetName);
      return textResult(
        JSON.stringify(result, null, 2),
        !result.success
      );
    }

    case "list_activities": {
      if (!isActivitiesSupported()) {
        return textResult(
          JSON.stringify({ supported: false, activities: [] }, null, 2)
        );
      }
      return textResult(JSON.stringify(listActivities(), null, 2));
    }

    case "ensure_activity": {
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("Activity name is required", true);
      const cloneBase = args.cloneBase === undefined ? true : parseBooleanArg(args.cloneBase);
      const result = ensureActivity(name, { cloneBase });
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "rename_activity": {
      const activity = typeof args.activity === "string" ? args.activity.trim() : "";
      const newName = typeof args.newName === "string" ? args.newName.trim() : "";
      if (!activity || !newName) {
        return textResult("Both activity and newName are required", true);
      }
      const result = renameActivity(activity, newName);
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "remove_activity": {
      const activity = typeof args.activity === "string" ? args.activity.trim() : "";
      if (!activity) return textResult("Activity name or UUID is required", true);
      const result = removeActivity(activity);
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "move_window_to_activity": {
      if (!isActivitiesSupported()) {
        return textResult("KDE Activities are only supported on Linux (KDE Plasma 6)", true);
      }
      const activity = typeof args.activity === "string" ? args.activity.trim() : "";
      if (!activity) return textResult("Target activity is required", true);

      let handle = parseKdotoolHandle(args.windowHandle);
      const windowTitle = typeof args.windowTitle === "string" ? args.windowTitle.trim() : "";
      if (!handle && windowTitle) {
        const all = detectAllWindows();
        const match = all.find((w) => w.title.toLowerCase().includes(windowTitle.toLowerCase()));
        handle = match?.kdotoolHandle;
        if (!handle) {
          return textResult(`No KWin window matched "${windowTitle}"`, true);
        }
      }
      if (!handle) {
        return textResult("Provide a KWin UUID windowHandle ({...}) or windowTitle", true);
      }
      const ensured = ensureActivity(activity, { cloneBase: true });
      if (!ensured.success || !ensured.activity) {
        return textResult(JSON.stringify(ensured, null, 2), true);
      }
      const moved = moveKwinWindow(handle, {
        activity: ensured.activity.id,
        desktopId: typeof args.desktopId === "string" ? args.desktopId.trim() || undefined : undefined,
        desktopName: typeof args.desktop === "string" ? args.desktop.trim() || undefined : undefined,
      });
      return textResult(
        JSON.stringify({ ...moved, activity: ensured.activity }, null, 2),
        !moved.success
      );
    }

    case "save_activity_preset": {
      const presetName = typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) return textResult("Preset name is required", true);
      const result = await saveActivityPreset(presetName, {
        activity: typeof args.activity === "string" ? args.activity : undefined,
        includeApps: args.includeApps === undefined ? true : parseBooleanArg(args.includeApps),
        skipAutostart: args.skipAutostart === undefined ? true : parseBooleanArg(args.skipAutostart),
        loadOnStartup: typeof args.loadOnStartup === "boolean" ? args.loadOnStartup : undefined,
      });
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "load_activity_preset": {
      const presetName = typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) return textResult("Preset name is required", true);
      const result = await loadActivityPreset(presetName, {
        targetActivity: typeof args.targetActivity === "string" ? args.targetActivity : undefined,
        skipAutostart: args.skipAutostart === undefined ? true : parseBooleanArg(args.skipAutostart),
      });
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "list_activity_presets": {
      return textResult(
        JSON.stringify(
          {
            restorePresetsOnStartup: Boolean(readSettings().restorePresetsOnStartup),
            presets: listActivityPresets(),
          },
          null,
          2
        )
      );
    }

    case "delete_activity_preset": {
      const presetName = typeof args.name === "string" ? args.name.trim() : "";
      if (!presetName) return textResult("Preset name is required", true);
      const result = deleteActivityPreset(presetName);
      return textResult(JSON.stringify(result, null, 2), !result.success);
    }

    case "set_activity_preset_startup": {
      const output: Record<string, unknown> = {};
      let ok = true;
      if (typeof args.restorePresetsOnStartup === "boolean") {
        const saved = writeSettings({ restorePresetsOnStartup: args.restorePresetsOnStartup });
        output.restorePresetsOnStartup = Boolean(saved.restorePresetsOnStartup);
      }
      if (typeof args.name === "string" && args.name.trim()) {
        if (typeof args.loadOnStartup !== "boolean") {
          return textResult("loadOnStartup (boolean) is required when name is given", true);
        }
        const updated = setPresetLoadOnStartup(args.name.trim(), args.loadOnStartup);
        output.presetUpdate = updated;
        if (!updated.success) ok = false;
      }
      return textResult(JSON.stringify(output, null, 2), !ok);
    }

    case "duplicate_workspace_in_new_window": {
      const windows = await detectWindows();
      const windowTitle =
        typeof args.windowTitle === "string" ? args.windowTitle.trim() : "";
      const folderPath =
        typeof args.folderPath === "string" ? args.folderPath.trim() : "";
      const slotKey = typeof args.slot === "string" ? args.slot.trim() : "";

      const target = windows.find((w) => {
        if (windowTitle && w.title.includes(windowTitle)) return true;
        if (folderPath && w.folderPath.includes(folderPath)) return true;
        // Also try matching against the resolved workspace path from the title
        if (folderPath) {
          const resolved = getWorkspacePathFromPid(w.pid, w.title);
          if (resolved && resolved.includes(folderPath)) return true;
        }
        return false;
      });

      if (!target) {
        return textResult(
          `No matching VS Code: window found. ` +
            (windowTitle ? `windowTitle="${windowTitle}" ` : "") +
            (folderPath ? `folderPath="${folderPath}"` : ""),
          true
        );
      }

      const workspacePath = getWorkspacePathFromPid(target.pid, target.title);
      if (!workspacePath) {
        return textResult(
          `Could not determine workspace path for "${target.title}" (PID ${target.pid}). The window may not have a folder/workspace open.`,
          true
        );
      }

      let openPath = workspacePath;

      // If it's a folder (not a .code-workspace file), create a temporary
      // workspace file so VS Code: always opens a new window instead of
      // focusing the existing one.
      if (!workspacePath.endsWith(".code-workspace")) {
        const tmpDir = require("node:os").tmpdir();
        const wsName = require("node:path").basename(workspacePath);
        const tmpWsFile = require("node:path").join(
          tmpDir,
          `reprompty-dup-${wsName}-${Date.now()}.code-workspace`
        );
        require("node:fs").writeFileSync(
          tmpWsFile,
          JSON.stringify({ folders: [{ path: workspacePath }], settings: {} }, null, 2),
          "utf-8"
        );
        openPath = tmpWsFile;
      }

      const baselineWindows = await detectWindows();
      const titleHints = buildSpawnTitleHints({
        folderPath: workspacePath,
        windowName: undefined,
      });

      // Spawn VS Code: in a new window — completely background, no input interference
      const child = spawn("code", ["-n", openPath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();

      // Wait for the new window to appear
      const selection = await waitForSpawnedWindow(baselineWindows, titleHints);

      if (!selection.matchedWindow) {
        return textResult(
          `Duplicated workspace "${workspacePath}" in a new VS Code: window, but could not detect the new window for layout. Reason: ${selection.reason}`,
          !slotKey // error only if layout was requested
        );
      }

      // Move the new window to the same Activity and desktop as the source window
      if (target.activityId && selection.matchedWindow.kdotoolHandle && isActivitiesSupported()) {
        const moveRes = moveKwinWindow(selection.matchedWindow.kdotoolHandle, {
          activity: target.activityId,
          desktopId: target.desktopId,
          desktopName: target.desktop,
        });
        if (!moveRes.success) {
          console.warn(
            `[duplicate_workspace_in_new_window] Failed to move new window to activity ${target.activity}:`,
            moveRes.error
          );
        }
      } else if (target.desktop) {
        const moveResult = await moveWindowToVirtualDesktop(
          selection.matchedWindow.kdotoolHandle || selection.matchedWindow.handle,
          target.desktop
        );
        if (!moveResult.success) {
          console.warn(
            `[duplicate_workspace_in_new_window] Failed to move new window to desktop ${target.desktop}:`,
            moveResult.error
          );
        }
      }

      // Apply layout if slot was requested
      if (slotKey) {
        const slot = resolveLayoutSlot(slotKey);
        if (!slot) {
          const available = layoutManager
            .listSlots()
            .map((item) => `${item.letter}: ${item.name}`)
            .join(", ");
          return textResult(
            `Duplicated workspace "${workspacePath}". Slot "${slotKey}" not found. Available: ${available}`,
            true
          );
        }

        const layoutTarget: LayoutTarget = {
          // Pass windowTitle instead of windowHandle — the layout daemon
          // on Linux/Wayland matches by kdotool UUID or title substring.
          // PID-based handles don't work across VS Code: windows since
          // they all share the same process.
          windowTitle: selection.matchedWindow.title,
          kdotoolHandle: selection.matchedWindow.kdotoolHandle,
        };
        const layoutResult = await layoutManager.applySlot(slot.id, layoutTarget);

        return textResult(
          layoutResult.success
            ? `Duplicated workspace "${workspacePath}" and applied layout slot ${slot.letter}`
            : `Duplicated workspace "${workspacePath}" but layout failed: ${layoutResult.error}`,
          !layoutResult.success
        );
      }

      return textResult(
        `Duplicated workspace "${workspacePath}" in a new VS Code: window`
      );
    }

    default: {
      const generatedTool = scriptManager.findGeneratedMcpTool(toolName);
      if (generatedTool) {
        const result = await scriptManager.runGeneratedMcpTool(toolName);
        return textResult(JSON.stringify(result, null, 2), !result.success);
      }
      return textResult(`Unknown tool: ${toolName}`, true);
    }
  }
}

export async function runMCPTool(
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  const result = await callTool(toolName, args);
  return result.content[0]?.text || "No result";
}

// stdio MCP: stdout is the JSON-RPC transport, so logs must go to stderr.
console.error("Reprompty MCP server loaded");
console.error("Available tools:", getTools().map((tool) => tool.name).join(", "));
