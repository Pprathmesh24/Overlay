// The menu-bar icon: Ask, Settings…, the wake word, updates and Quit.

import { Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from "electron";
import { WAKE_WORD } from "./settings";
import { updateLabel, type UpdateState } from "./updates";

export interface TrayModel {
  version: string;
  development: boolean;
  helper: string;
  wakeWord: boolean;
  missingPermissions: string[];
  /** Null in builds that don't update themselves. */
  update: UpdateState | null;
}

export interface TrayActions {
  ask(): void;
  settings(): void;
  setWakeWord(on: boolean): void;
  requestPermissions(): void;
  checkForUpdates(): void;
  restartToUpdate(): void;
  quit(): void;
}

export class OverlayTray {
  private readonly tray: Tray;

  constructor(
    private model: TrayModel,
    private readonly actions: TrayActions,
  ) {
    this.tray = new Tray(trayIcon());
    this.tray.setToolTip("Overlay Electron");
    this.render();
  }

  update(partial: Partial<TrayModel>): void {
    this.model = { ...this.model, ...partial };
    this.render();
  }

  private render(): void {
    const { model, actions } = this;
    const items: MenuItemConstructorOptions[] = [
      { label: "Ask (⌃⌥Space)", click: () => actions.ask() },
      { label: "Settings…", accelerator: "Command+,", click: () => actions.settings() },
      { type: "separator" },
      {
        label: `Listen for “${WAKE_WORD}”`,
        type: "checkbox",
        checked: model.wakeWord,
        click: (item) => actions.setWakeWord(item.checked),
      },
    ];
    if (model.missingPermissions.length > 0) {
      items.push({ label: `Allow ${model.missingPermissions.join(", ")}…`, click: () => actions.requestPermissions() });
    }
    items.push(
      { type: "separator" },
      { label: `Helper: ${model.helper}`, enabled: false },
      { label: `Version ${model.version}${model.development ? " (development)" : ""}`, enabled: false },
      ...this.updateItem(),
      { type: "separator" },
      { label: "Quit Overlay Electron", accelerator: "Command+Q", click: () => actions.quit() },
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  private updateItem(): MenuItemConstructorOptions[] {
    if (!this.model.update) return [];
    const { label, action } = updateLabel(this.model.update);
    const click = () => (action === "restart" ? this.actions.restartToUpdate() : this.actions.checkForUpdates());
    return [{ label, enabled: action !== null, click }];
  }
}

/** The same SF Symbol as the Swift app ("scope"), or a drawn ring if the system has none. */
function trayIcon(): NativeImage {
  if (process.platform === "darwin") {
    const symbol = nativeImage.createFromNamedImage("scope", { pointSize: 15 });
    if (!symbol.isEmpty()) {
      symbol.setTemplateImage(true);
      return symbol;
    }
  }
  const image = drawnRing();
  image.setTemplateImage(true);
  return image;
}

function drawnRing(): NativeImage {
  const scale = 2;
  const size = 18 * scale;
  const buffer = Buffer.alloc(size * size * 4);
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const distance = Math.hypot(x - center, y - center);
      const ring = Math.max(0, 1 - Math.abs(distance - 6.5 * scale) / (1.1 * scale));
      const dot = Math.max(0, 1 - distance / (1.6 * scale));
      const alpha = Math.round(255 * Math.min(1, ring + dot));
      const offset = (y * size + x) * 4;
      buffer[offset + 3] = alpha; // BGRA: black, with the shape in the alpha channel.
    }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size, scaleFactor: scale });
}
