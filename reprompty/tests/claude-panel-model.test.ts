import { describe, expect, it, vi } from "vitest";

import type { CdpTarget } from "../src/core/cdp-client.ts";
import {
  applyToPanel,
  compareToChoice,
  recheckAfterTurn,
  type ClaudePanel,
  type ModelScriptOptions,
} from "../src/core/claude-panel-model.ts";

const panel = (id = "frame-1"): ClaudePanel => ({
  target: { id, type: "iframe", title: "", url: "", webSocketDebuggerUrl: "" } as CdpTarget,
  window: "shop-api - Visual Studio Code",
});
const SONNET_HIGH = { modelName: "Sonnet 5.5", effort: "high" as const };
const HAIKU_LOW = { model: "Haiku 5.5", effort: "Low", busy: false };
const SONNET_HIGH_STATE = { model: "Sonnet 5.5", effort: "High", busy: false };

/** A fake page-script runner that answers each call from a script of replies. */
function fakePanel(replies: Array<Record<string, unknown>>) {
  const calls: ModelScriptOptions[] = [];
  const run = vi.fn(async (_target: CdpTarget, options: ModelScriptOptions) => {
    calls.push(options);
    const next = replies.shift();
    if (!next) throw new Error(`unexpected ${options.mode} call`);
    return next;
  });
  return { run, calls };
}
const applied = (state: object, verified = true) => ({ ...state, before: HAIKU_LOW, verified });

describe("compareToChoice", () => {
  it("tells a revert from someone else's change", () => {
    expect(compareToChoice(SONNET_HIGH_STATE, SONNET_HIGH, HAIKU_LOW)).toBe("kept");
    expect(compareToChoice(HAIKU_LOW, SONNET_HIGH, HAIKU_LOW)).toBe("went-back");
    expect(compareToChoice({ ...SONNET_HIGH_STATE, effort: "Low" }, SONNET_HIGH, HAIKU_LOW)).toBe("went-back");
    expect(compareToChoice({ model: "Opus 5.5", effort: "High", busy: false }, SONNET_HIGH, HAIKU_LOW)).toBe("changed");
    expect(compareToChoice(HAIKU_LOW, SONNET_HIGH)).toBe("changed");
  });
});

describe("applyToPanel", () => {
  it("stops after one try when the switch holds", async () => {
    const { run, calls } = fakePanel([applied(SONNET_HIGH_STATE), SONNET_HIGH_STATE]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: true, tries: 1, reverted: false, state: SONNET_HIGH_STATE, before: HAIKU_LOW });
    expect(calls.map((call) => call.mode)).toEqual(["set", "read"]);
    expect(calls[0]).toEqual({ mode: "set", model: "Sonnet 5.5", effort: "High" });
  });

  it("applies the switch again when the panel goes back", async () => {
    const { run } = fakePanel([applied(SONNET_HIGH_STATE), HAIKU_LOW, applied(SONNET_HIGH_STATE), SONNET_HIGH_STATE]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: true, tries: 2, reverted: true });
  });

  it("retries a click that didn't take without calling it a revert", async () => {
    const { run } = fakePanel([applied(HAIKU_LOW, false), applied(SONNET_HIGH_STATE), SONNET_HIGH_STATE]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: true, tries: 2, reverted: false });
  });

  it("gives up after two tries instead of looping", async () => {
    const { run } = fakePanel([applied(SONNET_HIGH_STATE), HAIKU_LOW, applied(SONNET_HIGH_STATE), HAIKU_LOW]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: false, tries: 2, reverted: true });
    expect(result.error).toBe("The panel still shows Haiku 5.5 · Low after 2 tries (wanted Sonnet 5.5 · High)");
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("leaves alone a change it didn't make", async () => {
    const opus = { model: "Opus 5.5", effort: "High", busy: false };
    const { run } = fakePanel([applied(SONNET_HIGH_STATE), opus]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: false, tries: 1 });
    expect(result.error).toMatch(/^Something else changed the panel to Opus 5\.5 · High/);
  });

  it("explains the panel's errors and keeps what it shows", async () => {
    const { run } = fakePanel([{ error: "effort_not_offered", offered: ["Low", "Medium"], state: SONNET_HIGH_STATE }]);
    const result = await applyToPanel(panel(), SONNET_HIGH, { run, settleMs: 0 });
    expect(result).toMatchObject({ success: false, state: SONNET_HIGH_STATE });
    expect(result.error).toBe('The selected model doesn\'t offer that effort. It offers: "Low", "Medium"');
  });
});

describe("recheckAfterTurn", () => {
  const options = { pollMs: 0, settleMs: 0 };

  it("waits for the turn to end and switches again if the panel went back", async () => {
    const { run, calls } = fakePanel([
      { busy: true },
      { busy: true },
      { busy: false },
      HAIKU_LOW,
      applied(SONNET_HIGH_STATE),
      SONNET_HIGH_STATE,
    ]);
    const result = await recheckAfterTurn(panel(), SONNET_HIGH, HAIKU_LOW, { ...options, run });
    expect(result).toMatchObject({ success: true, tries: 1, reverted: true });
    expect(calls.map((call) => call.mode)).toEqual(["busy", "busy", "busy", "read", "set", "read"]);
  });

  it("does nothing when the switch held or someone else changed it", async () => {
    const held = fakePanel([{ busy: false }, SONNET_HIGH_STATE]);
    expect(await recheckAfterTurn(panel(), SONNET_HIGH, HAIKU_LOW, { ...options, run: held.run })).toBeNull();
    const changed = fakePanel([{ busy: false }, { model: "Opus 5.5", effort: "High", busy: false }]);
    expect(await recheckAfterTurn(panel(), SONNET_HIGH, HAIKU_LOW, { ...options, run: changed.run })).toBeNull();
  });

  it("gives up when the panel goes away or the turn runs too long", async () => {
    const gone = fakePanel([{ error: "unexpected_result:undefined" }]);
    expect(await recheckAfterTurn(panel(), SONNET_HIGH, HAIKU_LOW, { ...options, run: gone.run })).toBeNull();
    const long = fakePanel([{ busy: true }, { busy: true }]);
    expect(await recheckAfterTurn(panel(), SONNET_HIGH, HAIKU_LOW, { ...options, maxWaitMs: -1, run: long.run })).toBeNull();
  });

  it("lets a newer switch replace an older one's recheck", async () => {
    let release: () => void = () => {};
    const slow = vi.fn(async (_target: CdpTarget, options: ModelScriptOptions) => {
      if (options.mode === "busy") await new Promise<void>((resolve) => (release = resolve));
      return { busy: false };
    });
    const older = recheckAfterTurn(panel("same"), SONNET_HIGH, HAIKU_LOW, { ...options, run: slow });
    const newer = fakePanel([{ busy: false }, SONNET_HIGH_STATE]);
    expect(await recheckAfterTurn(panel("same"), SONNET_HIGH, HAIKU_LOW, { ...options, run: newer.run })).toBeNull();
    release();
    expect(await older).toBeNull();
    expect(slow).toHaveBeenCalledTimes(1);
  });
});
