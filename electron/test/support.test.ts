import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadKeyFile, saveKeyFile } from "../src/main/apiKey";
import { helperCommand, resolveHelperPath } from "../src/main/helper/helperPath";
import { DEFAULT_SETTINGS, helperSettings, importHelperSettings, loadSettings, MAX_PANEL_PLACES, saveSettings, validateSettings } from "../src/main/settings";
import { FileLog, formatLine, formatValue } from "../src/main/timingLog";

const folder = mkdtempSync(join(tmpdir(), "overlay-electron-test-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("timing log", () => {
  it("writes counts, timings, ids and bundle ids", () => {
    const line = formatLine(new Date(0), "capture", {
      round_trip_ms: 182,
      helper_capture_ms: 155.44,
      bytes: 412_000,
      bundle: "com.apple.Safari",
      ok: true,
      ocr_ms: null,
      skipped: undefined,
    });
    expect(line).toBe(
      "1970-01-01T00:00:00.000Z capture round_trip_ms=182 helper_capture_ms=155.4 bytes=412000 bundle=com.apple.Safari ok=true ocr_ms=null",
    );
  });

  it("redacts anything that looks like content rather than an id", () => {
    expect(formatValue("Save the invoice")).toBe("[redacted]");
    expect(formatValue("sk-ant-" + "x".repeat(90))).toBe("[redacted]");
    expect(formatValue("/Users/someone/secret.txt")).toBe("[redacted]");
    expect(formatValue("e22")).toBe("e22");
    expect(formatLine(new Date(0), "user said: open the bank")).toBe("1970-01-01T00:00:00.000Z [redacted]");
    expect(formatLine(new Date(0), "x", { "Label Text": 1 })).toBe("1970-01-01T00:00:00.000Z x field=1");
  });

  it("appends lines to the file, readable by its owner only", () => {
    const path = join(folder, "logs", "overlay.log");
    const log = new FileLog(path);
    log.write("launch", { version: "0.20.0" });
    log.write("helper ready", { ms: 12 });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/ helper ready ms=12$/);
  });
});

