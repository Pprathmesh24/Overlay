// The Settings pickers' menus as Electron menu items, and where they open. Apart from the
// window so they can be tested without Electron.

import type { MenuItemConstructorOptions } from "electron";
import type { SettingsViewState } from "../shared/ipc";
import type { PickerId, PickerItem } from "../shared/pickers";

/** As the page disables them: no voices while Read steps aloud is off, no model when it's fixed. */
export function pickerEnabled(picker: PickerId, state: SettingsViewState): boolean {
  if (picker === "voice") return state.speakSteps && state.voices !== null;
  if (picker === "model") return state.modelLockedNote === null;
  return true;
}

/** Electron menu items: options checked as in a pop-up button, headers as macOS section headers. */
export function menuTemplate(items: readonly PickerItem[], choose: (value: string) => void): MenuItemConstructorOptions[] {
  return items.map((item): MenuItemConstructorOptions => {
    switch (item.kind) {
      case "separator":
        return { type: "separator" };
      case "header":
        return { type: "header", label: item.label };
      case "option":
        // A checkbox, not a radio item: Electron manages radio groups itself, and the headers
        // and separators would split them.
        return { type: "checkbox", label: item.label, checked: item.checked, click: () => choose(item.value) };
    }
  });
}

/** How far an item's title sits from the menu's left edge (the checkmark column). */
export const MENU_TITLE_INSET = 22;
/** A menu item's height. */
export const MENU_ITEM_HEIGHT = 22;

/**
 * Where the checked item goes: its title over the control's value text, vertically centred on
 * the control. `x` is the value text's left edge, `y` and `height` the control's.
 */
export function pickerMenuPosition(control: { x: number; y: number; height: number }): { x: number; y: number } {
  return {
    x: Math.round(control.x - MENU_TITLE_INSET),
    y: Math.round(control.y + (control.height - MENU_ITEM_HEIGHT) / 2),
  };
}
