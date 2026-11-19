import { describe, expect, it } from "vitest";

import { describeChoice, findModel, parseEffort, parseModels, resolveModelChoice } from "../src/core/claude-models.ts";
import { INIT } from "./fixtures/claude-init.ts";

describe("parseEffort", () => {
  it("reads effort names the way people write them", () => {
    expect(parseEffort("max")).toBe("max");
    expect(parseEffort("Extra high")).toBe("xhigh");
    expect(parseEffort("extra-high")).toBe("xhigh");
    expect(parseEffort(" HIGH ")).toBe("high");
    expect(parseEffort("auto")).toBeNull();
    expect(parseEffort(3)).toBeNull();
  });
});

describe("parseModels", () => {
  it("lists the models with the efforts each one offers", () => {
    const models = parseModels(INIT);
    expect(models.map((model) => [model.value, model.efforts])).toEqual([
      ["default", ["low", "medium", "high", "xhigh", "max"]],
      ["sonnet", ["low", "medium", "high", "xhigh", "max"]],
      ["haiku", ["low", "medium", "high", "xhigh", "max"]],
      ["claude-sonnet-4-6", ["low", "medium", "high", "max"]],
      ["claude-haiku-4-5-20251001", []],
      // Effort without a list of levels: the panel offers low, medium and high.
      ["claude-opus-4-1", ["low", "medium", "high"]],
    ]);
    expect(models[0]).toMatchObject({ displayName: "Default (recommended)", resolvedModel: "claude-opus-5-5" });
    expect(parseModels({})).toEqual([]);
  });
});

describe("findModel", () => {
  const models = parseModels(INIT);

  it("finds a model by value, picker name or model ID", () => {
    expect(findModel(models, "Sonnet")?.value).toBe("sonnet");
    expect(findModel(models, "sonnet 5.5")?.value).toBe("sonnet");
    expect(findModel(models, "claude-sonnet-5-5")?.value).toBe("sonnet");
    expect(findModel(models, "claude-opus-5-5")?.value).toBe("default");
    expect(findModel(models, "gpt")).toBeNull();
  });
});

describe("resolveModelChoice", () => {
  const models = parseModels(INIT);

  it("turns a request into the picker's names", () => {
    expect(resolveModelChoice(models, "haiku", "low")).toEqual({ choice: { modelName: "Haiku 5.5", effort: "low" } });
    expect(resolveModelChoice(models, "Sonnet 5.5")).toEqual({ choice: { modelName: "Sonnet 5.5", effort: undefined } });
    expect(resolveModelChoice(models, undefined, "Extra high")).toEqual({ choice: { effort: "xhigh" } });
  });

  it("refuses what Claude Code doesn't offer", () => {
    expect(resolveModelChoice(models, "gpt-5")).toEqual({
      error: expect.stringMatching(/^Unknown model "gpt-5"\. Use one of: default, sonnet, haiku/),
    });
    expect(resolveModelChoice(models, "claude-sonnet-4-6", "xhigh")).toEqual({
      error: "Sonnet 4.6 doesn't offer xhigh effort; it offers low, medium, high, max",
    });
    expect(resolveModelChoice(models, "claude-haiku-4-5-20251001", "low")).toEqual({ error: "Haiku 4.5 has no effort setting" });
    expect(resolveModelChoice(models, "sonnet", "turbo")).toEqual({ error: expect.stringMatching(/^Unknown effort "turbo"/) });
    expect(resolveModelChoice(models)).toEqual({ error: "Choose a model, an effort or both" });
  });

  it("passes the name on when Claude Code's list isn't available", () => {
    expect(resolveModelChoice([], " Sonnet 5.5 ", "high")).toEqual({ choice: { modelName: "Sonnet 5.5", effort: "high" } });
  });

  it("describes a choice the way the panel shows it", () => {
    expect(describeChoice({ modelName: "Sonnet 5.5", effort: "xhigh" })).toBe("Sonnet 5.5 · Extra high");
    expect(describeChoice({ effort: "low" })).toBe("Low");
  });
});
