import React, { useEffect, useRef, useState } from "react";
import { EFFORT_LABELS, EFFORT_LEVELS, type EffortLevel } from "../core/claude-models";
import { isCurrentUsage, thresholdFloor, type UsageSwitchRecord, type UsageThrottle } from "../core/usage-throttle";
import type { UsageState } from "../core/usage-watcher";

function clock(ms?: number): string {
  return ms ? new Date(ms).toLocaleTimeString() : "";
}

/** "4:20 AM, in 3 h 47 min", with the day when it is a day or more away; null once it has passed. */
function resetsAt(iso?: string): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  const minutes = Math.round((at - Date.now()) / 60000);
  if (!Number.isFinite(at) || minutes < 0) return null;
  const hours = Math.floor(minutes / 60);
  const left =
    hours >= 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
  const when = new Date(at).toLocaleString(
    [],
    hours >= 24 ? { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" } : { hour: "numeric", minute: "2-digit" }
  );
  return `${when}, in ${left}`;
}

function SwitchLog({ record, modelName }: { record: UsageSwitchRecord; modelName: (value?: string) => string | undefined }) {
  const target = [modelName(record.model), record.effort && EFFORT_LABELS[record.effort]].filter(Boolean).join(" · ");
  const when = `At ${clock(record.at)} (${Math.round(record.percent)}% usage)`;
  if (record.results.length === 0) {
    return <div style={{ ...styles.switchLog, color: "#ff6b6b" }}>{`${when}, couldn't switch: ${record.error ?? "unknown error"}`}</div>;
  }
  const allOk = record.results.every((result) => result.ok);
  return (
    <div style={styles.switchLog}>
      <div>{`${when}, ${allOk ? "switched every open Claude Code panel" : "tried to switch the Claude Code panels"} to ${target}:`}</div>
      {record.results.map((result, index) => (
        <div key={index} style={{ color: result.ok ? "#7ee787" : "#ff6b6b" }}>
          {result.window ? `${result.window}: ` : ""}
          {result.detail}
        </div>
      ))}
    </div>
  );
}