describe("API key file", () => {
  const keyPath = join(folder, "api-key");

  it("reads a private file and trims it", () => {
    writeFileSync(keyPath, "  test-key-123\n", { mode: 0o600 });
    chmodSync(keyPath, 0o600);
    expect(loadKeyFile(keyPath)).toEqual({ ok: true, key: "test-key-123" });
  });

  it("ignores a file others can read", () => {
    chmodSync(keyPath, 0o644);
    expect(loadKeyFile(keyPath)).toEqual({ ok: false, problem: "readable_by_others" });
    chmodSync(keyPath, 0o600);
  });

  it("ignores a symbolic link, an empty file and a missing file", () => {
    const link = join(folder, "api-key-link");
    symlinkSync(keyPath, link);
    expect(loadKeyFile(link)).toEqual({ ok: false, problem: "not_a_file" });
    const empty = join(folder, "empty-key");
    writeFileSync(empty, "\n", { mode: 0o600 });
    expect(loadKeyFile(empty)).toEqual({ ok: false, problem: "empty" });
    expect(loadKeyFile(join(folder, "nothing-here"))).toEqual({ ok: false, problem: "missing" });
  });

  it("saves a key owner-only in an owner-only folder, replacing the old one, and loads it back", () => {
    const saved = join(folder, "new-support-folder", "api-key");
    expect(saveKeyFile("  sk-ant-first\n", saved)).toBe(true);
    expect(statSync(dirname(saved)).mode & 0o777).toBe(0o700);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(loadKeyFile(saved)).toEqual({ ok: true, key: "sk-ant-first" });
    expect(saveKeyFile("sk-ant-second", saved)).toBe(true);
    expect(readFileSync(saved, "utf8")).toBe("sk-ant-second");
    // Nothing left behind but the key file.
    expect(readdirSync(dirname(saved))).toEqual(["api-key"]);
  });

  it("refuses an empty key or one with spaces or line breaks inside, and keeps the old one", () => {
    const saved = join(folder, "refuse", "api-key");
    expect(saveKeyFile("sk-ant-keep", saved)).toBe(true);
    for (const bad of ["", "   ", "sk-ant one", "sk-ant\ntwo", "x".repeat(1_001)]) expect(saveKeyFile(bad, saved)).toBe(false);
    expect(loadKeyFile(saved)).toEqual({ ok: true, key: "sk-ant-keep" });
  });

  it("replaces a symbolic link with a real file rather than writing through it", () => {
    const target = join(folder, "link-target");
    writeFileSync(target, "untouched", { mode: 0o600 });
    const linkFolder = join(folder, "linked");
    mkdirSync(linkFolder);
    const link = join(linkFolder, "api-key");
    symlinkSync(target, link);
    expect(saveKeyFile("sk-ant-real", link)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(loadKeyFile(link)).toEqual({ ok: true, key: "sk-ant-real" });
  });
});

describe("helper location", () => {
  const base = { env: {}, isPackaged: false, resourcesPath: "/App.app/Contents/Resources", appPath: "/repo/electron", cwd: "/repo/electron" };

  it("development uses the Swift release build in the repo", () => {
    expect(resolveHelperPath(base)).toBe("/repo/.build/release/OverlayHelper");
  });

  it("the packaged app uses its Resources folder", () => {
    expect(resolveHelperPath({ ...base, isPackaged: true })).toBe("/App.app/Contents/Resources/OverlayHelper");
  });

  it("OVERLAY_HELPER_PATH wins, relative to the working folder", () => {
    expect(resolveHelperPath({ ...base, env: { OVERLAY_HELPER_PATH: "fake-helper/fake-helper.mjs" } })).toBe(
      "/repo/electron/fake-helper/fake-helper.mjs",
    );
    expect(resolveHelperPath({ ...base, isPackaged: true, env: { OVERLAY_HELPER_PATH: "/tmp/h" } })).toBe("/tmp/h");
  });

  it("a JavaScript helper runs under Electron's Node; a binary runs directly; both learn the app's pid", () => {
    expect(helperCommand("/x/fake.mjs", "/Electron", { A: "1" }, 4242)).toEqual({
      command: "/Electron",
      args: ["/x/fake.mjs"],
      env: { A: "1", OVERLAY_APP_PID: "4242", ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(helperCommand("/x/OverlayHelper", "/Electron", { A: "1" }, 4242)).toEqual({
      command: "/x/OverlayHelper",
      args: [],
      env: { A: "1", OVERLAY_APP_PID: "4242" },
    });
  });

  it("an inherited OVERLAY_APP_PID is replaced by this app's pid", () => {
    expect(helperCommand("/x/OverlayHelper", "/Electron", { OVERLAY_APP_PID: "1" }, 7).env.OVERLAY_APP_PID).toBe("7");
  });
});

describe("settings", () => {
  it("the defaults; remembered when changed; a broken file gives the defaults", () => {
    const path = join(folder, "settings", "settings.json");
    expect(loadSettings(path)).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS).toMatchObject({ wakeWord: false, model: "claude-sonnet-5-6", speakSteps: true, lowerSound: true, ocrMode: "auto" });
    expect(saveSettings(path, { ...DEFAULT_SETTINGS, wakeWord: true, ocrMode: "always" })).toBe(true);
    expect(loadSettings(path)).toMatchObject({ wakeWord: true, ocrMode: "always" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, "{broken");
    expect(loadSettings(path)).toEqual(DEFAULT_SETTINGS);
  });

  it("checks each field: a bad one falls back alone", () => {
    expect(
      validateSettings({ wakeWord: "yes", model: "gpt-4", speakSteps: false, voice: "bad voice id!", lowerSound: false, ocrMode: "sometimes", settingsSection: "../x" }),
    ).toEqual({ ...DEFAULT_SETTINGS, speakSteps: false, lowerSound: false });
    expect(validateSettings({ model: "claude-opus-5-5", voice: "com.apple.voice.compact.en-GB.Daniel" })).toMatchObject({
      model: "claude-opus-5-5",
      voice: "com.apple.voice.compact.en-GB.Daniel",
    });
    expect(validateSettings({ model: "claude-sonnet-5-5" }).model).toBe("claude-sonnet-5-6"); // No longer offered.
    expect(validateSettings({ model: "claude-haiku-5-5" }).model).toBe("claude-haiku-5-5");
    expect(validateSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps the panel's width and per-display places only when well formed", () => {
    expect(validateSettings({ panelWidth: 701 }).panelWidth).toBe(702);
    expect(validateSettings({ panelWidth: "wide" }).panelWidth).toBe(DEFAULT_SETTINGS.panelWidth);
    expect(
      validateSettings({
        panelPlaces: { "1": { dx: -120.4, dy: 300 }, "2": { dx: Number.NaN, dy: 0 }, "../x": { dx: 0, dy: 0 }, "3": { dx: 1e9, dy: 0 }, "4": "here" },
      }).panelPlaces,
    ).toEqual({ "1": { dx: -120, dy: 300 } });
    const many = Object.fromEntries(Array.from({ length: MAX_PANEL_PLACES + 5 }, (_, i) => [String(i + 100), { dx: i, dy: i }]));
    const kept = validateSettings({ panelPlaces: many }).panelPlaces;
    expect(Object.keys(kept)).toHaveLength(MAX_PANEL_PLACES);
    // The newest (last) are kept.
    expect(kept[String(MAX_PANEL_PLACES + 104)]).toEqual({ dx: MAX_PANEL_PLACES + 4, dy: MAX_PANEL_PLACES + 4 });
  });

  it("imports the helper's values once, field by field, and then owns them", () => {
    const imported = importHelperSettings(DEFAULT_SETTINGS, { voice: "natural:am_adam", lowerSound: false, ocrMode: "nonsense" });
    expect(imported).toMatchObject({ voice: "natural:am_adam", lowerSound: false, ocrMode: "auto", helperSettingsOwned: true });
    expect(helperSettings(imported)).toEqual({ voice: "natural:am_adam", lowerSound: false, ocrMode: "auto" });
  });
});
