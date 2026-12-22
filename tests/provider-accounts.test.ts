import { describe, expect, it } from "vitest";

import { parseAgyModels, parseAgyUsage } from "../src/core/antigravity-account.ts";
import {
  buildAntigravityInfoScript,
  buildAntigravitySwitchScript,
} from "../src/core/antigravity-panel-model.ts";
import {
  parseCodexConfigDefaults,
  parseCodexModelsCache,
  parseCodexRateLimitPayload,
  updateCodexConfigDefaults,
} from "../src/core/codex-account.ts";
import {
  agentKindToProvider,
  orderProviderCards,
  parseCodexEffort,
  parseCodexSwitchRecord,
  parseCodexThrottle,
} from "../src/core/provider-accounts.ts";

describe("parseAgyUsage", () => {
  it("parses Gemini and 3p quota groups and strips ANSI/spinner prefixes", () => {
    const raw =
      "\x1b[32m⠋ Fetching usage...\x1b[0m\r" +
      JSON.stringify({
        command: {
          data: {
            description: "Quota summary",
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "5-hour",
                    window: "5h",
                    remaining_fraction: 0.47,
                    reset_time: "2026-12-20T22:00:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    name: "Weekly",
                    window: "weekly",
                    remaining_fraction: 0.49,
                    reset_time: "2026-12-25T12:00:00Z",
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-5h",
                    name: "5-hour",
                    window: "5h",
                    remaining_fraction: 1,
                  },
                  {
                    id: "3p-weekly",
                    name: "Weekly",
                    window: "weekly",
                    remaining_fraction: 0.75,
                  },
                ],
              },
            ],
          },
        },
      });

    const { usage, error } = parseAgyUsage(raw);
    expect(error).toBeUndefined();
    expect(usage).not.toBeNull();
    expect(usage?.groups).toHaveLength(2);
    expect(usage?.fiveHourPercent).toBeCloseTo(53, 5);
    expect(usage?.fiveHourResetsAt).toBe("2026-12-20T22:00:00Z");
    expect(usage?.weeklyPercent).toBeCloseTo(51, 5);
    expect(usage?.weeklyResetsAt).toBe("2026-12-25T12:00:00Z");
    expect(usage?.groups[1].fiveHour?.usedPercent).toBe(0);
    expect(usage?.groups[1].weekly?.usedPercent).toBe(25);
  });

  it("returns an error for invalid JSON or empty groups", () => {
    expect(parseAgyUsage("{broken").usage).toBeNull();
    expect(parseAgyUsage("{broken").error).toMatch(/no usage/i);
    expect(parseAgyUsage("{broken}").usage).toBeNull();
    expect(parseAgyUsage("{broken}").error).toMatch(/parse/i);
    expect(parseAgyUsage(JSON.stringify({ command: { data: { groups: [] } } })).usage).toBeNull();
    expect(parseAgyUsage("").usage).toBeNull();
  });
});

