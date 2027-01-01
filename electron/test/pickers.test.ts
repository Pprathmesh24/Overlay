import { describe, expect, it, vi } from "vitest";
import { menuTemplate, MENU_ITEM_HEIGHT, MENU_TITLE_INSET, pickerEnabled, pickerMenuPosition } from "../src/main/pickerMenu";
import { DEFAULT_SETTINGS } from "../src/main/settings";
import { SettingsController } from "../src/main/settingsController";
import { MemoryLog } from "../src/main/timingLog";
import type { SettingsViewState } from "../src/shared/ipc";
import { checkedIndex, keyOpensPicker, pickerAction, pickerItems, pickerValueLabel, VOICE_SECTIONS } from "../src/shared/pickers";

// The Settings pickers open real macOS menus (Menu.popup): the items come from here.

function state(partial: Partial<SettingsViewState> = {}): SettingsViewState {
  const controller = new SettingsController({
    store: { get: () => ({ ...DEFAULT_SETTINGS }), update: () => {} },
    request: (async () => ({})) as never,
    requestPermissions: () => {},
    wakeWordChanged: () => {},
    hasKey: () => true,
    saveKey: async () => true,
    keyNote: "",
    push: () => {},
    log: new MemoryLog(),
    version: "test",
  });
  return {
    ...controller.view(),
    voices: {
      natural: [
        { value: "natural:af_heart", label: "Heart (US English)" },
        { value: "natural:bm_george", label: "George (British English)" },
      ],
      system: [{ value: "com.apple.voice.compact.en-GB.Daniel", label: "Daniel (British English)" }],
    },
    ...partial,
  };
}

describe("picker menus", () => {
  it("the model menu: the three models with their details, the current one checked", () => {
    const items = pickerItems("model", state({ model: "claude-sonnet-5-6" }));
    expect(items).toEqual([
      { kind: "option", label: "Haiku 5.5 (cheapest, less accurate, about 0.1¢ a step)", value: "claude-haiku-5-5", checked: false },
      { kind: "option", label: "Sonnet 5.6 (recommended, about 2.5¢ a step)", value: "claude-sonnet-5-6", checked: true },
      { kind: "option", label: "Opus 5.5 (most capable, about 5¢ a step)", value: "claude-opus-5-5", checked: false },
    ]);
    expect(checkedIndex(items)).toBe(1);
    expect(pickerValueLabel("model", state({ model: "claude-sonnet-5-6" }))).toBe("Sonnet 5.6 (recommended, about 2.5¢ a step)");
  });

  it("the text recognition menu: Off, Automatic, Always", () => {
    const items = pickerItems("ocr", state({ ocrMode: "always" }));
    expect(items.map((item) => (item.kind === "option" ? [item.label, item.checked] : item.kind))).toEqual([
      ["Off", false],
      ["Automatic", false],
      ["Always", true],
    ]);
    expect(pickerValueLabel("ocr", state())).toBe("Automatic");
  });

  it("the voice menu: section headers as in Swift, a separator between, the current voice checked", () => {
    const items = pickerItems("voice", state({ voice: "com.apple.voice.compact.en-GB.Daniel" }));
    expect(items.map((item) => (item.kind === "option" ? `${item.checked ? "✓ " : ""}${item.label}` : item.kind === "header" ? `# ${item.label}` : "---"))).toEqual([
      `# ${VOICE_SECTIONS.natural}`,
      "Heart (US English)",
      "George (British English)",
      "---",
      `# ${VOICE_SECTIONS.system}`,
      "✓ Daniel (British English)",
    ]);
    expect(VOICE_SECTIONS).toEqual({ natural: "Natural, made on this Mac", system: "Apple voices" });
    // The checked item is placed over the control, so it counts headers and separators.
    expect(checkedIndex(items)).toBe(5);
  });

  it("a voice that isn't listed shows as Default, checked, after the lists; before the list arrives, only Default", () => {
    const items = pickerItems("voice", state({ voice: "natural:retired" }));
    expect(items.slice(-2)).toEqual([{ kind: "separator" }, { kind: "option", label: "Default", value: "natural:retired", checked: true }]);
    expect(pickerItems("voice", state({ voices: null }))).toEqual([{ kind: "option", label: "Default", value: "natural:af_heart", checked: true }]);
    expect(pickerValueLabel("voice", state({ voice: "natural:retired" }))).toBe("Default");
  });

  it("an empty section gets no header", () => {
    const items = pickerItems("voice", state({ voices: { natural: [], system: [{ value: "com.apple.x", label: "X" }] }, voice: "com.apple.x" }));
    expect(items).toEqual([
      { kind: "header", label: "Apple voices" },
      { kind: "option", label: "X", value: "com.apple.x", checked: true },
    ]);
  });

  it("choosing an item sends the setting's action", () => {
    expect(pickerAction("model", "claude-opus-5-5")).toEqual({ type: "setModel", model: "claude-opus-5-5" });
    expect(pickerAction("voice", "natural:af_heart")).toEqual({ type: "setVoice", voice: "natural:af_heart" });
    expect(pickerAction("ocr", "off")).toEqual({ type: "setOcrMode", mode: "off" });
  });

  it("Electron menu items: checkboxes with a check on the current one, macOS section headers, separators", () => {
    const choose = vi.fn();
    const template = menuTemplate(pickerItems("voice", state()), choose);
    expect(template.map((item) => [item.type, item.label, item.checked])).toEqual([
      ["header", VOICE_SECTIONS.natural, undefined],
      ["checkbox", "Heart (US English)", true],
      ["checkbox", "George (British English)", false],
      ["separator", undefined, undefined],
      ["header", VOICE_SECTIONS.system, undefined],
      ["checkbox", "Daniel (British English)", false],
    ]);
    (template[2]?.click as () => void)();
    expect(choose).toHaveBeenCalledWith("natural:bm_george");
  });

  it("opens with the checked item's title over the control's text, centred on the control", () => {
    expect(pickerMenuPosition({ x: 500, y: 120, height: 22 })).toEqual({ x: 500 - MENU_TITLE_INSET, y: 120 + (22 - MENU_ITEM_HEIGHT) / 2 });
  });

  it("disabled as on the page: voices while Read steps aloud is off or not listed yet, the model when fixed", () => {
    expect(pickerEnabled("voice", state())).toBe(true);
    expect(pickerEnabled("voice", state({ speakSteps: false }))).toBe(false);
    expect(pickerEnabled("voice", state({ voices: null }))).toBe(false);
    expect(pickerEnabled("model", state({ modelLockedNote: "Set by OVERLAY_MODEL for this run." }))).toBe(false);
    expect(pickerEnabled("ocr", state())).toBe(true);
  });

  it("opens from the keyboard with Space, Return and the arrows, as a pop-up button does", () => {
    for (const key of [" ", "Enter", "ArrowDown", "ArrowUp"]) expect(keyOpensPicker(key)).toBe(true);
    for (const key of ["Tab", "Escape", "a", "ArrowLeft"]) expect(keyOpensPicker(key)).toBe(false);
  });
});
