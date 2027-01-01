// The panel page's only way to reach the app: its actions (ask, close, talk, resize…) and its state.
import { contextBridge, ipcRenderer } from "electron";
import type { PanelAction, PanelBridge, PanelState } from "../shared/ipc";

// Inlined: a sandboxed preload can only require "electron", not other files of the app.
const CHANNELS = { panelState: "panel:state", panelAction: "panel:action" } as const;

const bridge: PanelBridge = {
  // Checked again in the main process (panelWindow.ts → parseAction).
  act: (action: PanelAction) => ipcRenderer.send(CHANNELS.panelAction, action),
  onState: (listener: (state: PanelState) => void) => {
    ipcRenderer.on(CHANNELS.panelState, (_event, state: PanelState) => listener(state));
  },
};

contextBridge.exposeInMainWorld("overlayPanel", bridge);
