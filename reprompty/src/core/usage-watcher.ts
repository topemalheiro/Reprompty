import type { ClaudeAccount, ClaudeCodeSnapshot, ClaudeUsage } from "./claude-code.js";
import { resolveModelChoice, type ClaudeModel, type ModelChoice } from "./claude-models.js";
import type { PanelSwitchOutcome } from "./claude-panel-model.js";
import {
  followUsage,
  parseUsageThrottle,
  switchTrigger,
  type UsageSwitchRecord,
  type UsageThrottle,
} from "./usage-throttle.js";

export interface UsageState {
  account?: ClaudeAccount;
  usage: ClaudeUsage | null;
  models: ClaudeModel[];
  /** When usage was last read */
  checkedAt?: number;
  error?: string;
  checking: boolean;
  switching: boolean;
  throttle: UsageThrottle;
  lastSwitch?: UsageSwitchRecord;
}

export interface UsageWatcherDeps {
  fetchSnapshot: () => Promise<ClaudeCodeSnapshot>;
  /** Switches every Claude Code panel; onRecheck gets panels switched again after their turn ended. */
  switchPanels: (choice: ModelChoice, onRecheck: (outcome: PanelSwitchOutcome) => void) => Promise<PanelSwitchOutcome[]>;
  loadThrottle: () => UsageThrottle;
  saveThrottle: (throttle: UsageThrottle) => void;
  loadLastSwitch: () => UsageSwitchRecord | null;
  saveLastSwitch: (record: UsageSwitchRecord) => void;
  onChange: (state: UsageState) => void;
  intervalMs?: number;
  now?: () => number;
}

const MAX_BACKOFF_MS = 10 * 60 * 1000;

/**
 * Reads 5-hour usage through Claude Code once a minute while the throttle is on
 * or the Accounts tab is open. While the throttle is off it keeps the threshold
 * ahead of the usage; while on, it switches the Claude Code panels once per
 * 5-hour window when usage reaches the threshold. It is the only code that
 * saves the throttle setting.
 */
