import {
  getCdpTargets,
  groupTargetsByPage,
  mapTargetUrlToAgent,
  resolveAgentTarget,
  runPageScript,
  type CdpTarget,
} from "./cdp-client.js";
import { EFFORT_LABELS, type ModelChoice } from "./claude-models.js";

/** A Claude Code webview and the title of the VS Code window it is in */
export interface ClaudePanel {
  target: CdpTarget;
  window: string;
}

/** What a Claude Code panel's model picker shows */
export interface ClaudePanelState {
  /** The selected model's name in the picker, e.g. "Sonnet 5.5" */
  model: string | null;
  /** The effort on the model button, e.g. "High"; null when the model has none */
  effort: string | null;
  /** True while the agent is working on a turn */
  busy: boolean;
}

export interface PanelSwitchResult {
  success: boolean;
  window: string;
  state?: ClaudePanelState;
  /** What the panel showed before the first try */
  before?: ClaudePanelState;
  /** How many times the switch was applied */
  tries: number;
  /** The panel kept a switch for a moment, then went back to what it had before */
  reverted: boolean;
  error?: string;
}

export interface PanelSwitchOutcome {
  window: string;
  ok: boolean;
  detail: string;
}

export interface ModelScriptOptions {
  mode: "read" | "set" | "busy";
  /** The model's name as the picker shows it */
  model?: string;
  /** The effort's name as the panel shows it, e.g. "Extra high" */
  effort?: string;
}

export type ModelScriptRunner = (target: CdpTarget, options: ModelScriptOptions) => Promise<Record<string, unknown>>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drives the Claude Code panel's own model picker, the button under the input
 * that shows "Sonnet 5.5 High". Picking a model there is what the user does by
 * hand: the panel applies it to the running session at once, even mid-turn, and
 * saves it as Claude Code's default model. Effort is set with the picker's Effort
 * row, which moves one level per click. Class names carry a per-build hash
 * suffix (modelPill_gGYT1w), so they are matched by prefix only.
 */
