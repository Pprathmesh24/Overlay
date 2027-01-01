import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HelperError, type HelperClient } from "../src/main/helper/helperClient";
import { DEFAULT_SETTINGS, type Settings } from "../src/main/settings";
import { SettingsController, type SettingsDeps } from "../src/main/settingsController";
import { needsAttention, openingSection, SECTION_TITLES, SETTINGS_SECTIONS } from "../src/main/settingsSection";
import { MemoryLog } from "../src/main/timingLog";
import type { SettingsViewState } from "../src/shared/ipc";
import type { PermissionsStatus } from "../src/shared/protocol";

// The Settings window: its panes, what each control does, and what it never shows.

describe("SettingsSection", () => {

  it("opens on what needs setting up, then on the pane used last", () => {
    const base = {
      remembered: "voice",
      needsPermissions: false,
      needsKey: false,
    };
    expect(openingSection({ ...base, needsPermissions: true, needsKey: true })).toBe("permissions");
    expect(openingSection({ ...base, needsKey: true })).toBe("apiKey");
    expect(openingSection(base)).toBe("voice");
  });

  it("marks Permissions, API Key and Talk when they need setting up", () => {
    const fine = { accessibility: true, screenRecording: true, hasKey: true, wakeWord: true, canHear: true };
    expect(SETTINGS_SECTIONS.filter((section) => needsAttention(section, fine))).toEqual([]);
    expect(needsAttention("permissions", { ...fine, screenRecording: false })).toBe(true);
    expect(needsAttention("apiKey", { ...fine, hasKey: false })).toBe(true);
    expect(needsAttention("talk", { ...fine, canHear: false })).toBe(true);
    expect(needsAttention("talk", { ...fine, canHear: false, wakeWord: false })).toBe(false);
  });
});

// MARK: SettingsController

const GRANTED: PermissionsStatus = { accessibility: true, screenRecording: true, microphone: "granted", speechRecognition: "granted" };

interface SetupOptions {
  settings?: Partial<Settings>;
  hasKey?: boolean;
  canReportErrors?: boolean;
  fail?: Record<string, string>;
}

