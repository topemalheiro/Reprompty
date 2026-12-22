import React, { useEffect, useState } from "react";

export interface ActivityInfo {
  id: string;
  name: string;
  description: string;
  icon: string;
  state: number;
  isCurrent: boolean;
}

export interface PresetWindowItem {
  id: string;
  app: "code" | "app";
  label?: string;
  folderPath?: string;
  command?: string;
  resourceClass?: string;
  desktopName: string;
  activityName?: string;
  windowTitleHint: string;
  geometry?: {
    x: number;
    y: number;
    width: number;
    height: number;
    maximizeMode?: number;
    minimized?: boolean;
  };
  sidePanelFraction?: number;
  enabled?: boolean;
  skipAutostart?: boolean;
}

export interface ActivityPresetSummary {
  name: string;
  version: number;
  createdAt: string;
  updatedAt?: string;
  activityId?: string;
  activityName?: string;
  loadOnStartup: boolean;
  desktopCount: number;
  editorCount: number;
  appCount: number;
  enabledCount: number;
  skippedAutostartCount: number;
  windows: PresetWindowItem[];
}

interface ActivitiesPresetsSectionProps {
  onStatus: (message: string) => void;
  onAfterLoad?: () => void;
}

function formatDesktop(name: string): string {
  if (!name) return "";
  return /^desktop\b/i.test(name) ? name : `Desktop ${name}`;
}

// Remember the dropdown selection across tab switches within the app session.
let rememberedActivityScope = "all";