function getModelScript(options: ModelScriptOptions): string {
  return `
  (async () => {
    var opts = ${JSON.stringify(options)};
    var iframe = document.querySelector('iframe');
    var doc = iframe && iframe.contentDocument;
    if (!doc) return { error: 'no_contentDocument' };
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    async function waitFor(fn, ms) {
      var end = Date.now() + ms;
      while (Date.now() < end) { var v = fn(); if (v) return v; await sleep(50); }
      return fn();
    }
    function text(el) { return el ? el.textContent.trim() : ''; }
    function pill() { return doc.querySelector('button[class*="modelPill_"][role="combobox"]'); }
    function listbox() { return doc.getElementById('model-selector-list'); }
    function options() { var l = listbox(); return l ? Array.from(l.querySelectorAll('[role="option"]')) : []; }
    function optionName(o) { return text(o.querySelector('[class*="modelLabel_"]')) || text(o); }
    function selectedName() {
      var o = options().find(function (x) { return x.getAttribute('aria-selected') === 'true'; });
      return o ? optionName(o) : null;
    }
    function effortName() { var p = pill(); return p ? text(p.querySelector('[class*="modelPillEffort_"]')) || null : null; }
    function busy() {
      var b = doc.querySelector('button[type="submit"][class*="sendButton_"]');
      return Boolean(b && b.getAttribute('aria-label') === 'Stop');
    }
    function effortRow() {
      var section = doc.querySelector('[class*="effortSection_"]');
      if (!section) return null;
      return Array.from(section.children).find(function (row) {
        return /^effort/i.test(text(row.querySelector('[class*="commandLabel_"]')));
      }) || null;
    }
    function state() { return { model: selectedName(), effort: effortName(), busy: busy() }; }

    if (!pill()) return { error: 'model_pill_not_found' };
    if (opts.mode === 'busy') return { busy: busy() };
    var wasOpen = Boolean(listbox());
    async function open() {
      if (!listbox()) pill().click();
      return Boolean(await waitFor(function () { return options().length > 0; }, 2500));
    }
    async function close() {
      if (listbox() && pill()) pill().click();
      await waitFor(function () { return !listbox(); }, 1000);
    }

    if (!(await open())) return { error: 'model_list_did_not_open' };
    var before = state();
    if (opts.mode === 'read') {
      if (!wasOpen) await close();
      return before;
    }

    var modelOk = true;
    if (opts.model) {
      var wanted = opts.model.toLowerCase();
      var matches = options().filter(function (o) { return optionName(o).toLowerCase() === wanted; });
      if (matches.length !== 1) {
        var names = options().map(optionName);
        await close();
        return { error: 'model_not_found', available: names };
      }
      var target = matches[0];
      if (target.getAttribute('aria-disabled') === 'true') {
        await close();
        return { error: 'model_unavailable', model: optionName(target) };
      }
      if (target.getAttribute('aria-selected') !== 'true') {
        target.click();
        await waitFor(function () { return !listbox(); }, 1500);
        await sleep(400);
        // The model may have switched even if the list doesn't reopen; the caller checks again.
        if (!(await open())) return { before: before, model: null, effort: effortName(), busy: busy(), verified: false };
        // The panel adopts the effort Claude Code reports for the new model.
        if (opts.effort) await sleep(500);
      }
      modelOk = Boolean(await waitFor(function () { return (selectedName() || '').toLowerCase() === wanted; }, 2000));
    }

    var effortOk = true;
    if (opts.effort && modelOk) {
      var wantedEffort = opts.effort.toLowerCase();
      var seen = [];
      while ((effortName() || '').toLowerCase() !== wantedEffort) {
        var current = effortName() || '';
        // Back where it started: this model doesn't offer that level.
        if (seen.indexOf(current) !== -1) break;
        seen.push(current);
        var row = effortRow();
        if (!row) {
          var noEffort = state();
          await close();
          return { error: 'effort_not_supported', state: noEffort };
        }
        row.click();
        await waitFor(function () { return (effortName() || '') !== current; }, 2000);
      }
      effortOk = (effortName() || '').toLowerCase() === wantedEffort;
      if (!effortOk && seen.length > 1) {
        var offered = state();
        await close();
        return { error: 'effort_not_offered', offered: seen, state: offered };
      }
    }

    var result = state();
    await close();
    result.before = before;
    result.verified = modelOk && effortOk;
    return result;
  })()
  `;
}

const runModelScript: ModelScriptRunner = (target, options) => runPageScript(target, getModelScript(options), 30000);

function describeModelError(value: Record<string, unknown>): string {
  const error = String(value.error);
  const list = (items: unknown) => (Array.isArray(items) ? items.map((item) => `"${item}"`).join(", ") : "");
  switch (error) {
    case "no_contentDocument":
      return "The Claude Code panel isn't ready yet";
    case "model_pill_not_found":
      return "The Claude Code panel shows no model button; open a conversation in it first";
    case "model_list_did_not_open":
      return "The Claude Code model list didn't open";
    case "model_not_found":
      return `No such model in the panel's list. It has: ${list(value.available) || "(nothing)"}`;
    case "model_unavailable":
      return `"${String(value.model)}" isn't available to this Claude Code login`;
    case "effort_not_supported":
      return "The selected model has no effort setting";
    case "effort_not_offered":
      return `The selected model doesn't offer that effort. It offers: ${list(value.offered)}`;
    default:
      return `Claude Code model picker returned: ${error}`;
  }
}

function toState(value: unknown): ClaudePanelState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  return {
    model: typeof raw.model === "string" ? raw.model : null,
    effort: typeof raw.effort === "string" ? raw.effort : null,
    busy: raw.busy === true,
  };
}

export function describePanelState(state?: ClaudePanelState): string {
  return [state?.model, state?.effort].filter(Boolean).join(" · ") || "unknown";
}

const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/**
 * "kept": the panel shows the choice. "went-back": every part that differs is
 * what the panel had before the switch. "changed": something else, such as the
 * user picking another model, which a retry must not undo.
 */
