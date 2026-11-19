import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaudeCodeSnapshot } from "../src/core/claude-code.ts";
import type { PanelSwitchOutcome } from "../src/core/claude-panel-model.ts";
import type { UsageSwitchRecord, UsageThrottle } from "../src/core/usage-throttle.ts";
import { UsageWatcher } from "../src/core/usage-watcher.ts";

const NOW = Date.parse("2026-11-18T22:00:00Z");
const RESET = "2026-11-19T00:30:00+00:00";
const ON: UsageThrottle = { enabled: true, threshold: 80, model: "sonnet", effort: "high" };
const PANEL_OK: PanelSwitchOutcome = { window: "Work", ok: true, detail: "Sonnet 5.5 · High" };

function snapshot(percent: number): ClaudeCodeSnapshot {
  return {
    account: { email: "someone@example.com", plan: "Claude Max" },
    models: [{ value: "sonnet", displayName: "Sonnet 5.5", description: "", efforts: ["high"] }],
    usage: { fiveHourPercent: percent, fiveHourResetsAt: RESET },
  };
}

function makeWatcher(options: { percents?: number[]; throttle?: UsageThrottle; lastSwitch?: UsageSwitchRecord | null } = {}) {
  const percents = [...(options.percents ?? [])];
  let saved: UsageThrottle = options.throttle ?? ON;
  let savedSwitch = options.lastSwitch ?? null;
  const deps = {
    fetchSnapshot: vi.fn(async () => snapshot(percents.shift() ?? 0)),
    switchPanels: vi.fn(async (_choice: unknown, _onRecheck: (outcome: PanelSwitchOutcome) => void) => [PANEL_OK]),
    loadThrottle: () => saved,
    saveThrottle: vi.fn((throttle: UsageThrottle) => {
      saved = throttle;
    }),
    loadLastSwitch: () => savedSwitch,
    saveLastSwitch: vi.fn((record: UsageSwitchRecord) => {
      savedSwitch = record;
    }),
    onChange: vi.fn(),
    now: () => NOW,
  };
  const watcher = new UsageWatcher(deps);
  return { watcher, deps, saved: () => saved, savedSwitch: () => savedSwitch };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("UsageWatcher", () => {
  it("publishes the account, models and usage it reads", async () => {
    const { watcher, deps } = makeWatcher({ percents: [12] });
    const state = await watcher.refresh();
    expect(state).toMatchObject({ usage: { fiveHourPercent: 12 }, account: { plan: "Claude Max" }, checkedAt: NOW, checking: false });
    expect(state.models.map((model) => model.value)).toEqual(["sonnet"]);
    expect(deps.onChange).toHaveBeenCalled();
  });

  it("switches the panels once when usage reaches the threshold", async () => {
    const { watcher, deps } = makeWatcher({ percents: [50, 81, 90] });
    await watcher.refresh();
    expect(deps.switchPanels).not.toHaveBeenCalled();
    await watcher.refresh();
    await watcher.refresh();
    expect(deps.switchPanels).toHaveBeenCalledTimes(1);
    expect(deps.switchPanels.mock.calls[0][0]).toEqual({ modelName: "Sonnet 5.5", effort: "high" });
    expect(watcher.getState().lastSwitch).toMatchObject({ percent: 81, model: "sonnet", results: [PANEL_OK] });
  });

  it("pushes an unticked threshold up to usage and saves it", async () => {
    const { watcher, deps, saved } = makeWatcher({ percents: [55, 30], throttle: { enabled: false, threshold: 50 } });
    await watcher.refresh();
    expect(saved().threshold).toBe(55);
    expect(watcher.getState().throttle.threshold).toBe(55);
    await watcher.refresh();
    expect(deps.saveThrottle).toHaveBeenCalledTimes(1);
  });

  it("snaps a threshold dragged below usage while unticked", async () => {
    const { watcher, saved } = makeWatcher({ percents: [45], throttle: { enabled: false, threshold: 60 } });
    await watcher.refresh();
    await watcher.setThrottle({ threshold: 20 });
    expect(saved().threshold).toBe(45);
  });

  it("switches at once when the box is ticked with the threshold at usage", async () => {
    const { watcher, deps } = makeWatcher({ percents: [90], throttle: { ...ON, enabled: false } });
    await watcher.refresh();
    expect(watcher.getState().throttle.threshold).toBe(90);
    await watcher.setThrottle({ enabled: true });
    expect(deps.switchPanels).toHaveBeenCalledTimes(1);
  });

  it("doesn't switch when the box is ticked with the threshold above usage", async () => {
    const { watcher, deps } = makeWatcher({ percents: [50], throttle: { ...ON, enabled: false, threshold: 70 } });
    await watcher.refresh();
    await watcher.setThrottle({ enabled: true });
    expect(deps.switchPanels).not.toHaveBeenCalled();
  });

  it("acts at once when a ticked threshold is dragged below usage", async () => {
    const { watcher, deps } = makeWatcher({ percents: [50] });
    await watcher.refresh();
    await watcher.setThrottle({ threshold: 40 });
    expect(deps.switchPanels).toHaveBeenCalledTimes(1);
  });

  it("doesn't overwrite a change saved while a check runs", async () => {
    let finish: (value: ClaudeCodeSnapshot) => void = () => {};
    const { watcher, deps, saved } = makeWatcher({ throttle: { enabled: false, threshold: 90 } });
    deps.fetchSnapshot.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const check = watcher.refresh();
    const ticked = watcher.setThrottle({ enabled: true, model: "sonnet" });
    finish(snapshot(30));
    await Promise.all([check, ticked]);
    expect(saved()).toEqual({ enabled: true, threshold: 90, model: "sonnet" });
  });

  it("keeps the last usage when a check fails", async () => {
    const { watcher, deps } = makeWatcher({ percents: [30] });
    await watcher.refresh();
    deps.fetchSnapshot.mockRejectedValueOnce(new Error("Claude Code didn't answer within 20 s"));
    const state = await watcher.refresh();
    expect(state).toMatchObject({ usage: { fiveHourPercent: 30 }, error: "Claude Code didn't answer within 20 s" });
  });

  it("tries again at the next check when no panel was reached", async () => {
    const { watcher, deps } = makeWatcher({ percents: [85, 86] });
    deps.switchPanels.mockResolvedValueOnce([]);
    await watcher.refresh();
    expect(watcher.getState().lastSwitch).toMatchObject({ results: [], error: "No Claude Code panel is open" });
    await watcher.refresh();
    expect(deps.switchPanels).toHaveBeenCalledTimes(2);
    expect(watcher.getState().lastSwitch).toMatchObject({ results: [PANEL_OK] });
  });

  it("doesn't switch to a model Claude Code doesn't offer, and says why", async () => {
    const { watcher, deps } = makeWatcher({ percents: [85], throttle: { ...ON, model: "gpt-5" } });
    await watcher.refresh();
    expect(deps.switchPanels).not.toHaveBeenCalled();
    expect(watcher.getState().lastSwitch?.error).toMatch(/^Unknown model "gpt-5"/);
  });

  it("re-arms the switch when the box is unticked, also after a restart", async () => {
    const first = makeWatcher({ percents: [85] });
    await first.watcher.refresh();
    expect(first.savedSwitch()?.key).toBeTruthy();
    await first.watcher.setThrottle({ enabled: false });
    expect(first.savedSwitch()?.key).toBeUndefined();

    const restarted = makeWatcher({ percents: [95], throttle: ON, lastSwitch: first.savedSwitch() });
    await restarted.watcher.refresh();
    expect(restarted.deps.switchPanels).toHaveBeenCalledTimes(1);
  });

  it("doesn't switch again after a restart in the same window", async () => {
    const first = makeWatcher({ percents: [85] });
    await first.watcher.refresh();
    const restarted = makeWatcher({ percents: [90], lastSwitch: first.savedSwitch() });
    await restarted.watcher.refresh();
    expect(restarted.deps.switchPanels).not.toHaveBeenCalled();
    expect(restarted.watcher.getState().lastSwitch?.results).toEqual([PANEL_OK]);
  });

  it("records a panel switched again after its turn ended", async () => {
    const { watcher, deps } = makeWatcher({ percents: [85] });
    let recheck: (outcome: PanelSwitchOutcome) => void = () => {};
    deps.switchPanels.mockImplementationOnce(async (_choice, onRecheck) => {
      recheck = onRecheck;
      return [{ ...PANEL_OK, detail: "Sonnet 5.5 · High, checked again when its turn ends" }];
    });
    await watcher.refresh();
    recheck({ window: "Work", ok: true, detail: "Sonnet 5.5 · High after its turn ended" });
    expect(watcher.getState().lastSwitch?.results).toEqual([{ window: "Work", ok: true, detail: "Sonnet 5.5 · High after its turn ended" }]);
  });

  it("shares one check between overlapping refreshes", async () => {
    const { watcher, deps } = makeWatcher({ percents: [10, 20] });
    await Promise.all([watcher.refresh(), watcher.refresh()]);
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);
  });

  it("checks every minute only while the throttle is on or the tab is open", async () => {
    vi.useFakeTimers();
    const { watcher, deps } = makeWatcher({ throttle: { enabled: false, threshold: 90 } });
    watcher.start();
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(deps.fetchSnapshot).not.toHaveBeenCalled();

    await watcher.setViewing(true);
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    await watcher.setViewing(false);
    await vi.advanceTimersByTimeAsync(5 * 60000);
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(2);

    await watcher.setThrottle({ enabled: true });
    await vi.advanceTimersByTimeAsync(60000);
    expect(deps.fetchSnapshot).toHaveBeenCalledTimes(3);
    watcher.stop();
  });
});
