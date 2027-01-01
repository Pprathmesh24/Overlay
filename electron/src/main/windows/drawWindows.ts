// Drawing around what the person means: while they draw, one clear window per display takes
// the mouse (above everything, full-screen apps included, without making Overlay the active app,
// so the app being guided stays the one in front and the one read). Once a loop is drawn only
// its display's window stays, click-through, showing the loop until it's cleared.
//
// Started by holding ⌃⌥D (`hold`: letting go ends it) or by the panel's Draw button (`click`:
// the mouse being let go ends it; Esc cancels). Windows exist only while drawing or showing a
// loop: each is a renderer process.

import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";
import { CHANNELS } from "../../shared/channels";
import type { DrawCommand, DrawPoint, DrawStroke } from "../../shared/ipc";
import { areaFromStroke, type FocusArea } from "../guide/focusArea";
import { PATHS } from "../paths";
import type { Logger } from "../timingLog";

export type DrawMode = "hold" | "click";

export interface DrawHandlers {
  /** A loop was drawn: what the next question is about. */
  drawn(area: FocusArea): void;
  /** Drawing ended without a loop: let go without drawing, Esc, or a display change. */
  cancelled(reason: string): void;
}

interface DrawWindow {
  window: BrowserWindow;
  loaded: boolean;
  /** Its display's top left, global points: strokes come in this window's points. */
  origin: { x: number; y: number };
  pending: DrawCommand | null;
  /** Takes the keys once shown (for Esc). */
  focus: boolean;
}

/** After the key is let go, how long the windows get to send what they have. */
const FINISH_WAIT_MS = 250;

export class DrawWindows {
  private windows: DrawWindow[] = [];
  private mode: DrawMode | null = null;
  private started = 0;
  private finishing: NodeJS.Timeout | undefined;
  private keyHeld = false;

  constructor(
    private readonly handlers: DrawHandlers,
    private readonly log: Logger,
  ) {
    ipcMain.on(CHANNELS.drawStroke, (event: IpcMainEvent, value: unknown) => this.received(event, value));
    const changed = () => {
      if (this.windows.length === 0) return;
      // The loop's place would be wrong on a moved display: drop it.
      this.log.write("draw displays_changed");
      const wasDrawing = this.mode !== null;
      this.clear();
      if (wasDrawing) this.handlers.cancelled("displays");
    };
    screen.on("display-added", changed);
    screen.on("display-removed", changed);
    screen.on("display-metrics-changed", changed);
  }

  /** Drawing now (not showing a finished loop). */
  get isDrawing(): boolean {
    return this.mode !== null;
  }

  /** Starts drawing on every display; a loop shown before is cleared. */
  start(mode: DrawMode): void {
    if (this.mode !== null) {
      // The button while holding, or the reverse: carry on with the drawing already open.
      if (mode === "hold") this.keyHeld = true;
      return;
    }
    this.clear();
    this.mode = mode;
    this.keyHeld = mode === "hold";
    this.started = performance.now();
    const cursor = screen.getCursorScreenPoint();
    const under = screen.getDisplayNearestPoint(cursor);
    for (const display of screen.getAllDisplays()) {
      // The window under the pointer takes the keys too, for Esc. It's a non-activating panel,
      // so the app in front stays in front.
      const entry = this.create(display.bounds, mode === "click" && display.id === under.id);
      this.windows.push(entry);
      this.command(entry, { type: "draw" });
    }
    this.log.write("draw start", { mode, displays: this.windows.length });
  }

  /** ⌃⌥D let go: the stroke so far is the loop, or drawing is cancelled if there's none. */
  release(): void {
    this.keyHeld = false;
    if (this.mode !== "hold" || this.finishing) return;
    for (const entry of this.windows) this.command(entry, { type: "finish" });
    this.finishing = setTimeout(() => {
      this.finishing = undefined;
      if (this.mode !== null) this.cancel("released");
    }, FINISH_WAIT_MS);
  }

  /** Stops drawing and takes the windows away. */
  cancel(reason: string): void {
    if (this.mode === null) return;
    this.log.write("draw cancel", { reason, ms: Math.round(performance.now() - this.started) });
    this.clear();
    this.handlers.cancelled(reason);
  }