export function compareToChoice(
  state: ClaudePanelState,
  choice: ModelChoice,
  before?: ClaudePanelState
): "kept" | "went-back" | "changed" {
  const parts: Array<[string | null, string | undefined, string | null | undefined]> = [];
  if (choice.modelName) parts.push([state.model, choice.modelName, before?.model]);
  if (choice.effort) parts.push([state.effort, EFFORT_LABELS[choice.effort], before?.effort]);
  const differing = parts.filter(([shown, wanted]) => !same(shown, wanted));
  if (differing.length === 0) return "kept";
  return differing.every(([shown, , previous]) => previous !== undefined && same(shown, previous)) ? "went-back" : "changed";
}

/**
 * Applies the choice, then reads the picker again settleMs later. If the panel
 * went back to what it had, or a click didn't take, it is applied again, up to
 * attempts times in all.
 */
export async function applyToPanel(
  panel: ClaudePanel,
  choice: ModelChoice,
  options: { attempts?: number; settleMs?: number; run?: ModelScriptRunner } = {}
): Promise<PanelSwitchResult> {
  const attempts = Math.max(1, options.attempts ?? 2);
  const settleMs = options.settleMs ?? 3000;
  const run = options.run ?? runModelScript;
  const effortName = choice.effort ? EFFORT_LABELS[choice.effort] : undefined;
  const result: PanelSwitchResult = { success: false, window: panel.window, tries: 0, reverted: false };

  try {
    while (result.tries < attempts) {
      result.tries++;
      const applied = await run(panel.target, { mode: "set", model: choice.modelName, effort: effortName });
      if (applied.error) {
        return { ...result, state: toState(applied.state), error: describeModelError(applied) };
      }
      result.before ??= toState(applied.before);
      result.state = toState(applied);
      // A click that didn't take: just try again.
      if (applied.verified !== true) continue;

      await sleep(settleMs);
      const check = await run(panel.target, { mode: "read" });
      if (check.error) return { ...result, error: describeModelError(check) };
      result.state = toState(check);
      const verdict = compareToChoice(result.state!, choice, result.before);
      if (verdict === "kept") return { ...result, success: true };
      if (verdict === "changed") {
        return { ...result, error: `Something else changed the panel to ${describePanelState(result.state)}; Reprompty left it alone` };
      }
      result.reverted = true;
    }
    return {
      ...result,
      error: `The panel still shows ${describePanelState(result.state)} after ${result.tries} tries (wanted ${[choice.modelName, effortName].filter(Boolean).join(" · ")})`,
    };
  } catch (err) {
    return { ...result, error: err instanceof Error ? err.message : String(err) };
  }
}

// One recheck per panel: a newer switch replaces an older one's.
const rechecks = new Map<string, symbol>();

/**
 * A switch made while the agent is mid-turn can be undone when the turn ends,
 * when the panel re-reads what Claude Code is using. This waits for the turn to
 * end, reads the picker again and, only if the panel went back to what it had
 * before, applies the switch once more. Resolves to null when nothing needed
 * doing, the panel went away, or the turn outlasted maxWaitMs.
 */
export async function recheckAfterTurn(
  panel: ClaudePanel,
  choice: ModelChoice,
  before: ClaudePanelState | undefined,
  options: { pollMs?: number; maxWaitMs?: number; settleMs?: number; run?: ModelScriptRunner } = {}
): Promise<PanelSwitchResult | null> {
  const run = options.run ?? runModelScript;
  const token = Symbol(panel.window);
  rechecks.set(panel.target.id, token);
  const current = () => rechecks.get(panel.target.id) === token;
  const deadline = Date.now() + (options.maxWaitMs ?? 15 * 60 * 1000);
  try {
    for (;;) {
      if (!current()) return null;
      const probe = await run(panel.target, { mode: "busy" });
      if (probe.error) return null;
      if (probe.busy !== true) break;
      if (Date.now() > deadline) return null;
      await sleep(options.pollMs ?? 2000);
    }
    // When a turn ends the panel re-reads Claude Code's settings; give it a moment.
    await sleep(options.settleMs ?? 1500);
    if (!current()) return null;
    const check = await run(panel.target, { mode: "read" });
    const state = toState(check);
    if (check.error || !state || compareToChoice(state, choice, before) !== "went-back") return null;
    return { ...(await applyToPanel(panel, choice, { attempts: 1, settleMs: options.settleMs, run })), reverted: true };
  } catch {
    return null;
  } finally {
    if (current()) rechecks.delete(panel.target.id);
  }
}

