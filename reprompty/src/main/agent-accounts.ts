import * as path from "node:path";
import {
  getAntigravitySnapshot,
  type AntigravitySnapshot,
} from "../core/antigravity-account.js";
import {
  readAntigravityPanelInfo,
  switchAllAntigravityPanels,
} from "../core/antigravity-panel-model.js";
import {
  applyCodexConfigThrottle,
  getCodexSnapshot,
  type CodexSnapshot,
} from "../core/codex-account.js";
import {
  parseCodexSwitchRecord,
  type CodexSwitchRecord,
  type CodexThrottle,
} from "../core/provider-accounts.js";
import type { EffortLevel } from "../core/claude-models.js";
import {
  readJsonFile,
  readSettings,
  repromptyDir,
  writeJsonFile,
  writeSettings,
} from "../core/settings.js";
import {
  DEFAULT_USAGE_THROTTLE,
  parseSwitchRecord,
  type UsageSwitchRecord,
  type UsageThrottle,
} from "../core/usage-throttle.js";
import { CDP_PORT_OFF, getCdpPort } from "../core/vscode-paths.js";

interface IpcMainLike {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void;
}

export interface AntigravityAccountState {
  snapshot: AntigravitySnapshot | null;
  panelPlan?: string;
  currentPanelModel?: string;
  throttle: UsageThrottle;
  lastSwitch: UsageSwitchRecord | null;
  checking: boolean;
  switching: boolean;
  checkedAt?: number;
  error?: string;
}

export interface CodexAccountState {
  snapshot: CodexSnapshot | null;
  throttle: CodexThrottle;
  lastSwitch: CodexSwitchRecord | null;
  checking: boolean;
  checkedAt?: number;
  error?: string;
}

const agyLastSwitchFile = () => path.join(repromptyDir(), "antigravity-throttle-last-switch.json");
const codexLastSwitchFile = () => path.join(repromptyDir(), "codex-throttle-last-switch.json");

function saveSafe(what: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error(`[AgentAccounts] Couldn't save ${what}:`, err);
  }
}

