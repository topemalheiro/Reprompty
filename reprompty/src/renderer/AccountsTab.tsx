import React, { useEffect, useMemo, useRef, useState } from "react";
import { EFFORT_LABELS, EFFORT_LEVELS, type EffortLevel } from "../core/claude-models";
import {
  agentKindToProvider,
  CODEX_EFFORT_LABELS,
  orderProviderCards,
  type AccountProviderId,
  type CodexEffortLevel,
  type CodexSwitchRecord,
} from "../core/provider-accounts";
import {
  isCurrentUsage,
  thresholdFloor,
  type UsageSwitchRecord,
  type UsageThrottle,
} from "../core/usage-throttle";
import type { UsageState } from "../core/usage-watcher";
import type { AntigravityAccountState, CodexAccountState } from "../main/agent-accounts";
import type { AgentKind } from "../core/cdp-client";

interface AccountsTabProps {
  detectedWindows?: Array<{
    activeAgent: AgentKind;
    isCurrentDesktop?: boolean;
    isCurrentActivity?: boolean;
  }>;
  onRefreshWindows?: () => Promise<void> | void;
}

function clock(ms?: number): string {
  return ms ? new Date(ms).toLocaleTimeString() : "";
}

function resetsAt(iso?: string): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  const minutes = Math.round((at - Date.now()) / 60000);
  if (!Number.isFinite(at) || minutes < 0) return null;
  const hours = Math.floor(minutes / 60);
  const left =
    hours >= 24
      ? `${Math.floor(hours / 24)} d ${hours % 24} h`
      : hours > 0
      ? `${hours} h ${minutes % 60} min`
      : `${minutes} min`;
  const when = new Date(at).toLocaleString(
    [],
    hours >= 24
      ? { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }
      : { hour: "numeric", minute: "2-digit" }
  );
  return `${when}, in ${left}`;
}

function windowLabel(minutes?: number): string {
  if (!minutes) return "Usage";
  if (minutes >= 60 * 24 * 6) return "Weekly usage";
  if (minutes % 60 === 0) return `${minutes / 60}-hour usage`;
  return `${minutes}-minute usage`;
}

function SwitchLog({
  record,
  modelName,
  panelLabel,
  effortLabel = (effort) => (effort ? EFFORT_LABELS[effort as EffortLevel] ?? effort : undefined),
}: {
  record: UsageSwitchRecord | CodexSwitchRecord;
  modelName: (value?: string) => string | undefined;
  panelLabel: string;
  effortLabel?: (effort?: string) => string | undefined;
}) {
  const target = [modelName(record.model), effortLabel(record.effort)]
    .filter(Boolean)
    .join(" · ");
  const when = `At ${clock(record.at)} (${Math.round(record.percent)}% usage)`;
  if (record.results.length === 0) {
    return (
      <div style={{ ...styles.switchLog, color: "#ff6b6b" }}>
        {`${when}, couldn't switch: ${record.error ?? "unknown error"}`}
      </div>
    );
  }
  const allOk = record.results.every((result) => result.ok);
  return (
    <div style={styles.switchLog}>
      <div>{`${when}, ${allOk ? `switched ${panelLabel}` : `tried to switch ${panelLabel}`} to ${target}:`}</div>
      {record.results.map((result, index) => (
        <div key={index} style={{ color: result.ok ? "#7ee787" : "#ff6b6b" }}>
          {result.window ? `${result.window}: ` : ""}
          {result.detail}
        </div>
      ))}
    </div>
  );
}

function detectActiveProvider(
  windows: AccountsTabProps["detectedWindows"]
): AccountProviderId | null {
  if (!windows || windows.length === 0) return null;
  const focused =
    windows.find((w) => w.isCurrentActivity && w.isCurrentDesktop && agentKindToProvider(w.activeAgent)) ??
    windows.find((w) => w.isCurrentDesktop && agentKindToProvider(w.activeAgent)) ??
    windows.find((w) => agentKindToProvider(w.activeAgent));
  return focused ? agentKindToProvider(focused.activeAgent) : null;
}

