import { describe, expect, it } from "vitest";

import {
  followUsage,
  isCurrentUsage,
  parseSwitchRecord,
  parseUsageThrottle,
  switchKey,
  switchTrigger,
  thresholdFloor,
  type UsageThrottle,
} from "../src/core/usage-throttle.ts";

const NOW = Date.parse("2026-11-18T22:00:00Z");
const RESET = "2026-11-19T00:30:00.912636+00:00";
const usageAt = (fiveHourPercent: number, fiveHourResetsAt = RESET) => ({ fiveHourPercent, fiveHourResetsAt });
const ON: UsageThrottle = { enabled: true, threshold: 80, model: "sonnet", effort: "high" };
const OFF: UsageThrottle = { enabled: false, threshold: 50 };

describe("followUsage", () => {
  it("keeps an unticked threshold at or above usage", () => {
    expect(thresholdFloor(6)).toBe(6);
    expect(thresholdFloor(44.8)).toBe(44);
    expect(thresholdFloor(0)).toBe(1);
    expect(followUsage(OFF, usageAt(65), NOW)).toEqual({ enabled: false, threshold: 65 });
    expect(followUsage(OFF, usageAt(100), NOW).threshold).toBe(100);
  });

  it("never lowers it, and leaves a ticked threshold where it is", () => {
    expect(followUsage(OFF, usageAt(30), NOW)).toBe(OFF);
    expect(followUsage(ON, usageAt(79), NOW)).toBe(ON);
    expect(followUsage(OFF, null, NOW)).toBe(OFF);
  });

  it("ignores usage from a 5-hour window that has reset", () => {
    expect(isCurrentUsage(usageAt(45, "2026-11-18T21:00:00Z"), NOW)).toBe(false);
    expect(isCurrentUsage({ fiveHourPercent: 45 }, NOW)).toBe(true);
    expect(followUsage(OFF, usageAt(45, "2026-11-18T21:00:00Z"), NOW)).toBe(OFF);
  });
});

describe("switchTrigger", () => {
  it("fires once usage reaches the threshold", () => {
    expect(switchTrigger(ON, usageAt(79), null, NOW)).toBeNull();
    expect(switchTrigger(ON, usageAt(80), null, NOW)).toBe(switchKey(ON, usageAt(80)));
  });

  it("fires once per 5-hour window and choice", () => {
    const key = switchKey(ON, usageAt(85));
    expect(switchTrigger(ON, usageAt(95), key, NOW)).toBeNull();
    // The same window, read back with a different fraction of a second
    expect(switchTrigger(ON, usageAt(95, "2026-11-19T00:30:00.1+00:00"), key, NOW)).toBeNull();
    expect(switchTrigger(ON, usageAt(85, "2026-11-19T05:30:00+00:00"), key, NOW)).not.toBeNull();
    expect(switchTrigger({ ...ON, model: "haiku" }, usageAt(95), key, NOW)).not.toBeNull();
  });

  it("does nothing when off, with nothing to switch to, or without current usage", () => {
    expect(switchTrigger({ ...ON, enabled: false }, usageAt(99), null, NOW)).toBeNull();
    expect(switchTrigger({ enabled: true, threshold: 80 }, usageAt(99), null, NOW)).toBeNull();
    expect(switchTrigger(ON, null, null, NOW)).toBeNull();
    expect(switchTrigger(ON, usageAt(99, "2026-11-18T21:00:00Z"), null, NOW)).toBeNull();
  });
});

describe("parsing saved data", () => {
  it("keeps the valid parts of a throttle", () => {
    expect(parseUsageThrottle({ enabled: true, threshold: 85, model: " sonnet ", effort: "Extra high" })).toEqual({
      enabled: true,
      threshold: 85,
      model: "sonnet",
      effort: "xhigh",
    });
    expect(parseUsageThrottle({ enabled: "yes", threshold: 85.5, effort: "turbo" })).toEqual({ enabled: false, threshold: 80 });
    expect(parseUsageThrottle(80)).toBeNull();
  });

  it("reads a saved switch record", () => {
    const record = {
      at: 1,
      percent: 81,
      model: "sonnet",
      effort: "high",
      results: [{ window: "Work", ok: true, detail: "Sonnet 5.5 · High" }, { bogus: true }],
      key: "k",
    };
    expect(parseSwitchRecord(record)).toEqual({ ...record, results: [record.results[0]] });
    expect(parseSwitchRecord({ at: "1", percent: 81, results: [] })).toBeNull();
    expect(parseSwitchRecord(undefined)).toBeNull();
  });
});
