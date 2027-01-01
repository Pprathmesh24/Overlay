// Liquid Glass for the panel (macOS 26): the Node-API add-on built from native/macos/glass.mm
// by scripts/build-glass.sh. Optional: without it (another system, an older macOS, a build
// without it) the panel draws its own surface and works the same, without the blur.

import { join } from "node:path";

export interface GlassAddon {
  /** Puts the glass behind the page of the window whose `getNativeWindowHandle()` this is. */
  attach(handle: Buffer, cornerRadius: number, clear: boolean): boolean;
  /** The glass's rect in the window (points from its top left) and corner radius, animated over `seconds`. */
  setGlassFrame(handle: Buffer, x: number, y: number, width: number, height: number, radius: number, seconds: number): boolean;
  /** Clicks go through the window except over the glass (and `margin` around it). */
  setClickThrough(handle: Buffer, on: boolean, margin: number): boolean;
  /** Calls back with "light" or "dark" now and whenever the glass turns (it follows what's behind it). */
  onTone(handle: Buffer, callback: (tone: string) => void): boolean;
  /** The window closed: stops watching it. Safe after the window is gone. */
  forget(handle: Buffer): boolean;
  /** Moves the window (global points), animated over `seconds`. */
  setFrame(handle: Buffer, x: number, y: number, width: number, height: number, seconds: number): boolean;
  /** Fades the whole window, glass included. */
  setAlpha(handle: Buffer, alpha: number, seconds: number): boolean;
  /**
   * Small round glass pills for buttons floating near the panel: x, y, width, height for each
   * (window points from the top left), moved over `seconds`; ones left out fade away. Absent in
   * an add-on built before 0.26.0: the page then draws the pills itself.
   */
  setOrbs?(handle: Buffer, rects: number[], seconds: number): boolean;
}

const FUNCTIONS = ["attach", "setGlassFrame", "setClickThrough", "onTone", "forget", "setFrame", "setAlpha"] as const;

/** Where the add-on is: next to the helper in a packaged app, in build/ when run from the source. */
export function glassAddonPath(options: { isPackaged: boolean; resourcesPath: string; appPath: string }): string {
  return options.isPackaged ? join(options.resourcesPath, "glass.node") : join(options.appPath, "build", "glass.node");
}

export type GlassLoad = { addon: GlassAddon; problem: null } | { addon: null; problem: "platform" | "turned_off" | "missing" | "incomplete" };

/**
 * Loads the add-on, or says why not. `OVERLAY_NO_GLASS=1` turns it off (development: to try the
 * panel as other systems draw it).
 */
export function loadGlass(options: { platform: string; path: string; env: NodeJS.ProcessEnv; load: (path: string) => unknown }): GlassLoad {
  if (options.platform !== "darwin") return { addon: null, problem: "platform" };
  if (options.env.OVERLAY_NO_GLASS === "1") return { addon: null, problem: "turned_off" };
  let module: unknown;
  try {
    module = options.load(options.path);
  } catch {
    return { addon: null, problem: "missing" };
  }
  if (typeof module !== "object" || module === null) return { addon: null, problem: "incomplete" };
  const record = module as Record<string, unknown>;
  if (!FUNCTIONS.every((name) => typeof record[name] === "function")) return { addon: null, problem: "incomplete" };
  return { addon: module as GlassAddon, problem: null };
}
