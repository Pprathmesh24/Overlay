// The panel: a glass capsule at the bottom centre of the screen in use, like Spotlight's bar. An
// answer grows it upward into a card. It can be dragged (remembered per display) and made wider
// or narrower by its sides. Esc or its close button hides it.
//
// With Liquid Glass (glass.ts) the window keeps one size while it shows and only the glass
// moves, animated by AppKit; clicks outside the glass go to the app below (panelLayout.ts says
// why). Without it the window is the panel and is resized instead.

import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";
import { CHANNELS } from "../../shared/channels";
import type { PanelAction, PanelState } from "../../shared/ipc";
import type { Rect } from "../geometry";
import type { GlassAddon } from "../glass";
import {
  anchorFor,
  anchorOfWindow,
  CAPSULE_HEIGHT,
  cardLimit,
  clampAnchor,
  clampWidth,
  cornerRadius,
  floatRects,
  newPlace,
  placeFor,
  surfaceInWindow,
  surfaceOnScreen,
  windowFrame,
  windowSize,
  type Anchor,
  type FloatWidths,
  type PanelPlace,
} from "../panelLayout";
import { INITIAL_PANEL, parseAction } from "../panelModel";
import { PATHS } from "../paths";
import type { Logger } from "../timingLog";

export interface PanelHandlers {
  /** What the person did in the panel (sizes are handled here). */
  act(action: Exclude<PanelAction, { type: "height" } | { type: "width" } | { type: "floats" }>): void;
  rendererGone?(reason: string, exitCode: number): void;
  /** Shown for typing: whether the panel became the key window (takes the keys). For the log. */
  shownForTyping?(key: boolean): void;
  /** The person moved the panel on a display: remember it there. */
  placed?(displayId: string, place: PanelPlace): void;
  /** The person changed the panel's width. */
  resized?(width: number): void;
}

export interface PanelOptions {
  glass: GlassAddon | null;
  width: number;
  places: () => Record<string, PanelPlace>;
  /** Reduce Motion: the glass jumps to its size instead of growing (the page's CSS stops too). */
  reducedMotion: () => boolean;
  /** The system's light or dark: the panel's tone without the glass. */
  systemTone: () => "light" | "dark";
  log: Logger;
}

/** The card growing and shrinking: AppKit animates the glass, the page the same curve (panel.css). */
const GROW_SECONDS = 0.36;
const FADE_IN_SECONDS = 0.18;
const FADE_OUT_SECONDS = 0.14;
/** Back inside the screen after a drag left part of it outside. */
const SETTLE_SECONDS = 0.24;
/** The mouse reaches the page this far outside the glass: the sides' resize handles. */
const HANDLE_MARGIN = 6;

