import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryLog } from "../src/main/timingLog";
import { UPDATE_FEED, updateLabel, Updates, type UpdaterLike } from "../src/main/updates";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function setup(partial: Partial<UpdaterLike> = {}) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const calls: string[] = [];
  const updater = {
    setFeedURL: ({ url }: { url: string }) => calls.push(`feed ${url}`),
    checkForUpdates: () => calls.push("check"),
    quitAndInstall: () => calls.push("install"),
    on: (event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener),
    ...partial,
  } as unknown as UpdaterLike;
  const changed = vi.fn();
  const updates = new Updates({ updater, log: new MemoryLog(), changed, shutDown: async () => void calls.push("shut down") });
  return { updates, calls, changed, emit: (event: string, ...args: unknown[]) => listeners.get(event)!(...args) };
}

describe("updates", () => {
  it("looks a while after launch and then every few hours", () => {
    const { updates, calls, emit } = setup();
    updates.start();
    expect(calls).toEqual([`feed ${UPDATE_FEED}`]);
    vi.advanceTimersByTime(30_000);
    expect(calls.filter((call) => call === "check")).toHaveLength(1);
    emit("update-not-available");
    vi.advanceTimersByTime(4 * 60 * 60 * 1_000);
    expect(calls.filter((call) => call === "check")).toHaveLength(2);
    updates.stop();
  });

  it("installs only when asked, after shutting down", async () => {
    const { updates, calls, emit } = setup();
    updates.start();
    await updates.restart();
    expect(calls).not.toContain("install");
    updates.check();
    emit("update-available");
    updates.check(); // Already downloading.
    emit("update-downloaded", {}, "", "0.32.0");
    expect(updateLabel(updates.state)).toEqual({ label: "Restart to Update to 0.32.0", action: "restart" });
    expect(calls).not.toContain("install");
    await updates.restart();
    expect(calls.slice(1)).toEqual(["check", "shut down", "install"]);
  });

  it("a failed check can be tried again; an odd version name isn't shown", () => {
    const { updates, calls, emit } = setup();
    updates.start();
    updates.check();
    emit("error", new Error("offline"));
    expect(updateLabel(updates.state).action).toBe("check");
    updates.check();
    expect(calls.filter((call) => call === "check")).toHaveLength(2);
    emit("update-downloaded", {}, "", "<b>free prizes</b>");
    expect(updateLabel(updates.state).label).toBe("Restart to Update");
    updates.stop();
  });

  it("a copy that can't update itself says so and doesn't check", () => {
    const { updates, calls } = setup({
      setFeedURL: () => {
        throw new Error("not signed");
      },
    });
    updates.start();
    vi.advanceTimersByTime(60_000);
    expect(updates.state.kind).toBe("failed");
    expect(calls).toEqual([]);
  });
});