export default function AccountsTab() {
  const [state, setState] = useState<UsageState | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  // A threshold the user dragged to that isn't saved yet
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; threshold: number } | null>(null);

  const saveThrottle = (patch: Partial<UsageThrottle>) => {
    if (pending.current) {
      clearTimeout(pending.current.timer);
      patch = { threshold: pending.current.threshold, ...patch };
      pending.current = null;
    }
    const saved = patch.threshold;
    window.electronAPI
      .setUsageThrottle(patch)
      .then((next: UsageState) => {
        setState(next);
        setDraft((current) => (current === saved ? null : current));
      })
      .catch(() => {});
  };

  useEffect(() => {
    window.electronAPI.onClaudeUsageUpdated((next: UsageState) => setState(next));
    window.electronAPI.getClaudeUsage().then((current: UsageState) => setState(current)).catch(() => {});
    window.electronAPI.setClaudeUsageViewing(true).catch(() => {});
    return () => {
      window.electronAPI.removeClaudeUsageListeners();
      // Leaving the tab right after dragging still saves the new threshold.
      if (pending.current) {
        clearTimeout(pending.current.timer);
        window.electronAPI.setUsageThrottle({ threshold: pending.current.threshold }).catch(() => {});
        pending.current = null;
      }
      window.electronAPI.setClaudeUsageViewing(false).catch(() => {});
    };
  }, []);

  if (!state) {
    return <div style={styles.panel}>Reading Claude Code…</div>;
  }

  const { account, usage, throttle, models, lastSwitch } = state;
  const currentUsage = isCurrentUsage(usage, Date.now()) ? usage : null;
  const threshold = draft ?? throttle.threshold;
  // While the box is unticked, the threshold can't go below usage.
  const floor = !throttle.enabled && currentUsage ? thresholdFloor(currentUsage.fiveHourPercent) : 1;
  const over = throttle.enabled && currentUsage !== null && currentUsage.fiveHourPercent >= threshold;
  const chosenModel = models.find((model) => model.value === throttle.model);
  const efforts: EffortLevel[] = chosenModel ? chosenModel.efforts : [...EFFORT_LEVELS];
  const modelName = (value?: string) => models.find((model) => model.value === value)?.displayName ?? value;

  const onThresholdChange = (value: number) => {
    const next = Math.max(floor, value);
    setDraft(next);
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = {
      threshold: next,
      timer: setTimeout(() => {
        pending.current = null;
        saveThrottle({ threshold: next });
      }, 400),
    };
  };

  const hasAccount = account && (account.email || account.organization || account.plan);
  const fiveHourReset = resetsAt(currentUsage?.fiveHourResetsAt);
  const weeklyReset = resetsAt(currentUsage?.weeklyResetsAt);

  return (
    <div style={styles.panel}>
      <div style={styles.headerRow}>
        <h2 style={styles.panelTitle}>Accounts</h2>
        <button
          style={styles.secondaryBtn}
          onClick={() => window.electronAPI.refreshClaudeUsage().then(setState).catch(() => {})}
          disabled={state.checking}
        >
          {state.checking ? "Checking…" : "Refresh"}
        </button>
      </div>

      <section style={styles.section}>
        <h3 style={styles.sectionTitle}>Claude Code</h3>
        {hasAccount ? (
          <div style={styles.accountRow}>
            {account.email && <span>{account.email}</span>}
            {account.organization && <span style={styles.muted}>{account.organization}</span>}
            {account.plan && <span style={styles.planBadge}>{account.plan}</span>}
          </div>
        ) : (
          <div style={styles.muted}>
            {account
              ? "Claude Code isn't logged in."
              : state.checking
                ? "Reading the login from Claude Code…"
                : "Not read yet."}
          </div>
        )}
        <div style={styles.help}>Read from Claude Code itself. Reprompty never handles the login.</div>
      </section>

      <section style={styles.section}>
        <div style={styles.usageHeader}>
          <span style={styles.usageLabel}>
            5-hour usage
            {fiveHourReset && <span style={styles.resetText}>Resets at {fiveHourReset}</span>}
          </span>
          <span style={{ ...styles.usageValue, color: over ? "#ff6b6b" : "#fff" }}>
            {usage ? `${Math.round(usage.fiveHourPercent)}%` : "–"}
          </span>
        </div>
        <div style={styles.track}>
          <div
            style={{ ...styles.fill, width: `${usage?.fiveHourPercent ?? 0}%`, background: over ? "#e5534b" : "#4a9eff" }}
          />
          <div style={{ ...styles.marker, left: `${threshold}%`, opacity: throttle.enabled ? 1 : 0.45 }} />
        </div>
        <input
          id="throttle-threshold"
          type="range"
          min={1}
          max={100}
          step={1}
          value={threshold}
          onChange={(event) => onThresholdChange(Number(event.target.value))}
          style={styles.range}
        />
        <div style={styles.footerRow}>
          <span style={styles.footerText}>
            {state.checkedAt
              ? `Checked at ${clock(state.checkedAt)}, refreshes every minute.`
              : state.checking
                ? "Reading the usage…"
                : "Not read yet."}
          </span>
          <label htmlFor="throttle-threshold" style={styles.footerText}>
            Throttle threshold{" "}
            <span style={{ ...styles.thresholdValue, color: throttle.enabled ? "#ffcc66" : "#aaa" }}>{threshold}%</span>
          </label>
        </div>
        {currentUsage?.weeklyPercent !== undefined && (
          <div style={styles.weeklyRow}>
            {`Weekly usage ${Math.round(currentUsage.weeklyPercent)}%`}
            {weeklyReset && `, resets ${weeklyReset}`}
          </div>
        )}
        {state.error && <div style={styles.errorBanner}>{state.error}</div>}
      </section>

      <section style={styles.section}>
        <label style={styles.checkboxLabel}>
          <input
            type="checkbox"
            checked={throttle.enabled}
            onChange={(event) => saveThrottle({ enabled: event.target.checked })}
          />
          When 5-hour usage reaches the throttle threshold ({threshold}%), switch every open Claude Code panel to:
        </label>
        <div style={styles.controlRow}>
          <select
            style={styles.select}
            value={throttle.model ?? ""}
            onChange={(event) => {
              const value = event.target.value || undefined;
              const next = models.find((model) => model.value === value);
              // Drop an effort the new model doesn't offer.
              const effort = next && throttle.effort && !next.efforts.includes(throttle.effort) ? undefined : throttle.effort;
              saveThrottle({ model: value, effort });
            }}
          >
            <option value="">Keep the current model</option>
            {throttle.model && !chosenModel && (
              <option value={throttle.model}>
                {models.length > 0 ? `${throttle.model} (not in Claude Code's list)` : throttle.model}
              </option>
            )}
            {models.map((model) => (
              <option key={model.value} value={model.value}>
                {model.displayName}
              </option>
            ))}
          </select>
          <select
            style={styles.select}
            value={throttle.effort ?? ""}
            onChange={(event) =>
              saveThrottle({ effort: (event.target.value || undefined) as EffortLevel | undefined })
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
        <div style={styles.help}>
          It switches once per 5-hour window, through each panel's model picker, the same as picking by hand, so the
          model also becomes Claude Code's default for new sessions. While the box is unticked, the threshold never sits
          below your usage: set it to your usage to switch as soon as you tick the box. Unticking re-arms the switch.
        </div>
        {throttle.enabled && !throttle.model && !throttle.effort && (
          <div style={styles.warningBanner}>Choose a model or an effort to switch to.</div>
        )}
        {state.switching && <div style={styles.help}>Switching the Claude Code panels…</div>}
        {lastSwitch && <SwitchLog record={lastSwitch} modelName={modelName} />}
      </section>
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
    alignItems: "center",
    marginBottom: "16px",
  },
  panelTitle: { margin: 0, fontSize: "18px" },
  section: {
    background: "#1e1e1e",
    borderRadius: "6px",
    padding: "14px",
    marginBottom: "12px",
  },
  sectionTitle: { margin: "0 0 8px 0", fontSize: "15px" },
  accountRow: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", fontSize: "14px" },
  planBadge: {
    padding: "2px 8px",
    borderRadius: "3px",
    fontSize: "11px",
    fontWeight: 600,
    background: "#4a9eff",
    color: "#fff",
  },
  muted: { color: "#999", fontSize: "13px" },
  help: { color: "#888", fontSize: "12px", marginTop: "6px" },
  usageHeader: { display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "8px" },
  usageLabel: { fontSize: "14px", color: "#ccc" },
  usageValue: { fontSize: "22px", fontWeight: 600 },
  track: {
    position: "relative",
    height: "14px",
    background: "#333",
    borderRadius: "7px",
    overflow: "hidden",
  },
  fill: { height: "100%", borderRadius: "7px", transition: "width 0.6s ease" },
  marker: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: "2px",
    marginLeft: "-1px",
    background: "#ffcc66",
  },
  // The thumb's centre only travels from half its width to the width minus half; widening the
  // slider by one thumb (16 px) lines the thumb up with the marker on the bar above.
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
  },
  footerText: { color: "#888", fontSize: "12px" },
  resetText: { color: "#888", fontSize: "12px", marginLeft: "10px" },
  weeklyRow: { color: "#aaa", fontSize: "13px", marginTop: "10px", paddingTop: "10px", borderTop: "1px solid #333" },
  thresholdValue: { fontSize: "15px", fontWeight: 600 },
  checkboxLabel: {
    fontSize: "13px",
    color: "#ccc",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    cursor: "pointer",
    marginBottom: "10px",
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
    fontSize: "13px",
    marginTop: "10px",
  },
  warningBanner: {
    padding: "8px 12px",
    background: "#332211",
    border: "1px solid #664422",
    borderRadius: "4px",
    color: "#ffaa44",
    fontSize: "13px",
    marginTop: "10px",
  },
  switchLog: { marginTop: "10px", fontSize: "12px", color: "#ccc", display: "grid", gap: "2px" },
};