function setup(options: SetupOptions = {}) {
  let settings: Settings = { ...DEFAULT_SETTINGS, ...options.settings };
  const requests: Array<{ method: string; params: unknown }> = [];
  const answers: Record<string, unknown> = {
    "settings.read": { voice: "natural:am_adam", lowerSound: false, ocrMode: "always" },
    "speech.voices": {
      voices: [
        { id: "natural:af_heart", name: "Heart", detail: "US English", kind: "natural" },
        { id: "com.apple.voice.compact.en-GB.Daniel", name: "Daniel", detail: "British English", kind: "system" },
      ],
    },
    "permissions.status": GRANTED,
  };
  const request = (async (method: string, params?: unknown) => {
    requests.push({ method, params });
    const failure = options.fail?.[method];
    if (failure) throw new HelperError(failure as "failed", "fake", method);
    return answers[method] ?? {};
  }) as unknown as HelperClient["request"];
  const states: SettingsViewState[] = [];
  const requestPermissions = vi.fn();
  const wakeWordChanged = vi.fn();
  const saveKey = vi.fn((key: string) => key.startsWith("sk-"));
  const log = new MemoryLog();
  let hasKey = options.hasKey ?? true;
  const deps: SettingsDeps = {
    store: {
      get: () => settings,
      update: (partial) => {
        settings = { ...settings, ...partial };
      },
    },
    request,
    requestPermissions,
    wakeWordChanged,
    hasKey: () => hasKey,
    saveKey: async (key) => {
      const saved = saveKey(key);
      if (saved) hasKey = true;
      return saved;
    },
    keyNote: "Kept safe.",
    push: (state) => states.push(state),
    log,
    version: "0.20.1",
    canReportErrors: options.canReportErrors ?? false,
  };
  const controller = new SettingsController(deps);
  return { controller, requests, states, requestPermissions, wakeWordChanged, saveKey, log, settings: () => settings, last: () => states.at(-1)! };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("SettingsController", () => {
  it("first start: imports the Swift app's helper settings, then pushes them at every start", async () => {
    const { controller, requests, settings } = setup();
    await controller.helperStarted();
    expect(settings()).toMatchObject({ voice: "natural:am_adam", lowerSound: false, ocrMode: "always", helperSettingsOwned: true });
    expect(requests.map((request) => request.method)).toEqual(["settings.read", "settings.apply"]);
    expect(requests[1]?.params).toEqual({ voice: "natural:am_adam", lowerSound: false, ocrMode: "always" });

    requests.length = 0;
    await controller.helperStarted(); // a restarted helper
    expect(requests.map((request) => request.method)).toEqual(["settings.apply"]);
  });

  it("an older helper without settings.read: nothing is pushed, so it keeps the Swift settings", async () => {
    const { controller, requests, settings, log } = setup({ fail: { "settings.read": "unknown_method" } });
    await controller.helperStarted();
    expect(settings().helperSettingsOwned).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(["settings.read"]);
    expect(log.lines.some((line) => line.includes("settings import_failed code=unknown_method"))).toBe(true);
  });

  it("changing a helper setting applies just that one and makes them the person's", async () => {
    const { controller, requests, settings } = setup({ fail: { "settings.read": "unknown_method" } });
    await controller.helperStarted();
    controller.act({ type: "setOcrMode", mode: "off" });
    controller.act({ type: "setOcrMode", mode: "sometimes" }); // ignored
    controller.act({ type: "setLowerSound", on: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.filter((request) => request.method === "settings.apply").map((request) => request.params)).toEqual([
      { ocrMode: "off" },
      { lowerSound: false },
    ]);
    expect(settings()).toMatchObject({ ocrMode: "off", lowerSound: false, helperSettingsOwned: true });
  });

  it("opens on Permissions while one is missing, else API Key without a key, else the pane used last", async () => {
    const first = setup({ settings: { settingsSection: "voice" }, hasKey: false });
    await first.controller.helperStarted();
    first.controller.setPermissions({ ...GRANTED, screenRecording: false });
    first.controller.opened();
    expect(first.last().section).toBe("permissions");
    expect(first.last().sidebar.find((item) => item.id === "permissions")?.attention).toBe(true);
    first.controller.closed();

    first.controller.setPermissions(GRANTED);
    first.controller.opened();
    expect(first.last().section).toBe("apiKey");
    first.controller.closed();

    const second = setup({ settings: { settingsSection: "voice" } });
    second.controller.setPermissions(GRANTED);
    second.controller.opened();
    expect(second.last().section).toBe("voice");
    second.controller.act({ type: "select", section: "privacy" });
    expect(second.settings().settingsSection).toBe("privacy");
    second.controller.act({ type: "select", section: "nonsense" });
    expect(second.settings().settingsSection).toBe("privacy");
    second.controller.closed();
  });

  it("Grant goes through the app's permission path; Screen Recording too", () => {
    const { controller, requestPermissions } = setup();
    controller.act({ type: "grant", what: "screenRecording" });
    controller.act({ type: "grant", what: "accessibility" });
    controller.act({ type: "grant", what: "hearing" });
    controller.act({ type: "grant", what: "camera" });
    expect(requestPermissions.mock.calls).toEqual([[["screenRecording"]], [["accessibility"]], [["microphone", "speechRecognition"]]]);
  });

  it("saves a key without ever showing it again or logging it", async () => {
    const { controller, states, saveKey, log } = setup({ hasKey: false });
    controller.setPermissions(GRANTED);
    controller.opened();
    controller.act({ type: "saveKey", key: "not-a-key" });
    await vi.waitFor(() => expect(states.at(-1)!.keySaveFailed).toBe(true));
    expect(controller.view().keySaveFailed).toBe(true);
    controller.act({ type: "saveKey", key: "sk-ant-secret-123" });
    await vi.waitFor(() => expect(states.at(-1)!.keySaveFailed).toBe(false));
    expect(states.at(-1)).toMatchObject({ hasKey: true, keyNote: "Kept safe." });
    expect(saveKey).toHaveBeenLastCalledWith("sk-ant-secret-123");
    expect(controller.view()).toMatchObject({ hasKey: true, keySaveFailed: false });
    expect(JSON.stringify(states)).not.toContain("sk-ant-secret");
    expect(log.lines.join("\n")).not.toContain("sk-ant");
    controller.closed();
  });

  it("the model: the three with their details, any other id listed as it is; drives the setting", () => {
    const { controller, settings } = setup({ settings: { model: "claude-test-1" } });
    expect(controller.view().models.map((option) => option.label)).toEqual([
      "Haiku 5.5 (cheapest, less accurate, about 0.1¢ a step)",
      "Sonnet 5.6 (recommended, about 2.5¢ a step)",
      "Opus 5.5 (most capable, about 5¢ a step)",
      "claude-test-1",
    ]);
    controller.act({ type: "setModel", model: "claude-opus-5-5" });
    controller.act({ type: "setModel", model: "gpt-4" });
    expect(settings().model).toBe("claude-opus-5-5");
  });

  it("error reports: off until switched on, and shown only by a build that can send them", () => {
    const { controller, settings } = setup({});
    expect(DEFAULT_SETTINGS.errorReports).toBeNull();
    expect(controller.view().errorReports).toBeNull();
    controller.act({ type: "setErrorReports", on: true });
    expect(settings().errorReports).toBeNull();

    const able = setup({ canReportErrors: true });
    expect(able.controller.view().errorReports).toBe(false);
    able.controller.act({ type: "setErrorReports", on: "yes" });
    expect(able.settings().errorReports).toBeNull();
    able.controller.act({ type: "setErrorReports", on: true });
    expect(able.controller.view().errorReports).toBe(true);
  });

  it("turning the wake word on without hearing permission asks for it, and applies it", () => {
    const { controller, requestPermissions, wakeWordChanged, settings } = setup();
    controller.setPermissions({ ...GRANTED, microphone: "notDetermined" });
    controller.act({ type: "setWakeWord", on: true });
    expect(settings().wakeWord).toBe(true);
    expect(requestPermissions).toHaveBeenCalledWith(["microphone", "speechRecognition"]);
    expect(wakeWordChanged).toHaveBeenCalledOnce();
    expect(controller.view().sidebar.find((item) => item.id === "talk")?.attention).toBe(true);
  });

  it("voices are grouped natural / Apple; only a listed voice can be chosen; Preview plays it and frees the button when done", async () => {
    const { controller, requests, settings, last } = setup({ settings: { helperSettingsOwned: true } });
    await controller.helperStarted();
    controller.setPermissions(GRANTED);
    controller.opened();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().voices).toEqual({
      natural: [{ value: "natural:af_heart", label: "Heart (US English)" }],
      system: [{ value: "com.apple.voice.compact.en-GB.Daniel", label: "Daniel (British English)" }],
    });
    controller.act({ type: "setVoice", voice: "natural:unknown" });
    expect(settings().voice).toBe("natural:af_heart");
    controller.act({ type: "setVoice", voice: "com.apple.voice.compact.en-GB.Daniel" });
    expect(settings().voice).toBe("com.apple.voice.compact.en-GB.Daniel");
    controller.act({ type: "preview" });
    expect(requests.at(-1)).toEqual({ method: "speech.preview", params: { voice: "com.apple.voice.compact.en-GB.Daniel" } });
    expect(last().previewing).toBe(true);
    controller.speechEvent("finished");
    expect(last().previewing).toBe(false);
    controller.act({ type: "preview" });
    controller.closed(); // as Swift's onDisappear
    expect(requests.at(-1)?.method).toBe("speech.stopPreview");
  });

  it("no Preview while Read steps aloud is off", async () => {
    const { controller, requests } = setup({ settings: { speakSteps: false } });
    await controller.helperStarted();
    controller.act({ type: "preview" });
    expect(requests.some((request) => request.method === "speech.preview")).toBe(false);
  });

  it("refreshes permissions every second while open, and not after closing", async () => {
    const { controller, requests } = setup();
    await controller.helperStarted();
    controller.opened();
    const count = () => requests.filter((request) => request.method === "permissions.status").length;
    const opened = count();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(count()).toBe(opened + 3);
    controller.closed();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(count()).toBe(opened + 3);
  });
});
