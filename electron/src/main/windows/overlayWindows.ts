// The box: one transparent, click-through window per display, above everything including
// full-screen apps (the Swift OverlayController: ignoresMouseEvents, level .screenSaver,
// canJoinAllSpaces, fullScreenAuxiliary).
//
// Windows exist only during a round, as in the Swift app: made (hidden) while Claude thinks, so
// the box shows the moment the answer comes, and destroyed when the box is cleared. That keeps
// idle memory down (each window is a renderer process) and puts no work on the GPU while
// Overlay idles. They're rebuilt when displays are added, removed or changed meanwhile.

import { BrowserWindow, screen, type Display } from "electron";
import { CHANNELS } from "../../shared/channels";
import type { BoxUpdate } from "../../shared/ipc";
import { boxInWindow, type DisplayInfo, type Rect } from "../geometry";
import { PATHS } from "../paths";
import type { Logger } from "../timingLog";

interface OverlayWindow {
  display: DisplayInfo;
  window: BrowserWindow;
  loaded: boolean;
}

const toInfo = (display: Display): DisplayInfo => ({
  id: display.id,
  bounds: { ...display.bounds },
  scaleFactor: display.scaleFactor,
});

export class OverlayWindows {
  private windows: OverlayWindow[] = [];
  private target: Rect | null = null;
  private active = false;

  constructor(private readonly log: Logger) {
    const changed = (reason: string) => () => this.displaysChanged(reason);
    screen.on("display-added", changed("added"));
    screen.on("display-removed", changed("removed"));
    screen.on("display-metrics-changed", changed("metrics"));
  }

  /** Makes the windows (hidden) if there are none: a box is likely to follow. */
  prepare(): void {
    if (this.active) return;
    this.active = true;
    this.target = null;
    this.build();
  }

  /** Puts the box on a global frame. Null hides it and keeps the windows (makes none). */
  show(frame: Rect | null): void {
    this.target = frame;
    if (!this.active) {
      if (frame === null) return;
      this.active = true;
      this.build();
      return;
    }
    for (const entry of this.windows) this.send(entry);
  }

  /** Takes the box and its windows away. */
  clear(): void {
    this.target = null;
    this.active = false;
    this.destroyAll();
  }

  private displaysChanged(reason: string): void {
    if (!this.active) return;
    this.log.write("overlay displays_changed", { reason, displays: screen.getAllDisplays().length });
    this.destroyAll();
    this.build();
  }

  private build(): void {
    const displays = screen.getAllDisplays();
    this.windows = displays.map((display) => this.create(toInfo(display)));
    this.log.write("overlay windows", {
      count: displays.length,
      scales: displays.map((display) => display.scaleFactor).join("+"),
    });
  }

  private create(display: DisplayInfo): OverlayWindow {
    const created = performance.now();
    const { x, y, width, height } = display.bounds;
    const window = new BrowserWindow({
      x,
      y,
      width,
      height,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
      hiddenInMissionControl: true,
      // An NSPanel on macOS: floats over other apps' full-screen spaces without activating Overlay.
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: PATHS.overlayPreload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    window.setIgnoreMouseEvents(true);
    window.setAlwaysOnTop(true, "screen-saver");
    // The app is already a UI element (LSUIElement, or the Dock icon hidden in development), so
    // the process-type switch Electron otherwise does here (which flashes windows) isn't needed.
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.setBounds(display.bounds);

    const entry: OverlayWindow = { display, window, loaded: false };
    window.webContents.on("render-process-gone", (_event, details) =>
      this.log.write("overlay renderer_gone", { reason: details.reason, code: details.exitCode }),
    );
    window.webContents.once("did-finish-load", () => {
      if (window.isDestroyed()) return;
      entry.loaded = true;
      const actual = window.getBounds();
      if (actual.x !== x || actual.y !== y || actual.width !== width || actual.height !== height) {
        // The box is placed using the window's real position, so it stays right; logged to learn.
        this.log.write("overlay bounds_mismatch", {
          dx: actual.x - x,
          dy: actual.y - y,
          dw: actual.width - width,
          dh: actual.height - height,
        });
      }
      // When a box was asked for before the window was ready, this wait delayed it.
      this.log.write("overlay window_ready", {
        ms: Math.round(performance.now() - created),
        scale: display.scaleFactor,
        box_waiting: this.target !== null,
      });
      this.send(entry);
    });
    void window.loadFile(PATHS.overlayPage);
    return entry;
  }

  private send(entry: OverlayWindow): void {
    if (!entry.loaded || entry.window.isDestroyed()) return;
    const update: BoxUpdate = { rect: boxInWindow(this.target, entry.display, entry.window.getBounds()) };
    entry.window.webContents.send(CHANNELS.overlayBox, update);
    // Shown with the first box (an empty window costs compositing), then kept up, so hiding
    // the box can fade.
    if (this.target !== null && !entry.window.isVisible()) entry.window.showInactive();
  }

  private destroyAll(): void {
    for (const entry of this.windows) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    this.windows = [];
  }
}