/** The Claude Code panel of the VS Code window whose title matches. */
export async function findClaudePanel(port: number, windowTitle?: string): Promise<ClaudePanel | { error: string }> {
  return resolveAgentTarget(port, "claude-code", windowTitle);
}

/** Every Claude Code webview in every VS Code window, found in one pass. */
export async function listClaudePanels(port: number): Promise<ClaudePanel[]> {
  const groups = groupTargetsByPage(await getCdpTargets(port));
  return groups.flatMap((group) =>
    group.iframes
      .filter((frame) => mapTargetUrlToAgent(frame.url) === "claude-code")
      .map((target) => ({ target, window: group.page.title }))
  );
}

export async function readClaudePanelModel(
  port: number,
  options: { windowTitle?: string } = {}
): Promise<{ success: boolean; window?: string; state?: ClaudePanelState; error?: string }> {
  try {
    const panel = await findClaudePanel(port, options.windowTitle);
    if ("error" in panel) return { success: false, error: panel.error };
    const value = await runModelScript(panel.target, { mode: "read" });
    if (value.error) return { success: false, window: panel.window, error: describeModelError(value) };
    return { success: true, window: panel.window, state: toState(value) };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Switches one window's Claude Code panel. When the agent was mid-turn, a
 * recheck runs in the background after the turn ends; onRecheck gets its result
 * when it had to act.
 */
export async function setClaudePanelModel(
  port: number,
  options: { windowTitle?: string; choice: ModelChoice; onRecheck?: (result: PanelSwitchResult) => void }
): Promise<PanelSwitchResult & { recheckAfterTurn: boolean }> {
  const panel = await findClaudePanel(port, options.windowTitle).catch((err: Error) => ({ error: err.message }));
  if ("error" in panel) {
    return { success: false, window: options.windowTitle ?? "", tries: 0, reverted: false, recheckAfterTurn: false, error: panel.error };
  }
  const result = await applyToPanel(panel, options.choice);
  const recheck = result.success && result.state?.busy === true;
  if (recheck) {
    void recheckAfterTurn(panel, options.choice, result.before).then((later) => {
      if (later) options.onRecheck?.(later);
    });
  }
  return { ...result, recheckAfterTurn: recheck };
}

function outcomeOf(result: PanelSwitchResult, note = ""): PanelSwitchOutcome {
  if (!result.success) return { window: result.window, ok: false, detail: result.error ?? "failed" };
  const tries = result.tries > 1 ? ` (applied ${result.tries} times)` : "";
  return { window: result.window, ok: true, detail: `${describePanelState(result.state)}${tries}${note}` };
}

/**
 * Switches every Claude Code panel, one after another: each panel saves Claude
 * Code's settings file, and saves made at the same moment can clash. Webviews
 * without a model button, such as the sessions list, aren't chats and are
 * skipped. Returns no outcomes when no panel was reached.
 */
export async function switchAllClaudePanels(
  port: number,
  choice: ModelChoice,
  options: { gapMs?: number; onRecheck?: (outcome: PanelSwitchOutcome) => void } = {}
): Promise<PanelSwitchOutcome[]> {
  const outcomes: PanelSwitchOutcome[] = [];
  for (const panel of await listClaudePanels(port)) {
    if (outcomes.length > 0) await sleep(options.gapMs ?? 1500);
    const probe = await runModelScript(panel.target, { mode: "busy" }).catch(() => ({ error: "unreachable" }));
    if (probe.error === "model_pill_not_found") continue;

    const result = await applyToPanel(panel, choice);
    const recheck = result.success && result.state?.busy === true;
    outcomes.push(outcomeOf(result, recheck ? ", checked again when its turn ends" : ""));
    if (recheck) {
      void recheckAfterTurn(panel, choice, result.before).then((later) => {
        if (later) options.onRecheck?.(outcomeOf(later, " after its turn ended"));
      });
    }
  }
  return outcomes;
}
