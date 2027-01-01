// The overlay page only receives where to draw the box.
import { contextBridge, ipcRenderer } from "electron";
import type { BoxUpdate, OverlayBridge } from "../shared/ipc";

// Inlined: a sandboxed preload can only require "electron", not other files of the app.
const BOX_CHANNEL = "overlay:box";

const bridge: OverlayBridge = {
  onBox: (listener: (update: BoxUpdate) => void) => {
    ipcRenderer.on(BOX_CHANNEL, (_event, update: BoxUpdate) => listener(update));
  },
};

contextBridge.exposeInMainWorld("overlayBox", bridge);
