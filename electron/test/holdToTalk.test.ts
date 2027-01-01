import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_AFTER_MS, PressInterpreter } from "../src/main/holdToTalk";

describe("PressInterpreter (⌃⌥Space)", () => {
  let calls: string[];
  let press: PressInterpreter;

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    press = new PressInterpreter({
      quickPress: () => calls.push("quick"),
      holdStarted: () => calls.push("hold-start"),
      holdEnded: () => calls.push("hold-end"),
    });
  });

  afterEach(() => vi.useRealTimers());

  it("a quick press opens the panel for typing", () => {
    press.down();
    vi.advanceTimersByTime(100);
    press.up();
    expect(calls).toEqual(["quick"]);
  });

  it("holding past 350 ms talks: begin on the threshold, end on release", () => {
    press.down();
    vi.advanceTimersByTime(HOLD_AFTER_MS - 1);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["hold-start"]);
    expect(press.isHolding).toBe(true);
    vi.advanceTimersByTime(2_000);
    press.up();
    expect(calls).toEqual(["hold-start", "hold-end"]);
    expect(press.isHolding).toBe(false);
  });

  it("releasing just before the threshold is still a quick press, and no hold starts later", () => {
    press.down();
    vi.advanceTimersByTime(HOLD_AFTER_MS - 1);
    press.up();
    vi.advanceTimersByTime(1_000);
    expect(calls).toEqual(["quick"]);
  });

  it("key repeat (more downs while held) is ignored", () => {
    press.down();
    vi.advanceTimersByTime(200);
    press.down();
    vi.advanceTimersByTime(200);
    press.down();
    expect(calls).toEqual(["hold-start"]);
    press.up();
    expect(calls).toEqual(["hold-start", "hold-end"]);
  });

  it("an up without a down is ignored (e.g. after the helper restarted mid-press)", () => {
    press.up();
    expect(calls).toEqual([]);
  });

  it("press, release, press again: each counts on its own", () => {
    press.down();
    press.up();
    press.down();
    vi.advanceTimersByTime(HOLD_AFTER_MS);
    press.up();
    expect(calls).toEqual(["quick", "hold-start", "hold-end"]);
  });

  it("reset ends a hold in progress and forgets a pending press", () => {
    press.down();
    vi.advanceTimersByTime(HOLD_AFTER_MS);
    press.reset();
    expect(calls).toEqual(["hold-start", "hold-end"]);
    press.down();
    press.reset();
    vi.advanceTimersByTime(1_000);
    press.up();
    expect(calls).toEqual(["hold-start", "hold-end"]);
  });
});