export default function AccountsTab({ detectedWindows, onRefreshWindows }: AccountsTabProps) {
  const [claudeState, setClaudeState] = useState<UsageState | null>(null);
  const [agyState, setAgyState] = useState<AntigravityAccountState | null>(null);
  const [codexState, setCodexState] = useState<CodexAccountState | null>(null);

  const [claudeDraft, setClaudeDraft] = useState<number | null>(null);
  const [agyDraft, setAgyDraft] = useState<number | null>(null);
  const [codexDraft, setCodexDraft] = useState<number | null>(null);

  const claudePending = useRef<{ timer: ReturnType<typeof setTimeout>; threshold: number } | null>(null);
  const agyPending = useRef<{ timer: ReturnType<typeof setTimeout>; threshold: number } | null>(null);
  const codexPending = useRef<{ timer: ReturnType<typeof setTimeout>; threshold: number } | null>(null);

  const activeProvider = useMemo(() => detectActiveProvider(detectedWindows), [detectedWindows]);
  const cardOrder = useMemo(() => orderProviderCards(activeProvider), [activeProvider]);

  const saveClaudeThrottle = (patch: Partial<UsageThrottle>) => {
    if (claudePending.current) {
      clearTimeout(claudePending.current.timer);
      patch = { threshold: claudePending.current.threshold, ...patch };
      claudePending.current = null;
    }
    const saved = patch.threshold;
    window.electronAPI
      .setUsageThrottle(patch)
      .then((next: UsageState) => {
        setClaudeState(next);
        setClaudeDraft((cur) => (cur === saved ? null : cur));
      })
      .catch(() => {});
  };

  const saveAgyThrottle = (patch: Partial<UsageThrottle>) => {
    if (agyPending.current) {
      clearTimeout(agyPending.current.timer);
      patch = { threshold: agyPending.current.threshold, ...patch };
      agyPending.current = null;
    }
    const saved = patch.threshold;
    window.electronAPI
      .setAntigravityThrottle(patch)
      .then((next: AntigravityAccountState) => {
        setAgyState(next);
        setAgyDraft((cur) => (cur === saved ? null : cur));
      })
      .catch(() => {});
  };

  const saveCodexThrottle = (patch: Partial<CodexAccountState["throttle"]>) => {
    if (codexPending.current) {
      clearTimeout(codexPending.current.timer);
      patch = { threshold: codexPending.current.threshold, ...patch };
      codexPending.current = null;
    }
    const saved = patch.threshold;
    window.electronAPI
      .setCodexThrottle(patch)
      .then((next: CodexAccountState) => {
        setCodexState(next);
        setCodexDraft((cur) => (cur === saved ? null : cur));
      })
      .catch(() => {});
  };

  useEffect(() => {
    window.electronAPI.onClaudeUsageUpdated((next: UsageState) => setClaudeState(next));
    window.electronAPI.onAntigravityUsageUpdated((next: AntigravityAccountState) => setAgyState(next));
    window.electronAPI.onCodexUsageUpdated((next: CodexAccountState) => setCodexState(next));

    window.electronAPI.getClaudeUsage().then(setClaudeState).catch(() => {});
    window.electronAPI.getAntigravityUsage().then(setAgyState).catch(() => {});
    window.electronAPI.getCodexUsage().then(setCodexState).catch(() => {});

    window.electronAPI.setClaudeUsageViewing(true).catch(() => {});
    window.electronAPI.setAgentAccountsViewing(true).catch(() => {});

    return () => {
      window.electronAPI.removeClaudeUsageListeners();
      window.electronAPI.removeAgentAccountListeners();

      if (claudePending.current) {
        clearTimeout(claudePending.current.timer);
        window.electronAPI.setUsageThrottle({ threshold: claudePending.current.threshold }).catch(() => {});
        claudePending.current = null;
      }
      if (agyPending.current) {
        clearTimeout(agyPending.current.timer);
        window.electronAPI.setAntigravityThrottle({ threshold: agyPending.current.threshold }).catch(() => {});
        agyPending.current = null;
      }
      if (codexPending.current) {
        clearTimeout(codexPending.current.timer);
        window.electronAPI.setCodexThrottle({ threshold: codexPending.current.threshold }).catch(() => {});
        codexPending.current = null;
      }

      window.electronAPI.setClaudeUsageViewing(false).catch(() => {});
      window.electronAPI.setAgentAccountsViewing(false).catch(() => {});
    };
  }, []);

  const anyChecking = Boolean(claudeState?.checking || agyState?.checking || codexState?.checking);

  const handleRefreshAll = () => {
    void onRefreshWindows?.();
    window.electronAPI.refreshClaudeUsage().then(setClaudeState).catch(() => {});
    window.electronAPI.refreshAntigravityUsage().then(setAgyState).catch(() => {});
    window.electronAPI.refreshCodexUsage().then(setCodexState).catch(() => {});
  };

  const renderClaudeCard = () => {
    const isActive = activeProvider === "claude";
    if (!claudeState) {
      return (
        <div key="claude" style={{ ...styles.card, borderLeftColor: "#4a9eff" }}>
          <div style={styles.cardHeader}>
            <div style={styles.cardTitleRow}>
              <h3 style={styles.cardTitle}>Claude Code</h3>
              {isActive && <span style={styles.activeBadge}>Active</span>}
            </div>
          </div>
          <div style={styles.muted}>Reading Claude Code…</div>
        </div>
      );
    }

    const { account, usage, throttle, models, lastSwitch } = claudeState;
    const currentUsage = isCurrentUsage(usage, Date.now()) ? usage : null;
    const threshold = claudeDraft ?? throttle.threshold;
    const floor = !throttle.enabled && currentUsage ? thresholdFloor(currentUsage.fiveHourPercent) : 1;
    const over = throttle.enabled && currentUsage !== null && currentUsage.fiveHourPercent >= threshold;
    const chosenModel = models.find((model) => model.value === throttle.model);
    const efforts: EffortLevel[] = chosenModel ? chosenModel.efforts : [...EFFORT_LEVELS];
    const modelName = (value?: string) => models.find((model) => model.value === value)?.displayName ?? value;
    const hasAccount = account && (account.email || account.organization || account.plan);
    const fiveHourReset = resetsAt(currentUsage?.fiveHourResetsAt);
    const weeklyReset = resetsAt(currentUsage?.weeklyResetsAt);

    const onThresholdChange = (value: number) => {
      const next = Math.max(floor, value);
      setClaudeDraft(next);
      if (claudePending.current) clearTimeout(claudePending.current.timer);
      claudePending.current = {
        threshold: next,
        timer: setTimeout(() => {
          claudePending.current = null;
          saveClaudeThrottle({ threshold: next });
        }, 400),
      };
    };

    return (
      <div key="claude" style={{ ...styles.card, borderLeftColor: "#4a9eff" }}>
        <div style={styles.cardHeader}>
          <div style={styles.cardTitleRow}>
            <h3 style={styles.cardTitle}>Claude Code</h3>
            {isActive && <span style={styles.activeBadge}>Active</span>}
            {account?.plan && (
              <span style={{ ...styles.planBadge, background: "#4a9eff" }}>{account.plan}</span>
            )}
          </div>
          <div style={styles.accountMeta}>
            {hasAccount ? (
              <>
                {account.email && <span>{account.email}</span>}
                {account.organization && <span style={styles.muted}>{account.organization}</span>}
              </>
            ) : (
              <span style={styles.muted}>
                {account ? "Not logged in" : claudeState.checking ? "Checking…" : "Not read yet"}
              </span>
            )}
          </div>
        </div>

        <div style={styles.subBlock}>
          <div style={styles.usageHeader}>
            <span style={styles.usageLabel}>
              5-hour usage
              {fiveHourReset && <span style={styles.resetText}>Resets {fiveHourReset}</span>}
            </span>
            <span style={{ ...styles.usageValue, color: over ? "#ff6b6b" : "#fff" }}>
              {usage ? `${Math.round(usage.fiveHourPercent)}%` : "–"}
            </span>
          </div>
          <div style={styles.track}>
            <div
              style={{
                ...styles.fill,
                width: `${usage?.fiveHourPercent ?? 0}%`,
                background: over ? "#e5534b" : "#4a9eff",
              }}
            />
            <div style={{ ...styles.marker, left: `${threshold}%`, opacity: throttle.enabled ? 1 : 0.45 }} />
          </div>
          <input
            type="range"
            min={1}
            max={100}
            step={1}
            value={threshold}
            onChange={(e) => onThresholdChange(Number(e.target.value))}
            style={styles.range}
          />
          <div style={styles.footerRow}>
            <span style={styles.footerText}>
              {claudeState.checkedAt ? `Checked at ${clock(claudeState.checkedAt)}` : "Not read yet"}
              {" · "}Read from Claude Code itself. Reprompty never handles the login.
            </span>
            <span style={{ ...styles.footerText, color: throttle.enabled ? "#ffcc66" : "#aaa", fontWeight: 600 }}>
              Threshold {threshold}%
            </span>
          </div>
          {currentUsage?.weeklyPercent !== undefined && (
            <div style={styles.weeklyRow}>
              {`Weekly usage ${Math.round(currentUsage.weeklyPercent)}%`}
              {weeklyReset && `, resets ${weeklyReset}`}
            </div>
          )}
          {claudeState.error && <div style={styles.errorBanner}>{claudeState.error}</div>}
        </div>

        <div style={styles.subBlock}>
          <label style={styles.checkboxLabel}>
            <input
              type="checkbox"
              checked={throttle.enabled}
              onChange={(e) => saveClaudeThrottle({ enabled: e.target.checked })}
            />
            When 5-hour usage reaches {threshold}%, switch every open Claude Code panel to:
          </label>
          <div style={styles.controlRow}>
            <select
              style={styles.select}
              value={throttle.model ?? ""}
              onChange={(e) => {
                const value = e.target.value || undefined;
                const next = models.find((m) => m.value === value);
                const effort =
                  next && throttle.effort && !next.efforts.includes(throttle.effort)
                    ? undefined
                    : throttle.effort;
                saveClaudeThrottle({ model: value, effort });
              }}
            >
              <option value="">Keep the current model</option>
              {throttle.model && !chosenModel && (
                <option value={throttle.model}>{throttle.model}</option>
              )}
              {models.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <select
              style={styles.select}
              value={throttle.effort ?? ""}
              onChange={(e) =>
                saveClaudeThrottle({ effort: (e.target.value || undefined) as EffortLevel | undefined })
              }
              disabled={efforts.length === 0}
            >
              <option value="">Keep the current effort</option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {EFFORT_LABELS[level]}
                </option>
              ))}
            </select>
          </div>
          {throttle.enabled && !throttle.model && !throttle.effort && (
            <div style={styles.warningBanner}>Choose a model or an effort to switch to.</div>
          )}
          {claudeState.switching && <div style={styles.help}>Switching Claude Code panels…</div>}
          {lastSwitch && (
            <SwitchLog
              record={lastSwitch}
              modelName={modelName}
              panelLabel="every open Claude Code panel"
            />
          )}
        </div>
      </div>
    );
  };

  const renderAntigravityCard = () => {
    const isActive = activeProvider === "antigravity";
    const snap = agyState?.snapshot;
    const usage = snap?.usage ?? null;
    const models = snap?.models ?? [];
    const throttle = agyState?.throttle ?? { enabled: false, threshold: 80 };
    const threshold = agyDraft ?? throttle.threshold;
    const fiveHourUsed = usage?.fiveHourPercent;
    const floor =
      !throttle.enabled && typeof fiveHourUsed === "number" ? thresholdFloor(fiveHourUsed) : 1;
    const over =
      throttle.enabled && typeof fiveHourUsed === "number" && fiveHourUsed >= threshold;
    const chosenModel = models.find((m) => m.value === throttle.model);
    const efforts: EffortLevel[] = chosenModel ? chosenModel.efforts : [...EFFORT_LEVELS];
    const modelName = (value?: string) => models.find((m) => m.value === value)?.displayName ?? value;
    const fiveHourReset = resetsAt(usage?.fiveHourResetsAt);
    const weeklyReset = resetsAt(usage?.weeklyResetsAt);
    const otherGroups = (usage?.groups ?? []).filter((g) => !/gemini/i.test(g.name));

    const onThresholdChange = (value: number) => {
      const next = Math.max(floor, value);
      setAgyDraft(next);
      if (agyPending.current) clearTimeout(agyPending.current.timer);
      agyPending.current = {
        threshold: next,
        timer: setTimeout(() => {
          agyPending.current = null;
          saveAgyThrottle({ threshold: next });
        }, 400),
      };
    };

    return (
      <div key="antigravity" style={{ ...styles.card, borderLeftColor: "#ea580c" }}>
        <div style={styles.cardHeader}>
          <div style={styles.cardTitleRow}>
            <h3 style={styles.cardTitle}>Antigravity</h3>
            {isActive && <span style={styles.activeBadge}>Active</span>}
            {agyState?.panelPlan && (
              <span style={{ ...styles.planBadge, background: "#ea580c" }}>{agyState.panelPlan}</span>
            )}
          </div>
          <div style={styles.accountMeta}>
            {agyState?.currentPanelModel ? (
              <span style={styles.muted}>Panel: {agyState.currentPanelModel}</span>
            ) : snap?.installed ? (
              <span style={styles.muted}>Read via `agy` CLI (no token handled)</span>
            ) : (
              <span style={styles.muted}>{agyState?.checking ? "Checking…" : "CLI not found"}</span>
            )}
          </div>
        </div>

        <div style={styles.subBlock}>
          <div style={styles.usageHeader}>
            <span style={styles.usageLabel}>
              Gemini 5-hour usage
              {fiveHourReset && <span style={styles.resetText}>Resets {fiveHourReset}</span>}
            </span>
            <span style={{ ...styles.usageValue, color: over ? "#ff6b6b" : "#fff" }}>
              {typeof fiveHourUsed === "number" ? `${Math.round(fiveHourUsed)}%` : "–"}
            </span>
          </div>
          <div style={styles.track}>
            <div
              style={{
                ...styles.fill,
                width: `${fiveHourUsed ?? 0}%`,
                background: over ? "#e5534b" : "#ea580c",
              }}
            />
            <div style={{ ...styles.marker, left: `${threshold}%`, opacity: throttle.enabled ? 1 : 0.45 }} />
          </div>
          <input
            type="range"
            min={1}
            max={100}
            step={1}
            value={threshold}
            onChange={(e) => onThresholdChange(Number(e.target.value))}
            style={styles.range}
          />
          <div style={styles.footerRow}>
            <span style={styles.footerText}>
              {agyState?.checkedAt ? `Checked at ${clock(agyState.checkedAt)}` : "Not read yet"}
              {typeof fiveHourUsed === "number"
                ? ` · ${Math.max(0, Math.round(100 - fiveHourUsed))}% left`
                : ""}
            </span>
            <span style={{ ...styles.footerText, color: throttle.enabled ? "#ffcc66" : "#aaa", fontWeight: 600 }}>
              Threshold {threshold}%
            </span>
          </div>
          {typeof usage?.weeklyPercent === "number" && (
            <div style={styles.weeklyRow}>
              {`Gemini weekly usage ${Math.round(usage.weeklyPercent)}% (${Math.max(0, Math.round(100 - usage.weeklyPercent))}% left)`}
              {weeklyReset && `, resets ${weeklyReset}`}
            </div>
          )}
          {otherGroups.map((g) => (
            <div key={g.name} style={styles.weeklyRow}>
              {`${g.name}: `}
              {g.fiveHour ? `5h ${Math.round(g.fiveHour.usedPercent)}% used` : ""}
              {g.fiveHour && g.weekly ? " · " : ""}
              {g.weekly ? `weekly ${Math.round(g.weekly.usedPercent)}% used` : ""}
            </div>
          ))}
          {agyState?.error && <div style={styles.errorBanner}>{agyState.error}</div>}
        </div>

        <div style={styles.subBlock}>
          <label style={styles.checkboxLabel}>
            <input
              type="checkbox"
              checked={throttle.enabled}
              onChange={(e) => saveAgyThrottle({ enabled: e.target.checked })}
            />
            When Gemini 5-hour usage reaches {threshold}%, switch every open Antigravity panel to:
          </label>
          <div style={styles.controlRow}>
            <select
              style={styles.select}
              value={throttle.model ?? ""}
              onChange={(e) => {
                const value = e.target.value || undefined;
                const next = models.find((m) => m.value === value);
                const effort =
                  next && throttle.effort && next.efforts.length > 0 && !next.efforts.includes(throttle.effort)
                    ? undefined
                    : throttle.effort;
                saveAgyThrottle({ model: value, effort });
              }}
            >
              <option value="">Keep the current model</option>
              {throttle.model && !chosenModel && (
                <option value={throttle.model}>{throttle.model}</option>
              )}
              {models.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <select
              style={styles.select}
              value={throttle.effort ?? ""}
              onChange={(e) =>
                saveAgyThrottle({ effort: (e.target.value || undefined) as EffortLevel | undefined })
              }
              disabled={Boolean(chosenModel && chosenModel.efforts.length === 0)}
            >
              <option value="">Keep the current effort</option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {EFFORT_LABELS[level]}
                </option>
              ))}
            </select>
          </div>
          {throttle.enabled && !throttle.model && !throttle.effort && (
            <div style={styles.warningBanner}>Choose a model or an effort to switch to.</div>
          )}
          {agyState?.switching && <div style={styles.help}>Switching Antigravity panels…</div>}
          {agyState?.lastSwitch && (
            <SwitchLog
              record={agyState.lastSwitch}
              modelName={modelName}
              panelLabel="every open Antigravity panel"
            />
          )}
        </div>
      </div>
    );
  };

  const renderCodexCard = () => {
    const isActive = activeProvider === "codex";
    const snap = codexState?.snapshot;
    const usage = snap?.usage ?? null;
    const models = snap?.models ?? [];
    const throttle = codexState?.throttle ?? { enabled: false, threshold: 80 };
    const threshold = codexDraft ?? throttle.threshold;
    const primary = usage?.primary;
    const activePct = primary && !primary.expired ? primary.usedPercent : undefined;
    const floor =
      !throttle.enabled && typeof activePct === "number" ? thresholdFloor(activePct) : 1;
    const over =
      throttle.enabled && typeof activePct === "number" && activePct >= threshold;
    const chosenModel = models.find((m) => m.slug === throttle.model);
    const efforts: CodexEffortLevel[] = chosenModel
      ? chosenModel.efforts
      : (["low", "medium", "high", "xhigh", "max", "ultra"] as CodexEffortLevel[]);
    const modelName = (slug?: string) => models.find((m) => m.slug === slug)?.displayName ?? slug;
    const resetText = primary ? resetsAt(primary.resetsAt) : null;

    const onThresholdChange = (value: number) => {
      const next = Math.max(floor, value);
      setCodexDraft(next);
      if (codexPending.current) clearTimeout(codexPending.current.timer);
      codexPending.current = {
        threshold: next,
        timer: setTimeout(() => {
          codexPending.current = null;
          saveCodexThrottle({ threshold: next });
        }, 400),
      };
    };

    return (
      <div key="codex" style={{ ...styles.card, borderLeftColor: "#10a37f" }}>
        <div style={styles.cardHeader}>
          <div style={styles.cardTitleRow}>
            <h3 style={styles.cardTitle}>Codex</h3>
            {isActive && <span style={styles.activeBadge}>Active</span>}
            {snap?.plan && (
              <span style={{ ...styles.planBadge, background: "#10a37f" }}>{snap.plan}</span>
            )}
          </div>
          <div style={styles.accountMeta}>
            <span>
              {snap?.loginStatus || (codexState?.checking ? "Checking…" : "Not logged in")}
            </span>
            {(snap?.currentModel || snap?.currentEffort) && (
              <span style={styles.muted}>
                Default: {[modelName(snap?.currentModel), snap?.currentEffort && CODEX_EFFORT_LABELS[snap.currentEffort]].filter(Boolean).join(" · ")}
              </span>
            )}
          </div>
        </div>

        <div style={styles.subBlock}>
          <div style={styles.usageHeader}>
            <span style={styles.usageLabel}>
              {windowLabel(primary?.windowMinutes)}
              {primary?.expired ? (
                <span style={styles.resetText}>Last recorded window already reset</span>
              ) : (
                resetText && <span style={styles.resetText}>Resets {resetText}</span>
              )}
            </span>
            <span style={{ ...styles.usageValue, color: over ? "#ff6b6b" : "#fff" }}>
              {primary ? `${Math.round(primary.usedPercent)}%` : "–"}
            </span>
          </div>
          <div style={styles.track}>
            <div
              style={{
                ...styles.fill,
                width: `${primary ? (primary.expired ? 0 : primary.usedPercent) : 0}%`,
                background: over ? "#e5534b" : "#10a37f",
              }}
            />
            <div style={{ ...styles.marker, left: `${threshold}%`, opacity: throttle.enabled ? 1 : 0.45 }} />
          </div>
          <input
            type="range"
            min={1}
            max={100}
            step={1}
            value={threshold}
            onChange={(e) => onThresholdChange(Number(e.target.value))}
            style={styles.range}
          />
          <div style={styles.footerRow}>
            <span style={styles.footerText}>
              {usage?.recordedAt
                ? `Last seen in session logs at ${new Date(usage.recordedAt).toLocaleString()}`
                : codexState?.checkedAt
                ? `Checked at ${clock(codexState.checkedAt)}`
                : "Not read yet"}
              {" · "}Read from local Codex logs & config (no token handled).
            </span>
            <span style={{ ...styles.footerText, color: throttle.enabled ? "#ffcc66" : "#aaa", fontWeight: 600 }}>
              Threshold {threshold}%
            </span>
          </div>
          {codexState?.error && !primary && <div style={styles.help}>{codexState.error}</div>}
        </div>

        <div style={styles.subBlock}>
          <label style={styles.checkboxLabel}>
            <input
              type="checkbox"
              checked={throttle.enabled}
              onChange={(e) => saveCodexThrottle({ enabled: e.target.checked })}
            />
            When Codex usage reaches {threshold}%, set default in ~/.codex/config.toml to:
          </label>
          <div style={styles.controlRow}>
            <select
              style={styles.select}
              value={throttle.model ?? ""}
              onChange={(e) => {
                const value = e.target.value || undefined;
                const next = models.find((m) => m.slug === value);
                const effort =
                  next && throttle.effort && !next.efforts.includes(throttle.effort)
                    ? undefined
                    : throttle.effort;
                saveCodexThrottle({ model: value, effort });
              }}
            >
              <option value="">Keep the current model</option>
              {throttle.model && !chosenModel && (
                <option value={throttle.model}>{throttle.model}</option>
              )}
              {models.map((m) => (
                <option key={m.slug} value={m.slug}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <select
              style={styles.select}
              value={throttle.effort ?? ""}
              onChange={(e) =>
                saveCodexThrottle({ effort: (e.target.value || undefined) as CodexEffortLevel | undefined })
              }
              disabled={efforts.length === 0}
            >
              <option value="">Keep the current effort</option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {CODEX_EFFORT_LABELS[level]}
                </option>
              ))}
            </select>
          </div>
          {codexState?.lastSwitch && (
            <SwitchLog
              record={codexState.lastSwitch}
              modelName={modelName}
              panelLabel="Codex default config"
              effortLabel={(effort) =>
                effort ? CODEX_EFFORT_LABELS[effort as CodexEffortLevel] ?? effort : undefined
              }
            />
          )}
        </div>
      </div>
    );
  };

  const renderById: Record<AccountProviderId, () => React.ReactNode> = {
    claude: renderClaudeCard,
    antigravity: renderAntigravityCard,
    codex: renderCodexCard,
  };

  return (
    <div style={styles.panel}>
      <div style={styles.headerRow}>
        <div>
          <h2 style={styles.panelTitle}>Accounts</h2>
          <div style={styles.help}>
            One card per subscription. The active agent in your current VS Code window appears on top.
          </div>
        </div>
        <button style={styles.secondaryBtn} onClick={handleRefreshAll} disabled={anyChecking}>
          {anyChecking ? "Checking…" : "Refresh"}
        </button>
      </div>

      <div style={styles.cards}>
        {cardOrder.map((id) => renderById[id]())}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  panel: {
    background: "#2d2d2d",
    borderRadius: "8px",
    padding: "20px",
  },
  headerRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: "12px",
    marginBottom: "16px",
  },
  panelTitle: { margin: 0, fontSize: "18px" },
  cards: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
  },
  card: {
    background: "#232323",
    border: "1px solid #383838",
    borderLeftWidth: "4px",
    borderRadius: "8px",
    padding: "14px",
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  cardHeader: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  },
  cardTitleRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexWrap: "wrap",
  },
  cardTitle: { margin: 0, fontSize: "16px", color: "#fff" },
  activeBadge: {
    padding: "2px 7px",
    borderRadius: "3px",
    fontSize: "10px",
    fontWeight: 700,
    background: "#2ea043",
    color: "#fff",
    textTransform: "uppercase",
    letterSpacing: "0.03em",
  },
  planBadge: {
    padding: "2px 8px",
    borderRadius: "3px",
    fontSize: "11px",
    fontWeight: 600,
    color: "#fff",
  },
  accountMeta: {
    display: "flex",
    gap: "10px",
    alignItems: "center",
    flexWrap: "wrap",
    fontSize: "13px",
    color: "#ddd",
  },
  subBlock: {
    background: "#1a1a1a",
    borderRadius: "6px",
    padding: "12px",
  },
  muted: { color: "#999", fontSize: "12px" },
  help: { color: "#888", fontSize: "12px", marginTop: "4px" },
  usageHeader: { display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "8px" },
  usageLabel: { fontSize: "13px", color: "#ccc" },
  usageValue: { fontSize: "20px", fontWeight: 600 },
  track: {
    position: "relative",
    height: "12px",
    background: "#333",
    borderRadius: "6px",
    overflow: "hidden",
  },
  fill: { height: "100%", borderRadius: "6px", transition: "width 0.5s ease" },
  marker: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: "2px",
    marginLeft: "-1px",
    background: "#ffcc66",
  },
  range: {
    width: "calc(100% + 16px)",
    margin: "8px -8px 0",
    cursor: "pointer",
    accentColor: "#ffcc66",
  },
  footerRow: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "baseline",
    gap: "12px",
    marginTop: "6px",
    flexWrap: "wrap",
  },
  footerText: { color: "#888", fontSize: "12px" },
  resetText: { color: "#888", fontSize: "12px", marginLeft: "10px" },
  weeklyRow: {
    color: "#aaa",
    fontSize: "12px",
    marginTop: "8px",
    paddingTop: "8px",
    borderTop: "1px solid #2e2e2e",
  },
  checkboxLabel: {
    fontSize: "12px",
    color: "#ccc",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    cursor: "pointer",
    marginBottom: "8px",
  },
  controlRow: { display: "flex", gap: "8px", flexWrap: "wrap" },
  select: {
    padding: "6px 10px",
    background: "#2d2d2d",
    color: "#eee",
    border: "1px solid #444",
    borderRadius: "4px",
    fontSize: "13px",
    minWidth: "200px",
  },
  secondaryBtn: {
    padding: "8px 14px",
    background: "#333",
    border: "1px solid #4a4a4a",
    borderRadius: "4px",
    color: "#ddd",
    cursor: "pointer",
    fontSize: "13px",
  },
  errorBanner: {
    padding: "8px 12px",
    background: "#331111",
    border: "1px solid #662222",
    borderRadius: "4px",
    color: "#ff6666",
    fontSize: "12px",
    marginTop: "8px",
  },
  warningBanner: {
    padding: "8px 12px",
    background: "#332211",
    border: "1px solid #664422",
    borderRadius: "4px",
    color: "#ffaa44",
    fontSize: "12px",
    marginTop: "8px",
  },
  switchLog: { marginTop: "8px", fontSize: "12px", color: "#ccc", display: "grid", gap: "2px" },
};
