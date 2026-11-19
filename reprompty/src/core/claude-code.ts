import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { parseModels, type ClaudeModel } from "./claude-models.js";
import { findExtensions } from "./vscode-paths.js";
import { findExecutable } from "./which.js";

/**
 * Asks Claude Code itself for the account, the model list and the 5-hour usage.
 * It runs Claude Code's own binary in SDK mode and sends only control requests
 * (initialize, get_usage), so no prompt is sent and no tokens are used.
 * Reprompty never reads or sends the login token: Claude Code does.
 */

export interface ClaudeAccount {
  email?: string;
  organization?: string;
  plan?: string;
} 

export interface ClaudeUsage {
  /** 0 to 100 */
  fiveHourPercent: number;
  fiveHourResetsAt?: string;
  /** 0 to 100, when Claude Code reports a weekly limit */
  weeklyPercent?: number;
  weeklyResetsAt?: string;
}

export interface ClaudeCodeSnapshot {
  account: ClaudeAccount;
  models: ClaudeModel[];
  usage: ClaudeUsage | null;
  /** Why usage is missing, when it is */
  usageError?: string;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

export function parseAccount(init: unknown): ClaudeAccount {
  const account = isObject(init) && isObject(init.account) ? init.account : {};
  return {
    email: text(account.email),
    organization: text(account.organization),
    plan: text(account.subscriptionType),
  };
}

export function parseUsage(reply: unknown): { usage: ClaudeUsage | null; error?: string } {
  if (!isObject(reply)) return { usage: null, error: "Claude Code returned no usage" };
  if (reply.rate_limits_available === false) {
    return { usage: null, error: "This Claude Code login has no 5-hour limit (it isn't a Claude subscription)" };
  }
  const limits = isObject(reply.rate_limits) ? reply.rate_limits : {};
  const fiveHour = isObject(limits.five_hour) ? limits.five_hour : null;
  const percent = fiveHour ? Number(fiveHour.utilization) : NaN;
  if (!fiveHour || !Number.isFinite(percent)) {
    return { usage: null, error: "Claude Code returned no 5-hour usage" };
  }
  const fiveHourResetsAt = text(fiveHour.resets_at);
  const week = isObject(limits.seven_day) ? limits.seven_day : {};
  const weeklyResetsAt = text(week.resets_at);
  return {
    usage: {
      fiveHourPercent: clampPercent(percent),
      ...(fiveHourResetsAt ? { fiveHourResetsAt } : {}),
      ...(typeof week.utilization === "number" ? { weeklyPercent: clampPercent(week.utilization) } : {}),
      ...(weeklyResetsAt ? { weeklyResetsAt } : {}),
    },
  };
}

const clampPercent = (percent: number) => Math.min(100, Math.max(0, percent));

// Without a shell, Windows can't run claude.cmd; only the native claude.exe works.
const exeName = () => (process.platform === "win32" ? "claude.exe" : "claude");

/** The binary bundled with the newest Claude Code extension, which its panel runs. */
export function claudeExtensionBinary(): string | null {
  for (const dir of findExtensions("anthropic.claude-code-")) {
    const bundled = findExecutable(path.join(dir, "resources", "native-binary", exeName()));
    if (bundled) return bundled;
  }
  return null;
}

/** The claude CLI on PATH, else in its usual install folders. */
export function claudeCliBinary(): string | null {
  const home = os.homedir();
  return (
    findExecutable(exeName()) ??
    findExecutable(exeName(), [path.join(home, ".local", "bin"), path.join(home, ".claude", "local")])
  );
}

/** The extension's binary first, so the model list matches the panel's picker. */
export function findClaudeCodeBinary(): string | null {
  return claudeExtensionBinary() ?? claudeCliBinary();
}

const PROBE_ARGS = [
  "-p",
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--setting-sources",
  "user",
  "--no-session-persistence",
  // Keeps the user's MCP servers, Reprompty included, from starting for each check.
  "--strict-mcp-config",
  "--mcp-config",
  '{"mcpServers":{}}',
];

interface Waiter {
  id: string;
  subtype: string;
  resolve: (reply: Json | Error) => void;
  reject: (err: Error) => void;
}

/**
 * Sends control requests to a short-lived Claude Code process, one after the
 * other. Each reply comes back in its request's slot; a request Claude Code
 * refuses gets an Error there. Throws when Claude Code is missing, exits or
 * doesn't answer in time.
 */
export async function queryClaudeCode(
  requests: Json[],
  options: { binary?: string | null; timeoutMs?: number } = {}
): Promise<Array<Json | Error>> {
  const binary = options.binary === undefined ? findClaudeCodeBinary() : options.binary;
  if (!binary) throw new Error("Claude Code isn't installed: no Claude Code extension or claude CLI found");

  const env = { ...process.env };
  // Set inside a Claude Code session (the MCP server runs in one); a nested run refuses to start.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const child = spawn(binary, PROBE_ARGS, { cwd: os.tmpdir(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });

  let waiter: Waiter | null = null;
  let failure: Error | null = null;
  let stderr = "";
  const fail = (err: Error) => {
    if (failure) return;
    failure = err;
    waiter?.reject(err);
    waiter = null;
  };

  let buffer = "";
  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObject(message) || message.type !== "control_response" || !isObject(message.response)) continue;
      const response = message.response;
      if (!waiter || response.request_id !== waiter.id) continue;
      const { subtype, resolve } = waiter;
      waiter = null;
      resolve(
        response.subtype === "success"
          ? isObject(response.response)
            ? response.response
            : {}
          : new Error(`Claude Code refused ${subtype}: ${String(response.error ?? "no reason given")}`)
      );
    }
  });
  child.stderr.setEncoding("utf-8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 4000) stderr += chunk;
  });
  child.on("error", (err) => fail(new Error(`Couldn't start Claude Code (${binary}): ${err.message}`)));
  // "close" comes after stdout and stderr are drained, so the reason is in stderr by then.
  child.on("close", (code, signal) => {
    const reason = stderr.trim().split(/\r?\n/).pop() ?? "";
    const how = signal ? `was stopped (${signal})` : `exited (code ${code})`;
    fail(new Error(`Claude Code ${how}${reason ? `: ${reason}` : ""}`));
  });
  child.stdin.on("error", () => {
    // The close handler reports why.
  });

  const timeoutMs = options.timeoutMs ?? 20000;
  const timer = setTimeout(() => fail(new Error(`Claude Code didn't answer within ${timeoutMs / 1000} s`)), timeoutMs);
  try {
    const replies: Array<Json | Error> = [];
    for (const [index, request] of requests.entries()) {
      const id = `reprompty-${index + 1}`;
      const reply = new Promise<Json | Error>((resolve, reject) => {
        if (failure) reject(failure);
        else waiter = { id, subtype: String(request.subtype), resolve, reject };
      });
      child.stdin.write(JSON.stringify({ type: "control_request", request_id: id, request }) + "\n");
      replies.push(await reply);
    }
    return replies;
  } finally {
    clearTimeout(timer);
    failure ??= new Error("done");
    child.stdin.end();
    child.kill();
  }
}

