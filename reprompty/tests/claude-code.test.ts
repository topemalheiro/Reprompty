import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  claudeCliBinary,
  claudeExtensionBinary,
  findClaudeCodeBinary,
  parseAccount,
  parseUsage,
  queryClaudeCode,
} from "../src/core/claude-code.ts";
import { parseModels } from "../src/core/claude-models.ts";
import { findClaudeCli } from "../src/setup/clients.ts";
import { INIT } from "./fixtures/claude-init.ts";
import { makeTempHome, writeFile } from "./fixtures/setup/temp-home.ts";

describe("parsing Claude Code's replies", () => {
  it("reads the account", () => {
    expect(parseAccount(INIT)).toEqual({ email: "someone@example.com", organization: "Example Org", plan: "Claude Team" });
    expect(parseAccount(null)).toEqual({ email: undefined, organization: undefined, plan: undefined });
  });

  it("reads the 5-hour and weekly usage as percentages", () => {
    expect(
      parseUsage({
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 6, resets_at: "2026-11-19T00:30:00.912636+00:00" },
          seven_day: { utilization: 94, resets_at: "2026-11-21T06:00:00.292720+00:00" },
        },
      })
    ).toEqual({
      usage: {
        fiveHourPercent: 6,
        fiveHourResetsAt: "2026-11-19T00:30:00.912636+00:00",
        weeklyPercent: 94,
        weeklyResetsAt: "2026-11-21T06:00:00.292720+00:00",
      },
    });
    expect(parseUsage({ rate_limits: { five_hour: { utilization: 130 } } }).usage?.fiveHourPercent).toBe(100);
    expect(parseUsage({ rate_limits: { five_hour: { utilization: 6 }, seven_day: { utilization: null } } }).usage).toEqual({
      fiveHourPercent: 6,
    });
  });

  it("explains missing usage", () => {
    expect(parseUsage({ rate_limits_available: false }).error).toMatch(/no 5-hour limit/);
    expect(parseUsage({ rate_limits: {} }).error).toMatch(/no 5-hour usage/);
    expect(parseUsage(undefined).usage).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("finding Claude Code", () => {
  it("prefers the extension's binary for the panel, and the CLI for setup", () => {
    const t = makeTempHome();
    try {
      expect(findClaudeCodeBinary()).toBeNull();
      const cli = writeFile(`${t.bin}/claude`, "#!/bin/sh\n", 0o755);
      const bundled = writeFile(
        t.at(".vscode", "extensions", "anthropic.claude-code-2.1.326-linux-x64", "resources", "native-binary", "claude"),
        "#!/bin/sh\n",
        0o755
      );
      writeFile(t.at(".vscode", "extensions", "anthropic.claude-code-2.1.9-linux-x64", "resources", "native-binary", "claude"), "#!/bin/sh\n", 0o755);
      expect(claudeExtensionBinary()).toBe(bundled);
      expect(claudeCliBinary()).toBe(cli);
      expect(findClaudeCodeBinary()).toBe(bundled);
      expect(findClaudeCli()).toBe(cli);
    } finally {
      t.restore();
    }
  });
});

// A stand-in for Claude Code that answers control requests the way it does.
const FAKE_CLAUDE = `#!/usr/bin/env node
const readline = require("node:readline");
if (process.env.CLAUDECODE) { console.error("nested session"); process.exit(1); }
if (!process.argv.includes("--strict-mcp-config")) process.exit(2);
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  const { subtype } = msg.request;
  const reply = (response) => process.stdout.write(JSON.stringify({ type: "control_response", response }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "system", subtype: "noise" }) + "\\n");
  if (subtype === "die") { process.stderr.write("Not logged in · Please run /login\\n"); process.exit(3); }
  if (subtype === "initialize") reply({ subtype: "success", request_id: msg.request_id, response: { models: [{ value: "sonnet", displayName: "Sonnet 5.5" }] } });
  else if (subtype === "get_usage") reply({ subtype: "success", request_id: msg.request_id, response: { rate_limits: { five_hour: { utilization: 42 } } } });
  else if (subtype === "hang") {}
  else reply({ subtype: "error", request_id: msg.request_id, error: "unknown " + subtype });
});
`;

describe.skipIf(process.platform === "win32")("queryClaudeCode", () => {
  let dir: string;
  let binary: string;
  let savedClaudeCode: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "reprompty-claude-"));
    binary = path.join(dir, "claude");
    fs.writeFileSync(binary, FAKE_CLAUDE, { mode: 0o755 });
    savedClaudeCode = process.env.CLAUDECODE;
    process.env.CLAUDECODE = "1";
  });

  afterEach(() => {
    if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = savedClaudeCode;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends the requests in turn and returns each reply", async () => {
    const [init, usage] = await queryClaudeCode([{ subtype: "initialize" }, { subtype: "get_usage" }], { binary });
    expect(parseModels(init).map((model) => model.value)).toEqual(["sonnet"]);
    expect(parseUsage(usage).usage?.fiveHourPercent).toBe(42);
  });

  it("puts a refused request's error in its own slot", async () => {
    const [init, refused] = await queryClaudeCode([{ subtype: "initialize" }, { subtype: "nope" }], { binary });
    expect(parseModels(init).length).toBe(1);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe("Claude Code refused nope: unknown nope");
  });

  it("reports why Claude Code stopped", async () => {
    await expect(queryClaudeCode([{ subtype: "die" }], { binary })).rejects.toThrow(
      "Claude Code exited (code 3): Not logged in · Please run /login"
    );
  });

  it("gives up when Claude Code doesn't answer", async () => {
    await expect(queryClaudeCode([{ subtype: "hang" }], { binary, timeoutMs: 500 })).rejects.toThrow(/didn't answer/);
  });

  it("says so when Claude Code is missing", async () => {
    await expect(queryClaudeCode([{ subtype: "initialize" }], { binary: null })).rejects.toThrow(/isn't installed/);
    await expect(queryClaudeCode([{ subtype: "initialize" }], { binary: path.join(dir, "missing") })).rejects.toThrow(
      /Couldn't start|exited/
    );
  });
});
