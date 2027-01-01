// The Settings page's only way to reach the app: send an action, receive the state.
import { contextBridge, ipcRenderer } from "electron";
import type { SettingsAction, SettingsBridge, SettingsViewState } from "../shared/ipc";

// Inlined: a sandboxed preload can only require "electron", not other files of the app.
const CHANNELS = { settingsState: "settings:state", settingsAction: "settings:action" } as const;

const bridge: SettingsBridge = {
  act: (action: SettingsAction) => ipcRenderer.send(CHANNELS.settingsAction, action),
  onState: (listener: (state: SettingsViewState) => void) => {
    ipcRenderer.on(CHANNELS.settingsState, (_event, state: SettingsViewState) => listener(state));
  },
};

contextBridge.exposeInMainWorld("overlaySettings", bridge);