const MODELS_MAX_AGE_MS = 10 * 60 * 1000;
let modelCache: { at: number; models: ClaudeModel[] } | null = null;

function rememberModels(models: ClaudeModel[]): void {
  if (models.length > 0) modelCache = { at: Date.now(), models };
}

/** The models Claude Code offers this login, kept for 10 minutes. */
export async function getClaudeModels(): Promise<ClaudeModel[]> {
  if (modelCache && Date.now() - modelCache.at < MODELS_MAX_AGE_MS) return modelCache.models;
  const [init] = await queryClaudeCode([{ subtype: "initialize" }]);
  if (init instanceof Error) throw init;
  const models = parseModels(init);
  rememberModels(models);
  return models;
}

/** Account, models and 5-hour usage in one Claude Code run. */
export async function getClaudeCodeSnapshot(): Promise<ClaudeCodeSnapshot> {
  const [init, usageReply] = await queryClaudeCode([{ subtype: "initialize" }, { subtype: "get_usage" }]);
  if (init instanceof Error) throw init;
  const models = parseModels(init);
  rememberModels(models);
  // An older Claude Code without get_usage still gives the account and the models.
  const { usage, error } = usageReply instanceof Error ? { usage: null, error: usageReply.message } : parseUsage(usageReply);
  return { account: parseAccount(init), models, usage, ...(error ? { usageError: error } : {}) };
}
