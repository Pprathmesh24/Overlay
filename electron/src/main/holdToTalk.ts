// ⌃⌥Space: a quick press opens the panel for typing, holding it talks. The same rule as the
// Swift app (AppController.hotKeyPressed/Released): the hold starts 350 ms after the press if
// the key is still down; releasing before that is a quick press.
//
// The helper owns the shortcut and reports `down` and `up` (PROTOCOL.md → Events), so this
// only interprets them. Two cases the Swift app never saw are ignored on purpose: a repeated
// `down` while the key is held (key repeat), and an `up` with no `down` before it (for
// example after the helper restarted mid-press), which would otherwise open the panel.

export interface PressActions {
  quickPress(): void;
  holdStarted(): void;
  holdEnded(): void;
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export const HOLD_AFTER_MS = 350;

export class PressInterpreter {
  private keyDown = false;
  private holding = false;
  private timer: unknown;

  constructor(
    private readonly actions: PressActions,
    private readonly holdAfterMs = HOLD_AFTER_MS,
    private readonly timers: Timers = realTimers,
  ) {}

  get isHolding(): boolean {
    return this.holding;
  }

  down(): void {
    if (this.keyDown) return;
    this.keyDown = true;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      if (!this.keyDown) return;
      this.holding = true;
      this.actions.holdStarted();
    }, this.holdAfterMs);
  }

  up(): void {
    if (!this.keyDown) return;
    this.keyDown = false;
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.holding) {
      this.holding = false;
      this.actions.holdEnded();
    } else {
      this.actions.quickPress();
    }
  }

  /** Forgets a press in progress, e.g. when the helper restarts. Ends a hold that was going. */
  reset(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.keyDown = false;
    if (this.holding) {
      this.holding = false;
      this.actions.holdEnded();
    }
  }
}
