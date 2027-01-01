// IPC channel names (main process and preloads only; the pages use the preload bridges).
export const CHANNELS = {
  panelState: "panel:state",
  panelAction: "panel:action",
  overlayBox: "overlay:box",
  drawCommand: "draw:command",
  drawStroke: "draw:stroke",
  settingsState: "settings:state",
  settingsAction: "settings:action",
} as const;