export class UsageWatcher {
  private state: UsageState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private current: Promise<void> | null = null;
  private lastKey: string | null;
  private viewers = 0;
  private failures = 0;
  private switchAgain = false;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: UsageWatcherDeps) {
    this.intervalMs = deps.intervalMs ?? 60000;
    this.now = deps.now ?? Date.now;
    const lastSwitch = deps.loadLastSwitch() ?? undefined;
    this.lastKey = lastSwitch?.key ?? null;
    this.state = { usage: null, models: [], checking: false, switching: false, throttle: deps.loadThrottle(), lastSwitch };
  }

  /** Starts checking if the throttle is on. */
  start(firstDelayMs = 5000): void {
    if (this.state.throttle.enabled) this.schedule(firstDelayMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  getState(): UsageState {
    return this.state;
  }

  /** The Accounts tab opened or closed. While it is open, usage is read every minute. */
  async setViewing(viewing: boolean): Promise<UsageState> {
    this.viewers = Math.max(0, this.viewers + (viewing ? 1 : -1));
    if (!this.wanted()) {
      this.stop();
      return this.state;
    }
    const stale = !this.state.checkedAt || this.now() - this.state.checkedAt >= this.intervalMs;
    if (stale) await this.refresh();
    if (!this.timer && this.wanted()) this.schedule(this.intervalMs);
    return this.state;
  }

  /** Reads usage now; a check already running is awaited instead. */
  async refresh(): Promise<UsageState> {
    this.current ??= this.check().finally(() => {
      this.current = null;
    });
    await this.current;
    return this.state;
  }

  /** Saves a change to the throttle, keeping the threshold ahead of usage while it is off. */
  async setThrottle(patch: Partial<UsageThrottle>): Promise<UsageState> {
    const saved = this.deps.loadThrottle();
    const merged = parseUsageThrottle({ ...saved, ...patch }) ?? saved;
    const next = followUsage(merged, this.state.usage, this.now());
    this.deps.saveThrottle(next);
    this.update({ throttle: next });
    // Unticking re-arms the switch for this 5-hour window, also after a restart.
    if (saved.enabled && !next.enabled) {
      this.lastKey = null;
      const last = this.state.lastSwitch;
      if (last?.key) this.record({ ...last, key: undefined });
    }
    if (!this.wanted()) this.stop();
    else if (!this.timer) this.schedule(this.intervalMs);

    if (this.current) await this.current;
    await this.maybeSwitch();
    return this.state;
  }

  private wanted(): boolean {
    return this.state.throttle.enabled || this.viewers > 0;
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh().finally(() => {
        if (!this.wanted() || this.timer) return;
        // Back off while Claude Code keeps failing: 2, 4, 8, then 10 minutes.
        const backoff = this.failures === 0 ? 1 : 2 ** Math.min(this.failures, 4);
        this.schedule(Math.min(MAX_BACKOFF_MS, this.intervalMs * backoff));
      });
    }, delayMs);
  }

  private update(patch: Partial<UsageState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onChange(this.state);
  }

  private async check(): Promise<void> {
    this.update({ checking: true });
    let snapshot: ClaudeCodeSnapshot;
    try {
      snapshot = await this.deps.fetchSnapshot();
    } catch (err) {
      this.failures++;
      this.update({ error: err instanceof Error ? err.message : String(err), checking: false });
      return;
    }
    this.failures = 0;
    // Read the setting after the await: a change saved during the check must not be overwritten.
    const saved = this.deps.loadThrottle();
    const throttle = followUsage(saved, snapshot.usage, this.now());
    if (throttle !== saved) this.deps.saveThrottle(throttle);
    this.update({
      account: snapshot.account,
      models: snapshot.models.length > 0 ? snapshot.models : this.state.models,
      usage: snapshot.usage,
      error: snapshot.usageError,
      checkedAt: this.now(),
      checking: false,
      throttle,
    });
    await this.maybeSwitch();
  }

  private async maybeSwitch(): Promise<void> {
    if (this.state.switching) {
      this.switchAgain = true;
      return;
    }
    const { throttle, usage } = this.state;
    const key = switchTrigger(throttle, usage, this.lastKey, this.now());
    if (!key || !usage) return;

    const base = { at: this.now(), percent: usage.fiveHourPercent, model: throttle.model, effort: throttle.effort };
    const resolved = resolveModelChoice(this.state.models, throttle.model, throttle.effort);
    if ("error" in resolved) {
      // Not remembered: once the choice is fixed, the next check switches.
      if (this.state.lastSwitch?.error !== resolved.error) this.record({ ...base, results: [], error: resolved.error });
      return;
    }

    this.update({ switching: true });
    let results: PanelSwitchOutcome[] = [];
    let error: string | undefined;
    try {
      results = await this.deps.switchPanels(resolved.choice, (outcome) => this.recordRecheck(key, outcome));
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // Remembered only when a panel was reached, so a closed VS Code is retried at the next check.
    const reached = results.length > 0;
    if (reached) this.lastKey = key;
    else error ??= "No Claude Code panel is open";
    this.state = { ...this.state, switching: false };
    this.record({ ...base, results, ...(error ? { error } : {}), ...(reached ? { key } : {}) });

    if (this.switchAgain) {
      this.switchAgain = false;
      await this.maybeSwitch();
    }
  }

  private recordRecheck(key: string, outcome: PanelSwitchOutcome): void {
    const record = this.state.lastSwitch;
    if (!record || record.key !== key) return;
    const results = record.results.filter((result) => result.window !== outcome.window);
    this.record({ ...record, results: [...results, outcome] });
  }

  private record(record: UsageSwitchRecord): void {
    this.deps.saveLastSwitch(record);
    this.update({ lastSwitch: record });
  }
}