export default function ActivitiesPresetsSection({
  onStatus,
  onAfterLoad,
}: ActivitiesPresetsSectionProps) {
  const [activitiesSupported, setActivitiesSupported] = useState(false);
  const [activities, setActivities] = useState<ActivityInfo[]>([]);
  const [presets, setPresets] = useState<ActivityPresetSummary[]>([]);
  const [lastSession, setLastSession] = useState<ActivityPresetSummary | null>(null);
  const [restoreOnStartup, setRestoreOnStartup] = useState(false);

  const [presetName, setPresetName] = useState("");
  const [selectedActivity, setSelectedActivityState] = useState(rememberedActivityScope);
  const setSelectedActivity = (value: string) => {
    rememberedActivityScope = value;
    setSelectedActivityState(value);
  };
  const [includeApps, setIncludeApps] = useState(true);
  const [skipAutostart, setSkipAutostart] = useState(true);
  const [newLoadOnStartup, setNewLoadOnStartup] = useState(true);
  const [expandedPreset, setExpandedPreset] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    try {
      const [actRes, presetRes] = await Promise.all([
        window.electronAPI.listActivities(),
        window.electronAPI.listActivityPresets(),
      ]);
      const nextActivities = Array.isArray(actRes?.activities) ? actRes.activities : [];
      setActivitiesSupported(Boolean(actRes?.supported));
      setActivities(nextActivities);
      if (
        rememberedActivityScope !== "all" &&
        rememberedActivityScope !== "current" &&
        !nextActivities.some((a) => a.id === rememberedActivityScope)
      ) {
        rememberedActivityScope = "all";
        setSelectedActivityState("all");
      }
      setRestoreOnStartup(Boolean(presetRes?.restorePresetsOnStartup));
      setLastSession(presetRes?.lastSession ?? null);
      setPresets(Array.isArray(presetRes?.presets) ? presetRes.presets : []);
    } catch (err) {
      onStatus(`Failed to load activities presets: ${err}`);
    }
  };

  useEffect(() => {
    void refresh();
    window.electronAPI.onLastSessionUpdated((summary) => {
      setLastSession(summary);
    });
    return () => {
      window.electronAPI.removeLastSessionListener();
    };
  }, []);

  const resolveSelectedActivityArg = (): { arg?: string; fallbackName: string } => {
    if (!activitiesSupported || selectedActivity === "all") {
      return { arg: undefined, fallbackName: "All Activities" };
    }
    if (selectedActivity === "current") {
      const current = activities.find((a) => a.isCurrent);
      return current
        ? { arg: current.id, fallbackName: current.name }
        : { arg: undefined, fallbackName: "Workspace" };
    }
    const found = activities.find((a) => a.id === selectedActivity);
    return found
      ? { arg: found.id, fallbackName: found.name }
      : { arg: selectedActivity, fallbackName: selectedActivity };
  };

  const handleSave = async () => {
    const resolved = resolveSelectedActivityArg();
    const name = presetName.trim() || resolved.fallbackName;
    if (!name) {
      onStatus("Enter a preset name");
      return;
    }
    setBusy(true);
    try {
      const res = await window.electronAPI.saveActivityPreset({
        name,
        activity: resolved.arg,
        includeApps,
        skipAutostart,
        loadOnStartup: newLoadOnStartup,
      });
      if (res?.success) {
        const count = res.preset?.windows?.length ?? 0;
        onStatus(`Saved preset "${name}" (${count} window${count === 1 ? "" : "s"})`);
        setPresetName("");
        await refresh();
      } else {
        onStatus(`Failed to save preset: ${res?.error || "unknown"}`);
      }
    } catch (err) {
      onStatus(`Error saving preset: ${err}`);
    } finally {
      setBusy(false);
    }
  };

  const handleLoad = async (name: string) => {
    setBusy(true);
    onStatus(`Loading preset "${name}"...`);
    try {
      const res = await window.electronAPI.loadActivityPreset({ name, skipAutostart: true });
      if (res?.success) {
        const parts = [`spawned ${res.spawned}`, `snapped ${res.snapped}`];
        if (res.skippedAlreadyOpen > 0) parts.push(`${res.skippedAlreadyOpen} already open`);
        if (res.skippedAutostart > 0) parts.push(`${res.skippedAutostart} autostart skipped`);
        onStatus(`Loaded "${name}" (${parts.join(", ")})`);
        onAfterLoad?.();
      } else {
        onStatus(`Failed to load "${name}": ${res?.errors?.join(", ") || "unknown"}`);
      }
    } catch (err) {
      onStatus(`Error loading preset: ${err}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (name: string) => {
    try {
      const res = await window.electronAPI.deleteActivityPreset(name);
      if (res?.success) {
        onStatus(`Deleted preset "${name}"`);
        if (expandedPreset === name) setExpandedPreset(null);
        await refresh();
      } else {
        onStatus(`Failed to delete preset: ${res?.error || "unknown"}`);
      }
    } catch (err) {
      onStatus(`Error deleting preset: ${err}`);
    }
  };

  const handleToggleGlobalStartup = async (enabled: boolean) => {
    try {
      const res = await window.electronAPI.setRestorePresetsOnStartup(enabled);
      setRestoreOnStartup(Boolean(res?.restorePresetsOnStartup));
      onStatus(
        enabled
          ? "Enabled automatic session snapshot & reboot restore"
          : "Disabled automatic session snapshot & reboot restore"
      );
    } catch (err) {
      onStatus(`Error updating startup setting: ${err}`);
    }
  };

  const handleTogglePresetStartup = async (name: string, enabled: boolean) => {
    try {
      const res = await window.electronAPI.setPresetLoadOnStartup(name, enabled);
      if (res?.success) {
        setPresets((prev) =>
          prev.map((p) => (p.name === name ? { ...p, loadOnStartup: enabled } : p))
        );
        onStatus(`${enabled ? "Enabled" : "Disabled"} startup restore for "${name}"`);
      }
    } catch (err) {
      onStatus(`Error updating preset: ${err}`);
    }
  };

  const handleToggleWindow = async (presetNameValue: string, windowId: string, enabled: boolean) => {
    try {
      const res = await window.electronAPI.setPresetWindowEnabled(
        presetNameValue,
        windowId,
        enabled
      );
      if (res?.success && res.preset) {
        setPresets((prev) =>
          prev.map((p) => (p.name === presetNameValue ? res.preset! : p))
        );
      }
    } catch (err) {
      onStatus(`Error updating window toggle: ${err}`);
    }
  };

  const handleRestoreNow = async () => {
    setBusy(true);
    onStatus("Restoring all enabled startup presets...");
    try {
      const res = await window.electronAPI.restoreStartupPresetsNow();
      const count = res?.presets?.length ?? 0;
      onStatus(
        count > 0
          ? `Restored ${count} preset${count === 1 ? "" : "s"}: ${res.presets.join(", ")}`
          : "No presets have 'Load on startup' checked"
      );
      onAfterLoad?.();
    } catch (err) {
      onStatus(`Error restoring startup presets: ${err}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={styles.section}>
      <div style={styles.header}>
        <div>
          <h3 style={styles.title}>Activities Presets</h3>
          <div style={styles.hint}>
            Snapshot a KDE Activity (or everything), choose which presets restore after reboot, and
            skip apps that already autostart.
          </div>
        </div>
        <div style={styles.headerActions}>
          <button
            type="button"
            style={styles.secondaryBtn}
            onClick={() => void handleRestoreNow()}
            disabled={busy}
          >
            Restore Enabled
          </button>
          <button
            type="button"
            style={styles.secondaryBtn}
            onClick={() => void refresh()}
            disabled={busy}
          >
            Refresh
          </button>
        </div>
      </div>

      <div style={styles.globalToggleBox}>
        <label style={styles.globalToggle}>
          <input
            type="checkbox"
            checked={restoreOnStartup}
            onChange={(e) => void handleToggleGlobalStartup(e.target.checked)}
          />
          <span>
            Auto-restore my last session after reboot (no manual Save needed) + checked presets
          </span>
        </label>
        {(restoreOnStartup || lastSession) && (
          <div style={styles.autoSessionMeta}>
            {lastSession
              ? `Last auto-snapshot at ${new Date(lastSession.updatedAt || lastSession.createdAt).toLocaleTimeString()} · ${lastSession.editorCount} VS Code${lastSession.appCount > 0 ? `, ${lastSession.appCount} app${lastSession.appCount === 1 ? "" : "s"}` : ""}${lastSession.skippedAutostartCount > 0 ? ` (${lastSession.skippedAutostartCount} autostart skipped)` : ""} · updates every 20s while ticked`
              : "Capturing your current session automatically…"}
          </div>
        )}
      </div>

      <div style={styles.saveForm}>
        <div style={styles.saveRow}>
          <input
            style={styles.input}
            placeholder="Preset name (blank uses selected Activity)"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
          />
          {activitiesSupported && (
            <select
              style={styles.select}
              value={selectedActivity}
              onChange={(e) => setSelectedActivity(e.target.value)}
            >
              <option value="all">All Activities</option>
              <option value="current">
                Current Activity
                {activities.find((a) => a.isCurrent)
                  ? ` (${activities.find((a) => a.isCurrent)!.name})`
                  : ""}
              </option>
              {activities.map((act) => (
                <option key={act.id} value={act.id}>
                  {act.name}
                  {act.isCurrent ? " (current)" : ""}
                </option>
              ))}
            </select>
          )}
        </div>

        <div style={styles.optionsRow}>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={includeApps}
              onChange={(e) => setIncludeApps(e.target.checked)}
            />
            <span>Include browsers & other apps</span>
          </label>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={skipAutostart}
              onChange={(e) => setSkipAutostart(e.target.checked)}
            />
            <span>Skip autostart apps</span>
          </label>
          <label style={styles.checkLabel}>
            <input
              type="checkbox"
              checked={newLoadOnStartup}
              onChange={(e) => setNewLoadOnStartup(e.target.checked)}
            />
            <span>Load on startup</span>
          </label>
          <button
            type="button"
            style={styles.btn}
            onClick={() => void handleSave()}
            disabled={busy}
          >
            Save Preset
          </button>
        </div>
      </div>

      <div style={styles.list}>
        {presets.length === 0 ? (
          <p style={styles.empty}>No saved Activities Presets yet</p>
        ) : (
          presets.map((preset) => {
            const isExpanded = expandedPreset === preset.name;
            const summaryParts = [
              `${preset.editorCount} VS Code`,
              preset.appCount > 0 ? `${preset.appCount} app${preset.appCount === 1 ? "" : "s"}` : "",
              preset.desktopCount > 0
                ? `${preset.desktopCount} desktop${preset.desktopCount === 1 ? "" : "s"}`
                : "",
              preset.skippedAutostartCount > 0
                ? `${preset.skippedAutostartCount} autostart`
                : "",
            ].filter(Boolean);

            return (
              <div key={preset.name} style={styles.card}>
                <div style={styles.cardTop}>
                  <div style={styles.cardInfo}>
                    <div style={styles.cardTitleRow}>
                      <strong style={styles.cardTitle}>{preset.name}</strong>
                      {preset.activityName && (
                        <span style={styles.activityBadge}>{preset.activityName}</span>
                      )}
                      {preset.version < 2 && <span style={styles.legacyBadge}>legacy</span>}
                    </div>
                    <div style={styles.cardMeta}>{summaryParts.join(" · ")}</div>
                  </div>
                  <div style={styles.cardActions}>
                    <label
                      style={styles.startupLabel}
                      title="Automatically restore this preset when Reprompty starts"
                    >
                      <input
                        type="checkbox"
                        checked={preset.loadOnStartup}
                        onChange={(e) =>
                          void handleTogglePresetStartup(preset.name, e.target.checked)
                        }
                      />
                      <span>Startup</span>
                    </label>
                    <button
                      type="button"
                      style={styles.secondaryBtn}
                      onClick={() => setExpandedPreset(isExpanded ? null : preset.name)}
                    >
                      {isExpanded ? "Hide" : "Details"}
                    </button>
                    <button
                      type="button"
                      style={styles.btn}
                      onClick={() => void handleLoad(preset.name)}
                      disabled={busy}
                    >
                      Load
                    </button>
                    <button
                      type="button"
                      style={styles.dangerBtn}
                      onClick={() => void handleDelete(preset.name)}
                      disabled={busy}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div style={styles.details}>
                    {preset.windows.length === 0 ? (
                      <div style={styles.emptySmall}>No windows saved in this preset</div>
                    ) : (
                      preset.windows.map((win) => (
                        <label key={win.id} style={styles.windowRow}>
                          <input
                            type="checkbox"
                            checked={win.enabled !== false}
                            onChange={(e) =>
                              void handleToggleWindow(preset.name, win.id, e.target.checked)
                            }
                          />
                          <span style={styles.windowLabel}>
                            <span style={win.app === "code" ? styles.codeTag : styles.appTag}>
                              {win.app === "code" ? "VS Code" : win.resourceClass || "App"}
                            </span>{" "}
                            <strong style={{ color: win.enabled === false ? "#777" : "#eee" }}>
                              {win.label || win.windowTitleHint}
                            </strong>
                            {win.desktopName && (
                              <span style={styles.winMeta}>
                                {" · "}
                                {formatDesktop(win.desktopName)}
                              </span>
                            )}
                            {win.activityName && !preset.activityName && (
                              <span style={styles.winMeta}> · {win.activityName}</span>
                            )}
                            {win.geometry && (
                              <span style={styles.winMeta}>
                                {" · "}
                                {win.geometry.width}×{win.geometry.height}
                              </span>
                            )}
                            {win.skipAutostart && (
                              <span style={styles.autoTag}>
                                {win.enabled === false ? "autostart skipped" : "autostart (snap only)"}
                              </span>
                            )}
                          </span>
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  section: {
    marginBottom: "24px",
    padding: "16px",
    background: "#242424",
    border: "1px solid #383838",
    borderRadius: "8px",
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: "12px",
    flexWrap: "wrap",
    marginBottom: "12px",
  },
  title: {
    margin: 0,
    fontSize: "15px",
    color: "#fff",
  },
  hint: {
    color: "#888",
    fontSize: "12px",
    marginTop: "4px",
  },
  headerActions: {
    display: "flex",
    gap: "8px",
  },
  globalToggleBox: {
    padding: "8px 10px",
    background: "#1c1c1c",
    border: "1px solid #333",
    borderRadius: "6px",
    marginBottom: "12px",
  },
  globalToggle: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: "12px",
    color: "#ddd",
    cursor: "pointer",
  },
  autoSessionMeta: {
    color: "#888",
    fontSize: "11px",
    marginTop: "5px",
    marginLeft: "22px",
  },
  saveForm: {
    background: "#1e1e1e",
    border: "1px solid #333",
    borderRadius: "6px",
    padding: "12px",
    marginBottom: "14px",
  },
  saveRow: {
    display: "flex",
    gap: "8px",
    flexWrap: "wrap",
    marginBottom: "10px",
  },
  input: {
    flex: "1 1 220px",
    padding: "8px 10px",
    background: "#141414",
    border: "1px solid #3d3d3d",
    borderRadius: "4px",
    color: "#fff",
    fontSize: "13px",
  },
  select: {
    flex: "0 1 240px",
    padding: "8px 10px",
    background: "#141414",
    border: "1px solid #3d3d3d",
    borderRadius: "4px",
    color: "#fff",
    fontSize: "13px",
  },
  optionsRow: {
    display: "flex",
    alignItems: "center",
    gap: "14px",
    flexWrap: "wrap",
  },
  checkLabel: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: "12px",
    color: "#ccc",
    cursor: "pointer",
  },
  btn: {
    marginLeft: "auto",
    padding: "7px 14px",
    background: "#4a9eff",
    border: "none",
    borderRadius: "4px",
    color: "#fff",
    cursor: "pointer",
    fontSize: "12px",
    fontWeight: 500,
  },
  secondaryBtn: {
    padding: "6px 11px",
    background: "#333",
    border: "1px solid #4a4a4a",
    borderRadius: "4px",
    color: "#eee",
    cursor: "pointer",
    fontSize: "12px",
  },
  dangerBtn: {
    padding: "6px 11px",
    background: "#3a1f1f",
    border: "1px solid #6b3434",
    borderRadius: "4px",
    color: "#ff8c8c",
    cursor: "pointer",
    fontSize: "12px",
  },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  empty: {
    color: "#777",
    fontSize: "12px",
    margin: "4px 0",
  },
  emptySmall: {
    color: "#777",
    fontSize: "12px",
  },
  card: {
    background: "#1e1e1e",
    border: "1px solid #333",
    borderRadius: "6px",
    padding: "10px 12px",
  },
  cardTop: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "12px",
    flexWrap: "wrap",
  },
  cardInfo: {
    minWidth: 0,
    flex: "1 1 200px",
  },
  cardTitleRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexWrap: "wrap",
  },
  cardTitle: {
    color: "#fff",
    fontSize: "14px",
  },
  activityBadge: {
    background: "#3a2e55",
    color: "#d4c3ff",
    border: "1px solid #57447f",
    borderRadius: "4px",
    padding: "1px 6px",
    fontSize: "10px",
    fontWeight: 600,
  },
  legacyBadge: {
    background: "#3b3522",
    color: "#e3c96e",
    borderRadius: "4px",
    padding: "1px 6px",
    fontSize: "10px",
  },
  cardMeta: {
    color: "#888",
    fontSize: "11px",
    marginTop: "3px",
  },
  cardActions: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    flexWrap: "wrap",
  },
  startupLabel: {
    display: "flex",
    alignItems: "center",
    gap: "5px",
    fontSize: "12px",
    color: "#ccc",
    cursor: "pointer",
    marginRight: "4px",
  },
  details: {
    marginTop: "10px",
    paddingTop: "10px",
    borderTop: "1px solid #2f2f2f",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  windowRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: "12px",
    color: "#ccc",
    cursor: "pointer",
  },
  windowLabel: {
    wordBreak: "break-word",
  },
  codeTag: {
    background: "#1f3a5c",
    color: "#8cc5ff",
    borderRadius: "3px",
    padding: "1px 5px",
    fontSize: "10px",
  },
  appTag: {
    background: "#2e3c2f",
    color: "#9fd6a2",
    borderRadius: "3px",
    padding: "1px 5px",
    fontSize: "10px",
  },
  autoTag: {
    marginLeft: "6px",
    background: "#3b2c1a",
    color: "#f0b86c",
    borderRadius: "3px",
    padding: "1px 5px",
    fontSize: "10px",
  },
  winMeta: {
    color: "#777",
    fontSize: "11px",
  },
};