describe("parseAgyModels", () => {
  it("groups effort variants under one base model in ascending order and keeps standalone entries", () => {
    const raw = [
      "\x1b[2K\r⠋ Fetching models...",
      "gemini-neon-high     Gemini Neon (High)",
      "gemini-neon-low      Gemini Neon (Low)",
      "gemini-neon-xhigh    Gemini Neon (Extra High)",
      "gemini-neon-medium   Gemini Neon (Medium)",
      "orchestrator-neon    Orchestrator (Neon)",
      "claude-sonnet-5-5    Claude Sonnet 5.5 (High)",
      "claude-sonnet-5-5-m  Claude Sonnet 5.5 (Max)",
    ].join("\n");

    expect(parseAgyModels(raw)).toEqual([
      {
        displayName: "Gemini Neon",
        value: "gemini-neon",
        efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        displayName: "Orchestrator (Neon)",
        value: "orchestrator-neon",
        efforts: [],
      },
      {
        displayName: "Claude Sonnet 5.5",
        value: "claude-sonnet-5-5",
        efforts: ["high", "max"],
      },
    ]);
  });

  it("parses real tab-separated agy models output", () => {
    const raw = [
      "Fetching available models...",
      "gemini-helium-high\tGemini Helium (High)",
      "gemini-helium-xhigh\tGemini Helium (XHigh)",
      "gemini-helium-medium\tGemini Helium (Medium)",
      "gemini-helium-low\tGemini Helium (Low)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    ].join("\n");

    expect(parseAgyModels(raw)).toEqual([
      {
        displayName: "Gemini Helium",
        value: "gemini-helium",
        efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        displayName: "Orchestrator (Neon)",
        value: "gemini-pro-orchestrator-neon",
        efforts: [],
      },
      {
        displayName: "Claude Opus 5.5",
        value: "claude-opus-5-5",
        efforts: ["low", "high"],
      },
    ]);
  });
});

describe("buildAntigravityInfoScript", () => {
  it("reads model info passively without clicking the dropdown or dispatching Escape", () => {
    const script = buildAntigravityInfoScript();
    expect(() => new Function(script)).not.toThrow();
    expect(script).not.toContain(".click(");
    expect(script).not.toContain("Escape");
    expect(script).toContain("Select model");
  });
});

describe("buildAntigravitySwitchScript", () => {
  it("produces syntactically valid JS for model + effort and effort-only switches", () => {
    const s1 = buildAntigravitySwitchScript({ modelName: "Gemini Neon", effort: "xhigh" });
    const s2 = buildAntigravitySwitchScript({ effort: "low" });
    expect(() => new Function(s1)).not.toThrow();
    expect(() => new Function(s2)).not.toThrow();
    expect(s1).toContain("Extra High");
    expect(s1).toContain("Gemini Neon");
    expect(s2).toContain("Low");
  });
});

describe("codex helpers", () => {
  it("parses models_cache.json entries including ultra reasoning level", () => {
    const models = parseCodexModelsCache({
      models: [
        {
          slug: "gpt-5.6-sol",
          display_name: "GPT-5.6 Sol",
          default_reasoning_level: "ultra",
          supported_reasoning_levels: [
            { effort: "low" },
            { effort: "medium" },
            { effort: "high" },
            { effort: "ultra" },
            { effort: "bogus" },
          ],
        },
        {
          slug: "gpt-5.4-mini",
          supported_reasoning_levels: ["low", "high"],
        },
      ],
    });
    expect(models).toEqual([
      {
        slug: "gpt-5.6-sol",
        displayName: "GPT-5.6 Sol",
        efforts: ["low", "medium", "high", "ultra"],
        defaultEffort: "ultra",
      },
      {
        slug: "gpt-5.4-mini",
        displayName: "gpt-5.4-mini",
        efforts: ["low", "high"],
      },
    ]);
  });

  it("reads and updates only top-level model/effort keys in config.toml", () => {
    const original = [
      "# Top comment",
      'model = "gpt-5.6-sol"',
      'model_reasoning_effort = "ultra"',
      "",
      "[mcp_servers.reprompty]",
      'model = "do-not-touch"',
      'command = "node"',
      "",
    ].join("\n");

    expect(parseCodexConfigDefaults(original)).toEqual({
      model: "gpt-5.6-sol",
      effort: "ultra",
    });

    const updated = updateCodexConfigDefaults(original, {
      model: "gpt-5.4-mini",
      effort: "medium",
    });
    expect(updated).toContain("# Top comment");
    expect(updated).toContain('model = "gpt-5.4-mini"');
    expect(updated).toContain('model_reasoning_effort = "medium"');
    expect(updated).toContain('[mcp_servers.reprompty]\nmodel = "do-not-touch"');

    const inserted = updateCodexConfigDefaults('[mcp_servers.reprompty]\ncommand = "node"\n', {
      model: "gpt-5.6-sol",
      effort: "ultra",
    });
    expect(parseCodexConfigDefaults(inserted)).toEqual({
      model: "gpt-5.6-sol",
      effort: "ultra",
    });
    expect(inserted.indexOf('model = "gpt-5.6-sol"')).toBeLessThan(
      inserted.indexOf("[mcp_servers.reprompty]")
    );
  });

  it("parses active and expired Codex rate-limit payloads", () => {
    const nowMs = Date.parse("2026-12-20T18:00:00Z");
    const active = parseCodexRateLimitPayload(
      {
        plan_type: "team",
        primary: {
          used_percent: 42.5,
          window_minutes: 10080,
          resets_at: Math.floor(Date.parse("2026-12-25T18:00:00Z") / 1000),
        },
        secondary: {
          used_percent: 110,
          window_minutes: 300,
          resets_at: Math.floor(Date.parse("2026-12-20T17:00:00Z") / 1000),
        },
      },
      { nowMs, recordedAt: "2026-12-20T17:55:00Z" }
    );
    expect(active).toEqual({
      planType: "team",
      recordedAt: "2026-12-20T17:55:00Z",
      primary: {
        usedPercent: 42.5,
        windowMinutes: 10080,
        resetsAt: "2026-12-25T18:00:00.000Z",
        expired: false,
      },
      secondary: {
        usedPercent: 100,
        windowMinutes: 300,
        resetsAt: "2026-12-20T17:00:00.000Z",
        expired: true,
      },
    });
    expect(parseCodexRateLimitPayload({})).toBeNull();
  });
});

describe("provider account helpers", () => {
  it("preserves ultra in Codex throttle and switch record parsing", () => {
    expect(parseCodexEffort("Ultra")).toBe("ultra");
    expect(parseCodexEffort("extra high")).toBe("xhigh");
    expect(parseCodexEffort("invalid")).toBeNull();

    expect(
      parseCodexThrottle({
        enabled: true,
        threshold: 75,
        model: "gpt-5.6-sol",
        effort: "ultra",
      })
    ).toEqual({
      enabled: true,
      threshold: 75,
      model: "gpt-5.6-sol",
      effort: "ultra",
    });

    expect(
      parseCodexSwitchRecord({
        at: 123,
        percent: 82,
        model: "gpt-5.6-sol",
        effort: "ultra",
        key: "123|gpt-5.6-sol|ultra",
        results: [{ window: "~/.codex/config.toml", ok: true, detail: "gpt-5.6-sol · ultra" }],
      })
    ).toEqual({
      at: 123,
      percent: 82,
      model: "gpt-5.6-sol",
      effort: "ultra",
      key: "123|gpt-5.6-sol|ultra",
      results: [{ window: "~/.codex/config.toml", ok: true, detail: "gpt-5.6-sol · ultra" }],
    });
  });

  it("maps active agents and floats the active provider card to the top", () => {
    expect(agentKindToProvider("claude-code")).toBe("claude");
    expect(agentKindToProvider("antigravity")).toBe("antigravity");
    expect(agentKindToProvider("codex")).toBe("codex");
    expect(agentKindToProvider("kilo-code")).toBeNull();
    expect(agentKindToProvider(undefined)).toBeNull();

    expect(orderProviderCards(null)).toEqual(["claude", "antigravity", "codex"]);
    expect(orderProviderCards("claude")).toEqual(["claude", "antigravity", "codex"]);
    expect(orderProviderCards("antigravity")).toEqual(["antigravity", "claude", "codex"]);
    expect(orderProviderCards("codex")).toEqual(["codex", "claude", "antigravity"]);
  });
});
