// The Settings window: a normal window with a sidebar, like the Swift app's (NavigationSplitView,
// 640×420 at least). The logic is in SettingsController; this is the window and its messages.
//
// Opening it makes Overlay the active app, as in Swift (`NSApp.activate`). That's fine: while
// Overlay is in front, the helper reads the app that was in front before it.

import { app, BrowserWindow, ipcMain, Menu, nativeTheme, type IpcMainEvent } from "electron";
import { CHANNELS } from "../../shared/channels";
import type { SettingsViewState, SymbolIcon } from "../../shared/ipc";
import { checkedIndex, isPickerId, pickerAction, pickerItems } from "../../shared/pickers";
import { symbolIcon } from "../appearance";
import { PATHS } from "../paths";
import { menuTemplate, pickerEnabled, pickerMenuPosition } from "../pickerMenu";
import type { SettingsController } from "../settingsController";
import { SECTION_SYMBOLS, SETTINGS_SECTIONS, type SettingsSection } from "../settingsSection";
import type { Logger } from "../timingLog";

export class SettingsWindow {
  private window: BrowserWindow | null = null;
  private loaded = false;
  private pending: SettingsViewState | null = null;

  constructor(
    private readonly controller: () => SettingsController,
    private readonly log: Logger,
  ) {
    ipcMain.on(CHANNELS.settingsAction, (event: IpcMainEvent, action: unknown) => {
      if (!this.isOwn(event)) return;
      if (typeof action === "object" && action !== null && (action as { type?: unknown }).type === "openPicker") {
        this.openPicker(action as Record<string, unknown>);
      } else {
        this.controller().act(action);
      }
    });
  }

  /**
   * A picker's menu: a real macOS menu over the control, the current item checked and placed
   * over the control's text (as NSPopUpButton does), the voices under section headers.
   */
  private openPicker(action: Record<string, unknown>): void {
    const window = this.window;
    const { picker, x, y, height } = action;
    if (!window || window.isDestroyed() || !isPickerId(picker)) return;
    if (![x, y, height].every((value) => typeof value === "number" && Number.isFinite(value))) return;
    const state = this.controller().view();
    if (!pickerEnabled(picker, state)) return;
    const items = pickerItems(picker, state);
    const menu = Menu.buildFromTemplate(menuTemplate(items, (value) => this.controller().act(pickerAction(picker, value))));
    const position = pickerMenuPosition({ x: x as number, y: y as number, height: height as number });
    menu.popup({ window, ...position, positioningItem: checkedIndex(items) });
  }

  /** Settings…, ⌘, or the menu: shows the window (made again if it was closed) and brings it forward. */
  show(): void {
    const existing = this.window && !this.window.isDestroyed() ? this.window : null;
    const window = existing ?? this.create();
    if (!existing) this.controller().opened();
    if (process.platform === "darwin") app.focus({ steal: true });
    if (window.isMinimized()) window.restore();
    if (this.loaded) {
      window.show();
      window.focus();
    }
  }

  /** The state, when the window is open. */
  push(state: SettingsViewState): void {
    if (!this.window || this.window.isDestroyed()) return;
    if (!this.loaded) {
      this.pending = state;
      return;
    }
    this.window.webContents.send(CHANNELS.settingsState, state);
  }

  private isOwn(event: IpcMainEvent): boolean {
    return this.window !== null && !this.window.isDestroyed() && event.sender === this.window.webContents;
  }

  private create(): BrowserWindow {
    const mac = process.platform === "darwin";
    const window = new BrowserWindow({
      width: 760,
      height: 540,
      minWidth: 640,
      minHeight: 420,
      show: false,
      title: "Overlay Settings",
      fullscreenable: false,
      maximizable: false,
      ...(mac
        ? {
            titleBarStyle: "hiddenInset" as const,
            // Where macOS 26 puts them in a window with a toolbar: centred in the 52 pt title row,
            // on the sidebar's floating panel.
            trafficLightPosition: { x: 19, y: 19 },
          }
        : {}),
      // Opaque, like the Swift app's window. The see-through "sidebar" material put the sidebar's
      // text on whatever was behind the window, mid-grey, and it read as dim (0.21.1).
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1e1e" : "#ffffff",
      webPreferences: {
        preload: PATHS.settingsPreload,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
      },
    });
    this.loaded = false;
    window.webContents.on("did-finish-load", () => {
      this.loaded = true;
      if (window.isDestroyed()) return;
      // The first state shows before the window, so it never flashes empty.
      const state = this.pending ?? this.controller().view();
      this.pending = null;
      window.webContents.send(CHANNELS.settingsState, state);
      window.show();
      window.focus();
    });
    window.webContents.on("render-process-gone", (_event, details) => {
      this.log.write("settings renderer_gone", { reason: details.reason, code: details.exitCode });
      if (!window.isDestroyed()) window.destroy();
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    // Closed means gone: a renderer costs memory, and Settings is opened rarely.
    window.on("closed", () => {
      if (this.window === window) {
        this.window = null;
        this.loaded = false;
        this.pending = null;
      }
      this.controller().closed();
    });
    void window.loadFile(PATHS.settingsPage);
    this.window = window;
    return window;
  }
}

/**
 * The sidebar's SF Symbols (as in Swift), at the size of its 13 pt text as SwiftUI draws a
 * sidebar Label's icon; empty off macOS or without the symbol.
 */
export function sectionIcons(): Partial<Record<SettingsSection, SymbolIcon>> {
  const icons: Partial<Record<SettingsSection, SymbolIcon>> = {};
  for (const section of SETTINGS_SECTIONS) {
    const icon = symbolIcon(SECTION_SYMBOLS[section], 13);
    if (icon) icons[section] = icon;
  }
  return icons;
}