export function setupAgentAccounts(
  ipcMain: IpcMainLike,
  sendAgy: (state: AntigravityAccountState) => void,
  sendCodex: (state: CodexAccountState) => void
) {
  let agyState: AntigravityAccountState = {
    snapshot: null,
    throttle: readSettings().antigravityThrottle ?? { ...DEFAULT_USAGE_THROTTLE },
    lastSwitch: parseSwitchRecord(readJsonFile(agyLastSwitchFile())),
    checking: false,
    switching: false,
  };

  let codexState: CodexAccountState = {
    snapshot: null,
    throttle: readSettings().codexThrottle ?? { ...DEFAULT_USAGE_THROTTLE },
    lastSwitch: parseCodexSwitchRecord(readJsonFile(codexLastSwitchFile())),
    checking: false,
  };

  let agyTimer: ReturnType<typeof setInterval> | null = null;
  let viewing = false;

  const emitAgy = () => sendAgy({ ...agyState });
  const emitCodex = () => sendCodex({ ...codexState });

  const makeSwitchKey = (resetsAt: string | undefined, model: string | undefined, effort: string | undefined) => {
    const reset = resetsAt ? Date.parse(resetsAt) : NaN;
    const windowKey = Number.isFinite(reset) ? String(Math.round(reset / 60000)) : "unknown";
    return `${windowKey}|${model ?? ""}|${effort ?? ""}`;
  };

  const maybeSwitchAntigravity = async () => {
    const usage = agyState.snapshot?.usage;
    const { throttle } = agyState;
    if (!throttle.enabled || (!throttle.model && !throttle.effort)) return;
    if (!usage || typeof usage.fiveHourPercent !== "number") return;
    if (usage.fiveHourPercent < throttle.threshold) return;
    const key = makeSwitchKey(usage.fiveHourResetsAt, throttle.model, throttle.effort);
    if (agyState.lastSwitch?.key === key) return;
    if (agyState.switching) return;

    const port = getCdpPort();
    if (!port) {
      agyState.error = CDP_PORT_OFF;
      emitAgy();
      return;
    }

    const modelObj = agyState.snapshot?.models.find((m) => m.value === throttle.model);
    agyState.switching = true;
    emitAgy();
    try {
      const results = await switchAllAntigravityPanels(port, {
        modelName: modelObj?.displayName ?? throttle.model,
        effort: throttle.effort as EffortLevel | undefined,
      });
      const record: UsageSwitchRecord = {
        at: Date.now(),
        percent: usage.fiveHourPercent,
        key,
        model: throttle.model,
        effort: throttle.effort,
        results,
        ...(results.length === 0 ? { error: "No open Antigravity panel found" } : {}),
      };
      agyState.lastSwitch = record;
      saveSafe("antigravity last switch", () => writeJsonFile(agyLastSwitchFile(), record));
    } catch (err) {
      const record: UsageSwitchRecord = {
        at: Date.now(),
        percent: usage.fiveHourPercent,
        model: throttle.model,
        effort: throttle.effort,
        results: [],
        error: err instanceof Error ? err.message : String(err),
      };
      agyState.lastSwitch = record;
      saveSafe("antigravity last switch", () => writeJsonFile(agyLastSwitchFile(), record));
    } finally {
      agyState.switching = false;
      emitAgy();
    }
  };

  const maybeSwitchCodex = () => {
    const usage = codexState.snapshot?.usage;
    const { throttle } = codexState;
    if (!throttle.enabled || (!throttle.model && !throttle.effort)) return;
    if (!usage || usage.primary.expired) return;
    if (usage.primary.usedPercent < throttle.threshold) return;
    const key = makeSwitchKey(usage.primary.resetsAt, throttle.model, throttle.effort);
    if (codexState.lastSwitch?.key === key) return;

    const applied = applyCodexConfigThrottle({
      model: throttle.model,
      effort: throttle.effort,
    });
    const record: CodexSwitchRecord = {
      at: Date.now(),
      percent: usage.primary.usedPercent,
      ...(applied.success ? { key } : {}),
      model: throttle.model,
      effort: throttle.effort,
      results: applied.success
        ? [{ window: "~/.codex/config.toml", ok: true, detail: [throttle.model, throttle.effort].filter(Boolean).join(" · ") }]
        : [],
      ...(applied.error ? { error: applied.error } : {}),
    };
    codexState.lastSwitch = record;
    saveSafe("codex last switch", () => writeJsonFile(codexLastSwitchFile(), record));
    if (applied.success && codexState.snapshot) {
      codexState.snapshot = {
        ...codexState.snapshot,
        currentModel: throttle.model ?? codexState.snapshot.currentModel,
        currentEffort: throttle.effort ?? codexState.snapshot.currentEffort,
      };
    }
    emitCodex();
  };

  const refreshAntigravity = async (): Promise<AntigravityAccountState> => {
    if (agyState.checking) return agyState;
    agyState.checking = true;
    agyState.error = undefined;
    emitAgy();
    try {
      const snapshot = await getAntigravitySnapshot();
      let panelPlan = agyState.panelPlan;
      let currentPanelModel = agyState.currentPanelModel;
      const port = getCdpPort();
      if (port) {
        const panelInfo = await readAntigravityPanelInfo(port);
        if (panelInfo?.plan) panelPlan = panelInfo.plan;
        if (panelInfo?.currentModel) currentPanelModel = panelInfo.currentModel;
      }
      agyState = {
        ...agyState,
        snapshot,
        panelPlan,
        currentPanelModel,
        checkedAt: Date.now(),
        error: snapshot.usageError,
      };
    } catch (err) {
      agyState.error = err instanceof Error ? err.message : String(err);
    } finally {
      agyState.checking = false;
      emitAgy();
    }
    await maybeSwitchAntigravity();
    return agyState;
  };

  const refreshCodex = async (): Promise<CodexAccountState> => {
    if (codexState.checking) return codexState;
    codexState.checking = true;
    codexState.error = undefined;
    emitCodex();
    try {
      const snapshot = await getCodexSnapshot();
      codexState = {
        ...codexState,
        snapshot,
        checkedAt: Date.now(),
        error: snapshot.usageError,
      };
    } catch (err) {
      codexState.error = err instanceof Error ? err.message : String(err);
    } finally {
      codexState.checking = false;
      emitCodex();
    }
    maybeSwitchCodex();
    return codexState;
  };

  ipcMain.handle("antigravity-usage-get", () => agyState);
  ipcMain.handle("antigravity-usage-refresh", () => refreshAntigravity());
  ipcMain.handle("antigravity-usage-set-throttle", async (_event, patch: unknown) => {
    const p = patch && typeof patch === "object" ? (patch as Partial<UsageThrottle>) : {};
    const next: UsageThrottle = { ...agyState.throttle, ...p };
    if (p.enabled === false) {
      agyState.lastSwitch = null;
      saveSafe("clear antigravity last switch", () => writeJsonFile(agyLastSwitchFile(), null));
    }
    agyState.throttle = next;
    saveSafe("antigravity throttle", () => writeSettings({ antigravityThrottle: next }));
    emitAgy();
    if (next.enabled) await maybeSwitchAntigravity();
    return agyState;
  });

  ipcMain.handle("codex-usage-get", () => codexState);
  ipcMain.handle("codex-usage-refresh", () => refreshCodex());
  ipcMain.handle("codex-usage-set-throttle", (_event, patch: unknown) => {
    const p =
      patch && typeof patch === "object"
        ? (patch as Partial<CodexAccountState["throttle"]>)
        : {};
    const next = { ...codexState.throttle, ...p };
    if (p.enabled === false) {
      codexState.lastSwitch = null;
      saveSafe("clear codex last switch", () => writeJsonFile(codexLastSwitchFile(), null));
    }
    codexState.throttle = next;
    saveSafe("codex throttle", () => writeSettings({ codexThrottle: next }));
    emitCodex();
    if (next.enabled) maybeSwitchCodex();
    return codexState;
  });

  ipcMain.handle("agent-accounts-set-viewing", (_event, isViewing: unknown) => {
    viewing = isViewing === true;
    if (viewing) {
      void refreshAntigravity();
      void refreshCodex();
    }
    return viewing;
  });

  return {
    start: () => {
      void refreshAntigravity();
      void refreshCodex();
      agyTimer = setInterval(() => {
        if (viewing || agyState.throttle.enabled) {
          void refreshAntigravity();
        }
        if (viewing || codexState.throttle.enabled) {
          void refreshCodex();
        }
      }, 60_000);
    },
    stop: () => {
      if (agyTimer) {
        clearInterval(agyTimer);
        agyTimer = null;
      }
    },
  };
}
