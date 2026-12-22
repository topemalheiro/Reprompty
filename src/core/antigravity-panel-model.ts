import {
  getCdpTargets,
  groupTargetsByPage,
  mapTargetUrlToAgent,
  runPageScript,
  type CdpTarget,
} from "./cdp-client.js";
import type { EffortLevel } from "./claude-models.js";
import type { PanelSwitchOutcome } from "./claude-panel-model.js";

export interface AntigravityPanel {
  target: CdpTarget;
  window: string;
}

const AGY_EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** Every Antigravity chat webview iframe (uses its nested cross-origin iframe target). */
export async function listAntigravityPanels(port: number): Promise<AntigravityPanel[]> {
  const groups = groupTargetsByPage(await getCdpTargets(port));
  const panels: AntigravityPanel[] = [];
  for (const group of groups) {
    const outer = group.iframes.find((f) => mapTargetUrlToAgent(f.url) === "antigravity");
    if (!outer) continue;
    const inner = group.iframes.find((f) => f.parentId === outer.id);
    panels.push({ target: inner ?? outer, window: group.page.title });
  }
  return panels;
}

/**
 * Builds a passive, read-only script that reads the current model label from
 * the button's aria-label (and the plan footer only if the menu is already open).
 * Never clicks the model selector or dispatches Escape, so polling can't flash
 * the dropdown open while the user is working.
 */
export function buildAntigravityInfoScript(): string {
  return `
  (() => {
    const btn = document.querySelector('button[aria-label^="Select model"]');
    if (!btn) return { error: 'no_model_button' };
    const aria = btn.getAttribute('aria-label') || '';
    const currentModel = aria.replace(/^Select model,\\s*current:\\s*/i, '').trim() || btn.textContent?.trim() || null;
    const footer = document.querySelector('[data-testid="model-selector-plan-footer"]');
    let plan = null;
    if (footer) {
      const firstSpan = footer.querySelector('span > span') || footer.querySelector('span');
      const txt = (firstSpan?.textContent || footer.textContent || '').trim();
      const match = /^(Google AI Ultra|Google AI Pro|Google AI Plus|Team Premium|Team Standard|Gemini Enterprise|Free)/i.exec(txt);
      plan = match ? match[1] : txt.split(/Higher limits|Upgrade/i)[0].trim() || null;
    }
    return { currentModel, plan };
  })()
  `;
}

/** Passively read current model label (and plan name if the menu is already open). */
export async function readAntigravityPanelInfo(
  port: number
): Promise<{ plan?: string; currentModel?: string; window?: string } | null> {
  const panels = await listAntigravityPanels(port).catch(() => []);
  if (panels.length === 0) return null;
  const panel = panels[0];
  const res = await runPageScript(panel.target, buildAntigravityInfoScript(), 5000).catch(() => null);
  if (!res || res.error) return null;
  return {
    window: panel.window,
    currentModel: typeof res.currentModel === "string" ? res.currentModel : undefined,
    plan: typeof res.plan === "string" ? res.plan : undefined,
  };
}

export function buildAntigravitySwitchScript(options: { modelName?: string; effort?: EffortLevel }): string {
  const effortLabel = options.effort ? AGY_EFFORT_LABELS[options.effort] : undefined;
  return `
  (async () => {
    const opts = ${JSON.stringify({ modelName: options.modelName ?? null, effortLabel: effortLabel ?? null })};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function waitFor(fn, ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(50); }
      return fn();
    }
    function closeMenu(btn) {
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    }
    function currentLabel(btn) {
      const aria = btn.getAttribute('aria-label') || '';
      return aria.replace(/^Select model,\\s*current:\\s*/i, '').trim() || (btn.textContent || '').trim();
    }

    const btn = document.querySelector('button[aria-label^="Select model"]');
    if (!btn) return { error: 'model_button_not_found' };
    const before = currentLabel(btn);

    let targetBase = opts.modelName;
    if (!targetBase) {
      // Keep the current model base name, just change effort.
      targetBase = before.replace(/\\s+(Low|Medium|High|Extra High|XHigh|Max)$/i, '').trim();
    }

    btn.click();
    const rows = await waitFor(() => {
      const found = Array.from(document.querySelectorAll('[role="menuitem"][data-testid="model-selector-effort-group-row"], [role="menuitem"]'));
      return found.length > 0 ? found : null;
    }, 2000);
    if (!rows) return { error: 'model_menu_did_not_open' };

    const wantedLower = targetBase.toLowerCase();
    const row = rows.find((el) => {
      const base = (el.getAttribute('data-model-base') || '').trim().toLowerCase();
      if (base && base === wantedLower) return true;
      const text = (el.textContent || '').trim().toLowerCase();
      return text.startsWith(wantedLower);
    });
    if (!row) {
      closeMenu(btn);
      return { error: 'model_not_found', wanted: targetBase, before };
    }

    if (opts.effortLabel && row.getAttribute('data-testid') === 'model-selector-effort-group-row') {
      row.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
      row.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      row.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      const submenu = await waitFor(() => document.querySelector('[role="menu"][data-nested]'), 1500);
      if (!submenu) {
        closeMenu(btn);
        return { error: 'effort_submenu_not_found', before };
      }
      const wantedEffort = opts.effortLabel.toLowerCase();
      const effortItem = Array.from(submenu.querySelectorAll('[role="menuitem"]')).find((el) => {
        const t = (el.textContent || '').trim().toLowerCase();
        return t === wantedEffort || (wantedEffort === 'extra high' && t === 'xhigh');
      });
      if (!effortItem) {
        closeMenu(btn);
        return { error: 'effort_not_offered', wanted: opts.effortLabel, before };
      }
      effortItem.click();
    } else {
      row.click();
    }

    await sleep(300);
    const after = currentLabel(btn);
    return { ok: true, before, after };
  })()
  `;
}

export async function switchAllAntigravityPanels(
  port: number,
  choice: { modelName?: string; effort?: EffortLevel }
): Promise<PanelSwitchOutcome[]> {
  const panels = await listAntigravityPanels(port);
  const outcomes: PanelSwitchOutcome[] = [];
  for (const panel of panels) {
    try {
      const res = await runPageScript(panel.target, buildAntigravitySwitchScript(choice), 15000);
      if (res.ok) {
        outcomes.push({
          window: panel.window,
          ok: true,
          detail: String(res.after || [choice.modelName, choice.effort].filter(Boolean).join(" · ")),
        });
      } else {
        outcomes.push({
          window: panel.window,
          ok: false,
          detail: String(res.error || "failed"),
        });
      }
    } catch (err) {
      outcomes.push({
        window: panel.window,
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return outcomes;
}
