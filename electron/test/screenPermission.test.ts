import { describe, expect, it, vi } from "vitest";
import { askForScreenRecording, SCREEN_RECORDING_SETTINGS, type ScreenPermissionDeps } from "../src/main/screenPermission";

function deps(overrides: Partial<ScreenPermissionDeps> = {}): ScreenPermissionDeps {
  return {
    platform: "darwin",
    status: () => "denied",
    listScreens: vi.fn(async () => []),
    open: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("asking for Screen Recording from the app itself", () => {
  it("lists screens from the app's own process and opens the Screen Recording pane", async () => {
    // 2026-12-10: the helper's request was denied without a prompt, so the app never appeared
    // in System Settings.
    const d = deps();
    expect(await askForScreenRecording(d)).toBe("asked");
    expect(d.listScreens).toHaveBeenCalledOnce();
    expect(d.open).toHaveBeenCalledWith(SCREEN_RECORDING_SETTINGS);
  });

  it("does nothing once it's allowed", async () => {
    const d = deps({ status: () => "granted" });
    expect(await askForScreenRecording(d)).toBe("granted");
    expect(d.listScreens).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
  });

  it("still opens the pane when listing screens fails", async () => {
    const d = deps({ listScreens: vi.fn(async () => Promise.reject(new Error("denied"))) });
    expect(await askForScreenRecording(d)).toBe("asked");
    expect(d.open).toHaveBeenCalledOnce();
  });

  it("is only for macOS", async () => {
    const d = deps({ platform: "win32" });
    expect(await askForScreenRecording(d)).toBe("not_mac");
    expect(d.listScreens).not.toHaveBeenCalled();
  });
});