export class PanelWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private state: PanelState;
  /** The glass is behind this window's page (else the page draws the panel). */
  private glassOn = false;
  private anchor: Anchor | null = null;
  /** The height of the glass (capsule and card), as the page asked. */
  private height = CAPSULE_HEIGHT;
  private hideTimer: NodeJS.Timeout | undefined;
  private settleTimer: NodeJS.Timeout | undefined;
  /** Where this code last put the window, to tell its own moves from the person's. */
  private placedBounds: Rect | null = null;
  /** The place last reported to `placed`, so a place is saved once, not again by its own settle. */
  private reportedPlace: string | null = null;
  /** The floating buttons the page shows, by width: their glass pills follow the panel's glass. */
  private floats: FloatWidths = { draw: null, next: null };

  constructor(
    private readonly handlers: PanelHandlers,
    private readonly options: PanelOptions,
  ) {
    this.state = { ...INITIAL_PANEL, width: clampWidth(options.width) };
    ipcMain.on(CHANNELS.panelAction, (event: IpcMainEvent, value: unknown) => {
      if (!this.isOwn(event)) return;
      const action = parseAction(value);
      if (!action) return;
      if (action.type === "height") return this.setHeight(action.height);
      if (action.type === "width") return this.setWidth(action.width, action.done);
      if (action.type === "floats") return this.setFloats({ draw: action.draw, next: action.next });
      handlers.act(action);
    });
    screen.on("display-removed", () => this.replaceIfShowing());
    screen.on("display-metrics-changed", () => this.replaceIfShowing());
  }

  get current(): PanelState {
    return this.state;
  }

  /** Shown, and not fading out. */
  get isVisible(): boolean {
    return (this.window?.isVisible() ?? false) && this.hideTimer === undefined;
  }

  /** The panel's rect on screen (global points), or null while it's hidden. */
  get surface(): Rect | null {
    if (!this.isVisible || !this.anchor) return null;
    return surfaceOnScreen(this.anchor, { width: this.state.width, height: this.height });
  }

  /** Makes the window and loads its page ahead, so the first show has nothing to wait for. */
  prepare(): void {
    this.ensure();
  }

  /**
   * A quick press or the menu: shows the panel with the text field focused. The panel is a
   * non-activating NSPanel, so it takes the keys while the app being guided stays the app in
   * front, which is the app `capture` reads (PROTOCOL.md → Overlay itself). Never activate the
   * app here (`app.focus()`, `app.show()`).
   */
  showForTyping(): void {
    const window = this.ensure();
    this.reveal(window, true);
    this.update({ focusToken: this.state.focusToken + 1 });
    setTimeout(() => {
      if (!window.isDestroyed()) this.handlers.shownForTyping?.(window.isFocused());
    }, 200);
  }

  /**
   * Gives the text field the keyboard and puts the caret at the end, keeping what's in it: a click
   * in the field while another app had the keys, or dictation starting. Logged as shown for typing.
   */
  focusForTyping(caretToEnd = true): void {
    const window = this.ensure();
    this.reveal(window, true);
    if (caretToEnd) this.update({ caretToken: this.state.caretToken + 1 });
    setTimeout(() => {
      if (!window.isDestroyed()) this.handlers.shownForTyping?.(window.isFocused());
    }, 200);
  }

  /** Talking: shows the panel without taking the keyboard from the app (a game keeps its keys). */
  showWithoutFocus(): void {
    if (this.isVisible) return;
    this.reveal(this.ensure(), false);
  }

  /** Fades out, then hides; the glass is back to a capsule for the next time. */
  hide(): void {
    const window = this.window;
    if (!window || window.isDestroyed() || !window.isVisible() || this.hideTimer) return;
    const done = () => {
      this.hideTimer = undefined;
      if (window.isDestroyed()) return;
      window.hide();
      this.height = CAPSULE_HEIGHT;
      this.applySurface(0);
    };
    if (this.glassOn && this.options.glass) {
      this.options.glass.setAlpha(window.getNativeWindowHandle(), 0, FADE_OUT_SECONDS);
      this.hideTimer = setTimeout(done, FADE_OUT_SECONDS * 1000 + 20);
    } else {
      done();
    }
  }

  /** Light or dark changed in the system: followed at once without the glass (the glass reports its own). */
  systemToneChanged(): void {
    if (!this.glassOn) this.update({ tone: this.options.systemTone() });
  }

  update(partial: Partial<PanelState>): void {
    this.state = { ...this.state, ...partial };
    if (this.loaded && this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(CHANNELS.panelState, this.state);
    }
  }

  private reveal(window: BrowserWindow, focus: boolean): void {
    const glass = this.glassOn ? this.options.glass : null;
    const handle = window.getNativeWindowHandle();
    if (this.hideTimer) {
      // Shown again while fading out: fade back in where it is.
      clearTimeout(this.hideTimer);
      this.hideTimer = undefined;
      glass?.setAlpha(handle, 1, FADE_IN_SECONDS);
      if (focus) window.focus();
      return;
    }
    if (window.isVisible()) {
      if (focus) window.focus();
      return;
    }
    this.place(window);
    const show = () => {
      if (window.isDestroyed()) return;
      glass?.setAlpha(handle, 0, 0);
      if (focus) {
        window.show();
        window.focus();
      } else {
        window.showInactive();
      }
      glass?.setAlpha(handle, 1, FADE_IN_SECONDS);
      this.update({ shownToken: this.state.shownToken + 1 });
    };
    if (this.loaded) show();
    else {
      // The page is still loading (the first show right after launch): wait for it, briefly.
      const timer = setTimeout(show, 1_000);
      window.webContents.once("did-finish-load", () => {
        clearTimeout(timer);
        show();
      });
    }
  }

  /** Puts the panel where the person had it on the display with the pointer (or bottom centre). */
  private place(window: BrowserWindow): void {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const place = this.options.places()[String(display.id)];
    this.anchor = anchorFor(display.workArea, place, this.state.width);
    this.reportedPlace = newPlace(null, String(display.id), placeFor(this.anchor, display.workArea));
    this.setBounds(window, windowFrame(this.glassOn, this.anchor, this.size()));
    this.applySurface(0);
    this.update({ cardLimit: cardLimit(this.anchor, display.workArea) });
  }

  private replaceIfShowing(): void {
    const window = this.window;
    if (window && !window.isDestroyed() && this.isVisible) this.place(window);
  }

  private size(): { width: number; height: number } {
    return { width: this.state.width, height: this.height };
  }

  /** The page's content changed height: the glass grows or shrinks to it, animated. */
  private setHeight(height: number): void {
    const limit = CAPSULE_HEIGHT + this.state.cardLimit;
    const next = Math.min(height, limit);
    if (next === this.height) return;
    this.height = next;
    this.applySurface(this.isVisible && !this.options.reducedMotion() ? GROW_SECONDS : 0);
  }

  /** The person drags a side: the bar follows at once; when they let go it's kept on screen and remembered. */
  private setWidth(width: number, done: boolean): void {
    this.state = { ...this.state, width };
    this.applySurface(0);
    if (!done) return;
    this.handlers.resized?.(width);
    this.settle();
    this.update({});
  }

  /** Puts the glass (or, without it, the window) at the panel's size. */
  private applySurface(seconds: number): void {
    const window = this.window;
    if (!window || window.isDestroyed() || !this.anchor) return;
    const size = this.size();
    if (this.glassOn && this.options.glass) {
      const rect = surfaceInWindow(true, size);
      this.options.glass.setGlassFrame(window.getNativeWindowHandle(), rect.x, rect.y, rect.width, rect.height, cornerRadius(rect.height), seconds);
      this.applyFloats(seconds);
    } else {
      this.setBounds(window, windowFrame(false, this.anchor, size));
    }
  }

  /** The page shows or hides a floating button, or its width changed. */
  private setFloats(floats: FloatWidths): void {
    if (floats.draw === this.floats.draw && floats.next === this.floats.next) return;
    this.floats = floats;
    this.applyFloats(0);
  }

  /**
   * The floating buttons' glass, just above the panel's: moved with it as the card grows. Slot 0
   * is Draw, slot 1 Next; an empty slot is sent as zeros, so neither pill takes the other's place.
   */
  private applyFloats(seconds: number): void {
    const window = this.window;
    const glass = this.options.glass;
    if (!window || window.isDestroyed() || !this.glassOn || !glass?.setOrbs) return;
    const rects = floatRects(surfaceInWindow(true, this.size()), this.floats);
    const flat = [rects.draw, rects.next].flatMap((rect) => (rect ? [rect.x, rect.y, rect.width, rect.height] : [0, 0, 0, 0]));
    glass.setOrbs(window.getNativeWindowHandle(), flat, seconds);
  }

  private setBounds(window: BrowserWindow, bounds: Rect): void {
    this.placedBounds = bounds;
    window.setBounds(bounds);
  }

  /** The person dragged the panel: once it stops, keep it on its display and remember where. */
  private moved(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    const bounds = window.getBounds();
    const own = this.placedBounds;
    if (own && own.x === bounds.x && own.y === bounds.y) return;
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settle(), 250);
  }

  private settle(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    const bounds = window.getBounds();
    const dragged = anchorOfWindow(this.glassOn, bounds);
    const display = screen.getDisplayNearestPoint({ x: dragged.x, y: dragged.bottom - CAPSULE_HEIGHT / 2 });
    const anchor = clampAnchor(dragged, display.workArea, this.state.width);
    this.anchor = anchor;
    if (anchor.x !== dragged.x || anchor.bottom !== dragged.bottom) {
      const frame = windowFrame(this.glassOn, anchor, this.size());
      this.placedBounds = frame;
      if (this.glassOn && this.options.glass) {
        this.options.glass.setFrame(window.getNativeWindowHandle(), frame.x, frame.y, frame.width, frame.height, SETTLE_SECONDS);
      } else {
        window.setBounds(frame);
      }
    }
    const place = placeFor(anchor, display.workArea);
    const changed = newPlace(this.reportedPlace, String(display.id), place);
    if (changed) {
      this.reportedPlace = changed;
      this.handlers.placed?.(String(display.id), place);
    }
    this.update({ cardLimit: cardLimit(anchor, display.workArea) });
  }

  private isOwn(event: IpcMainEvent): boolean {
    return this.window !== null && !this.window.isDestroyed() && event.sender === this.window.webContents;
  }

  private ensure(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const size = windowSize(this.options.glass !== null, this.size());
    const window = new BrowserWindow({
      ...size,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      // The page draws the shadow around the glass (a window's shadow wouldn't follow the
      // glass as it grows inside the window).
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hiddenInMissionControl: true,
      title: "Overlay",
      // A non-activating NSPanel on macOS, like Spotlight: it can be typed into while the app
      // being guided stays the frontmost app, and it floats over full-screen spaces.
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: PATHS.panelPreload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        // A hidden panel still takes its new state (cleared on close), so it shows right at once.
        backgroundThrottling: false,
      },
    });
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

    const glass = this.options.glass;
    const handle = window.getNativeWindowHandle();
    this.glassOn = glass !== null && glass.attach(handle, CAPSULE_HEIGHT / 2, false) && glass.setClickThrough(handle, true, HANDLE_MARGIN);
    this.options.log.write("panel window", { glass: this.glassOn });
    this.state = { ...this.state, glass: this.glassOn, tone: this.glassOn ? this.state.tone : this.options.systemTone() };
    if (this.glassOn && glass) {
      // The text turns with the glass (light over a white document, dark over a dark one).
      glass.onTone(handle, (tone) => {
        if ((tone === "light" || tone === "dark") && tone !== this.state.tone) this.update({ tone });
      });
    }

    window.webContents.on("did-finish-load", () => {
      this.loaded = true;
      this.update({});
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      this.handlers.rendererGone?.(details.reason, details.exitCode);
      // A new window (and renderer) is made the next time the panel shows.
      if (!window.isDestroyed()) window.destroy();
    });
    // Links never open inside the panel.
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.on("move", () => this.moved());
    window.on("closed", () => {
      glass?.forget(handle);
      if (this.window === window) {
        this.window = null;
        this.loaded = false;
        this.anchor = null;
        clearTimeout(this.hideTimer);
        this.hideTimer = undefined;
      }
    });
    void window.loadFile(PATHS.panelPage);
    this.window = window;
    return window;
  }
}
