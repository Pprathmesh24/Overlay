// Where the compiled files are: this file is dist/main/paths.js.
import { join } from "node:path";

const DIST = join(__dirname, "..");

export const PATHS = {
  panelPage: join(DIST, "web", "renderer", "panel.html"),
  overlayPage: join(DIST, "web", "renderer", "overlay.html"),
  drawPage: join(DIST, "web", "renderer", "draw.html"),
  settingsPage: join(DIST, "web", "renderer", "settings.html"),
  panelPreload: join(DIST, "preload", "panelPreload.js"),
  overlayPreload: join(DIST, "preload", "overlayPreload.js"),
  drawPreload: join(DIST, "preload", "drawPreload.js"),
  settingsPreload: join(DIST, "preload", "settingsPreload.js"),
  buildInfo: join(DIST, "build-info.json"),
};
