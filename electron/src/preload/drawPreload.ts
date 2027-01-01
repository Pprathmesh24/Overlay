// The drawing page receives what to do and sends back the stroke the person drew.
import { contextBridge, ipcRenderer } from "electron";
import type { DrawBridge, DrawCommand, DrawStroke } from "../shared/ipc";

// Inlined: a sandboxed preload can only require "electron", not other files of the app.
const COMMAND_CHANNEL = "draw:command";
const STROKE_CHANNEL = "draw:stroke";

const bridge: DrawBridge = {
  onCommand: (listener: (command: DrawCommand) => void) => {
    ipcRenderer.on(COMMAND_CHANNEL, (_event, command: DrawCommand) => listener(command));
  },
  send: (stroke: DrawStroke) => ipcRenderer.send(STROKE_CHANNEL, stroke),
};

contextBridge.exposeInMainWorld("overlayDraw", bridge);