  /** Takes any drawing or loop away. */
  clear(): void {
    clearTimeout(this.finishing);
    this.finishing = undefined;
    this.mode = null;
    this.keyHeld = false;
    for (const entry of this.windows) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    this.windows = [];
  }

  private received(event: IpcMainEvent, value: unknown): void {
    const entry = this.windows.find((candidate) => !candidate.window.isDestroyed() && candidate.window.webContents === event.sender);
    if (!entry || this.mode === null) return;
    const stroke = parseStroke(value);
    if (!stroke) return;
    if (stroke.type === "cancel") return this.cancel("escape");
    const global = stroke.points.map((point) => ({ x: point.x + entry.origin.x, y: point.y + entry.origin.y }));
    const area = areaFromStroke(global);
    if (!area) {
      // A click or a slip: keep drawing, unless the key's already up (then the others answer).
      if (stroke.points.length > 0) this.log.write("draw too_small", { points: stroke.points.length });
      if (this.mode === "click" || this.keyHeld) this.command(entry, { type: "draw" });
      return;
    }
    clearTimeout(this.finishing);
    this.finishing = undefined;
    const mode = this.mode;
    this.mode = null;
    this.keyHeld = false;
    // Only this display keeps its window, showing the loop; clicks go through it from now on.
    for (const other of this.windows) {
      if (other !== entry && !other.window.isDestroyed()) other.window.destroy();
    }
    this.windows = [entry];
    entry.window.setIgnoreMouseEvents(true);
    entry.window.blur();
    const local = area.points.map((point) => ({ x: point.x - entry.origin.x, y: point.y - entry.origin.y }));
    this.command(entry, { type: "show", points: local, closed: area.closed });
    this.log.write("draw done", {
      mode,
      ms: Math.round(performance.now() - this.started),
      points: area.points.length,
      closed: area.closed,
      w: Math.round(area.bounds.width),
      h: Math.round(area.bounds.height),
    });
    this.handlers.drawn(area);
  }

  private command(entry: DrawWindow, command: DrawCommand): void {
    if (entry.window.isDestroyed()) return;
    if (!entry.loaded) {
      // Only the latest matters: "draw" then "finish" before loading still finishes.
      entry.pending = command;
      return;
    }
    entry.window.webContents.send(CHANNELS.drawCommand, command);
  }

  private create(bounds: { x: number; y: number; width: number; height: number }, focus: boolean): DrawWindow {
    const window = new BrowserWindow({
      ...bounds,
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
      skipTaskbar: true,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      roundedCorners: false,
      hiddenInMissionControl: true,
      // The first press draws, even though Overlay isn't the active app.
      acceptFirstMouse: true,
      // A non-activating NSPanel on macOS: takes the mouse without bringing Overlay to the front.
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: PATHS.drawPreload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    window.setAlwaysOnTop(true, "screen-saver");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    window.setBounds(bounds);
    const entry: DrawWindow = { window, loaded: false, origin: { x: bounds.x, y: bounds.y }, pending: null, focus };
    window.webContents.on("render-process-gone", (_event, details) => this.log.write("draw renderer_gone", { reason: details.reason }));
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.once("did-finish-load", () => {
      if (window.isDestroyed()) return;
      entry.loaded = true;
      const actual = window.getBounds();
      entry.origin = { x: actual.x, y: actual.y };
      if (entry.pending) {
        window.webContents.send(CHANNELS.drawCommand, entry.pending);
        entry.pending = null;
      }
      window.showInactive();
      if (entry.focus) window.focus();
    });
    void window.loadFile(PATHS.drawPage);
    return entry;
  }
}

/** A stroke from a page, checked: finite numbers only, at most a few thousand points. */
export function parseStroke(value: unknown): DrawStroke | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.type === "cancel") return { type: "cancel" };
  if (record.type !== "stroke" || !Array.isArray(record.points)) return null;
  const points: DrawPoint[] = [];
  for (const item of record.points.slice(0, 5_000)) {
    if (!item || typeof item !== "object") continue;
    const { x, y } = item as Record<string, unknown>;
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
  }
  return { type: "stroke", points };
}
