// What the preloads expose to the pages.
interface Window {
  overlayPanel: import("../shared/ipc").PanelBridge;
  overlayBox: import("../shared/ipc").OverlayBridge;
  overlayDraw: import("../shared/ipc").DrawBridge;
  overlaySettings: import("../shared/ipc").SettingsBridge;
}
