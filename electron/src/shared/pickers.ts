// The Settings pickers (AI Model, Voice, Text Recognition) open a real macOS menu, as a SwiftUI
// Picker in a grouped Form does: the current item checked and placed over the control, the
// voices under section headers. Used by the main process (building the menu) and by the
// Settings page (what the control says, which keys open it), so it has no Node or DOM code.

import type { SettingsAction, SettingsViewState } from "./ipc";

export type PickerId = "model" | "voice" | "ocr";

export const PICKER_IDS: readonly PickerId[] = ["model", "voice", "ocr"];

export type PickerItem =
  | { kind: "option"; label: string; value: string; checked: boolean }
  | { kind: "header"; label: string }
  | { kind: "separator" };

export const VOICE_SECTIONS = { natural: "Natural, made on this Mac", system: "Apple voices" } as const;

export function isPickerId(value: unknown): value is PickerId {
  return typeof value === "string" && (PICKER_IDS as readonly string[]).includes(value);
}

/** The menu for a picker, from the state the page shows. */
export function pickerItems(picker: PickerId, state: SettingsViewState): PickerItem[] {
  switch (picker) {
    case "model":
      return state.models.map((option) => ({ kind: "option", label: option.label, value: option.value, checked: option.value === state.model }));
    case "ocr":
      return state.ocrModes.map((option) => ({ kind: "option", label: option.label, value: option.value, checked: option.value === state.ocrMode }));
    case "voice": {
      const items: PickerItem[] = [];
      const option = (value: string, label: string): PickerItem => ({ kind: "option", label, value, checked: value === state.voice });
      const groups = state.voices ? ([["natural", state.voices.natural], ["system", state.voices.system]] as const) : [];
      for (const [kind, list] of groups) {
        if (list.length === 0) continue;
        if (items.length > 0) items.push({ kind: "separator" });
        items.push({ kind: "header", label: VOICE_SECTIONS[kind] });
        for (const entry of list) items.push(option(entry.value, entry.label));
      }
      // As in Swift: a voice that isn't listed shows as "Default".
      if (!items.some((item) => item.kind === "option" && item.checked)) {
        if (items.length > 0) items.push({ kind: "separator" });
        items.push(option(state.voice, "Default"));
      }
      return items;
    }
  }
}

/** Which item sits over the control when the menu opens: the checked one, as NSPopUpButton does. */
export function checkedIndex(items: readonly PickerItem[]): number {
  const index = items.findIndex((item) => item.kind === "option" && item.checked);
  return index === -1 ? items.findIndex((item) => item.kind === "option") : index;
}

/** What the control shows: the checked item's label. */
export function pickerValueLabel(picker: PickerId, state: SettingsViewState): string {
  const items = pickerItems(picker, state);
  const checked = items[checkedIndex(items)];
  return checked && checked.kind === "option" ? checked.label : "";
}

/** The action for choosing a value. */
export function pickerAction(picker: PickerId, value: string): SettingsAction {
  switch (picker) {
    case "model":
      return { type: "setModel", model: value };
    case "voice":
      return { type: "setVoice", voice: value };
    case "ocr":
      return { type: "setOcrMode", mode: value };
  }
}

/** Keys that open a focused pop-up button on macOS: Space, Return, and the up and down arrows. */
export function keyOpensPicker(key: string): boolean {
  return key === " " || key === "Enter" || key === "ArrowDown" || key === "ArrowUp";
}
