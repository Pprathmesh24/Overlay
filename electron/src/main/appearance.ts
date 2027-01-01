// How macOS looks right now, for the Settings window and the panel: the accent colour, Increase
// Contrast, Reduce Transparency, and the SF Symbols the Swift app uses (rendered once, by the
// system, as images the pages tint).

import { nativeImage, nativeTheme, systemPreferences } from "electron";
import type { Appearance, SymbolIcon } from "../shared/ipc";
import { systemColorHex } from "./systemColor";

/**
 * Symbols the pages use besides the sidebar's (settingsSection.ts). The pickers' up-down chevron
 * is drawn by tokens.css instead: the system image comes out smaller and lighter than the one
 * macOS 26 draws in a Form picker's badge.
 */
export const PAGE_SYMBOLS = [
  "chevron.right",
  "checkmark.circle.fill",
  "exclamationmark.circle.fill",
  "mic.fill",
  "xmark.circle",
  // The panel.
  "scope",
  "arrow.up",
  "xmark",
  "stop.fill",
  "exclamationmark.triangle.fill",
] as const;

let symbols: Record<string, string> | undefined;

/** Symbols are drawn at this size and scaled down, so they stay sharp on Retina screens. */
const DRAWN_POINT_SIZE = 32;

/** A symbol as a PNG data URL, drawn large so it stays sharp when scaled down; null without it. */
export function symbolImage(name: string): string | null {
  return symbolIcon(name, DRAWN_POINT_SIZE)?.url ?? null;
}

/**
 * A symbol with the size it has at `pointSize`, as SwiftUI sizes it next to text of that size.
 * Each symbol keeps its own shape: a key is tall, a speaker wide. Null without it.
 */
export function symbolIcon(name: string, pointSize: number): SymbolIcon | null {
  if (process.platform !== "darwin") return null;
  const image = nativeImage.createFromNamedImage(name, { pointSize: DRAWN_POINT_SIZE });
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const scale = pointSize / DRAWN_POINT_SIZE;
  return { url: image.toDataURL(), width: round(width * scale), height: round(height * scale) };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export function currentAppearance(): Appearance {
  if (!symbols) {
    symbols = {};
    for (const name of PAGE_SYMBOLS) {
      const image = symbolImage(name);
      if (image) symbols[name] = image;
    }
  }
  const dark = nativeTheme.shouldUseDarkColors;
  // macOS's defaults for the blue accent, used when the system's can't be read.
  let accent = "#007aff";
  let selection = dark ? "#0059d1" : "#0064e1";
  try {
    accent = systemColorHex(systemPreferences.getAccentColor(), accent);
    // A selected sidebar row: the accent a shade darker, as AppKit draws it, so its white text
    // stands out more than on the plain accent.
    selection = systemColorHex(systemPreferences.getColor("selected-content-background"), selection);
  } catch {
    // Not available on this system (not a Mac): the defaults.
  }
  return {
    accent,
    selection,
    highContrast: nativeTheme.shouldUseHighContrastColors,
    reduceTransparency: nativeTheme.prefersReducedTransparency,
    symbols,
  };
}

/** Calls back when light/dark, contrast, transparency or the accent colour change. */
export function onAppearanceChange(callback: () => void): void {
  nativeTheme.on("updated", callback);
  if (process.platform === "darwin") {
    systemPreferences.subscribeNotification("AppleColorPreferencesChangedNotification", callback);
    systemPreferences.subscribeNotification("AppleAquaColorVariantChanged", callback);
  }
}
