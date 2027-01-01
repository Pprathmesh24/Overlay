#!/usr/bin/env node
// A fake native helper: speaks native/PROTOCOL.md (version 1) with canned data, so the app
// and its tests run before the real helper exists. No screen is read, nothing is recorded.
//
//   OVERLAY_HELPER_PATH=fake-helper/fake-helper.mjs npx electron .
//
// Manual checks while the app runs (the fake can't see the keyboard):
//   kill -USR1 <pid>   a quick press of ⌃⌥Space (down, up after 100 ms)
//   kill -USR2 <pid>   a hold of ⌃⌥Space (down, up after 1.5 s): listening, then a canned request
//
// FAKE_HELPER_MODE, comma-separated, for tests:
//   protocol=<n>           hello answers this protocol version
//   slow=<method>:<ms>     delays answers to a method (a second capture meanwhile gets `busy`)
//   silent=<method>        never answers a method
//   fail=<method>:<code>   answers a method with an error (`app_blocked` carries a bundle id)
//   exit-after=<n>         exits with status 3 after n requests
//   garbage                writes a malformed line before every answer
//   split                  writes answers in small pieces
//   hotkey-demo            after hello: a hold (down, 600 ms, up)
//   pad=<bytes>            appends bytes after the JPEG's end (decoders ignore them): big captures
//   still                  e1 stays put (by default it drifts, so following can be seen)

import { StringDecoder } from "node:string_decoder";

const TINY_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAFAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAFAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMABAQEBAQEBgQEBgkGBgYJDAkJCQkMDwwMDAwMDxIPDw8PDw8SEhISEhISEhUVFRUVFRkZGRkZHBwcHBwcHBwcHP/bAEMBBAUFBwcHDAcHDB0UEBQdHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHR0dHf/dAAQAAv/aAAwDAQACEQMRAD8A+oPGvjX/AIQ/7H/of2v7X5n/AC08vb5e3/ZbOd3t0rB8NfE//hItbttH/sz7P9o3/vPO342Iz/d8tc524616xRXpU8RhVQ9nKhedn73M9+jttp+JxVMPinX9pGvaF17vKvmr76/gFFFFeWemf//Q+2qKKKk2CiiigD//2Q==";
const JPEG = Buffer.from(TINY_JPEG_BASE64, "base64");

const modes = parseModes(process.env.FAKE_HELPER_MODE ?? "");
const started = Date.now();
let requests = 0;
let capturing = false;
let settings = { voice: "natural:af_heart", lowerSound: true, ocrMode: "auto" };
let previewTimer;

const VOICES = [
  { id: "natural:af_heart", name: "Heart", detail: "US English, natural", kind: "natural" },
  { id: "natural:bm_george", name: "George", detail: "British English, natural", kind: "natural" },
  { id: "com.apple.voice.compact.en-GB.Daniel", name: "Daniel", detail: "British English", kind: "system" },
  { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", detail: "US English", kind: "system" },
];

const WINDOW_FRAME = { x: 100, y: 100, width: 600, height: 400 };
const elements = [
  { id: "e1", role: "AXButton", label: "Save", frame: { x: 120, y: 140, width: 80, height: 28 }, enabled: true, secure: false, menuPath: null, containerId: null },
  { id: "e2", role: "AXTextField", label: "Name", frame: { x: 120, y: 190, width: 260, height: 24 }, enabled: true, secure: false, menuPath: null, containerId: null },
  { id: "e3", role: "AXTextField", label: "Password", frame: { x: 120, y: 230, width: 260, height: 24 }, enabled: true, secure: true, menuPath: null, containerId: null },
  { id: "e4", role: "AXButton", label: "Cancel", frame: { x: 210, y: 140, width: 80, height: 28 }, enabled: false, secure: false, menuPath: null, containerId: null },
  { id: "e5", role: "AXButton", label: "Help", frame: { x: -900, y: 300, width: 60, height: 24 }, enabled: true, secure: false, menuPath: null, containerId: null },
];

const handlers = {
  hello: () => ({ protocol: Number(modes.protocol ?? 1), platform: "fake", helperVersion: "0.20.0-fake" }),
  "permissions.status": () => ({ accessibility: true, screenRecording: true, microphone: "granted", speechRecognition: "granted" }),
  "permissions.request": () => ({}),
  "displays.list": () => ({
    displays: [
      { id: "1", frame: { x: 0, y: 0, width: 1512, height: 982 }, scale: 2, isMain: true },
      { id: "2", frame: { x: -3440, y: -200, width: 3440, height: 1440 }, scale: 1, isMain: false },
    ],
  }),
  capture: () => {
    const pad = Number(modes.pad ?? 0);
    const image = pad > 0 ? Buffer.concat([JPEG, Buffer.alloc(pad)]) : JPEG;
    return {
      app: { name: "Fake App", bundleId: "com.overlay.fake", version: "1.0" },
      windowTitle: "Fake Window",
      windowFrame: WINDOW_FRAME,
      elements,
      image: { jpegBase64: image.toString("base64"), pixelWidth: 32, pixelHeight: 20, frame: { x: 0, y: 0, width: 1512, height: 982 } },
      fingerprint: 123456,
      timing: { treeMs: 12, captureMs: 30, ocrMs: 0 },
    };
  },
  "element.frame": (params) => {
    const element = elements.find((candidate) => candidate.id === params?.id);
    if (!element) return { frame: null };
    if (element.id !== "e1" || "still" in modes) return { frame: element.frame };
    // e1 drifts slowly, so following can be seen.
    const shift = Math.round(((Date.now() - started) / 100) % 40);
    return { frame: { ...element.frame, x: element.frame.x + shift } };
  },
  // The captured window doesn't move in the fake.
  "window.frame": () => ({ frame: WINDOW_FRAME }),
  "input.state": () => ({ count: 0, click: null }),
  "screen.check": () => ({ major: false, reason: "none", shared: 0, total: 0, fingerprint: null }),
  "voice.setWakeWord": () => ({}),
  "voice.beginHold": () => {
    later(30, () => event("voice", { type: "listening" }));
    later(200, () => event("voice", { type: "partial", text: "show me" }));
    return {};
  },
  "voice.endHold": () => {
    later(150, () => event("voice", { type: "heard", text: "show me the save button" }));
    return {};
  },
  "voice.drop": () => ({}),
  "voice.setEchoCancelling": () => ({}),
  "speech.prepare": () => ({}),
  "speech.say": () => {
    later(0, () => event("speech", { type: "started" }));
    later(1000, () => event("speech", { type: "finished" }));
    return {};
  },
  "speech.stop": () => ({}),
  // Settings (PROTOCOL.md → Settings). Kept in memory: the fake never writes defaults.
  "settings.read": () => ({ ...settings }),
  "settings.apply": (params) => {
    const next = { ...settings };
    if (params?.voice !== undefined) {
      if (!VOICES.some((voice) => voice.id === params.voice)) return { error: "bad_request" };
      next.voice = params.voice;
    }
    if (params?.ocrMode !== undefined) {
      if (!["off", "auto", "always"].includes(params.ocrMode)) return { error: "bad_request" };
      next.ocrMode = params.ocrMode;
    }
    if (typeof params?.lowerSound === "boolean") next.lowerSound = params.lowerSound;
    settings = next;
    return {};
  },
  "speech.voices": () => ({ voices: VOICES }),
  "speech.preview": () => {
    later(0, () => event("speech", { type: "started" }));
    previewTimer = setTimeout(() => event("speech", { type: "finished" }), 1200);
    previewTimer.unref?.();
    return {};
  },
  "speech.stopPreview": () => {
    if (previewTimer) {
      clearTimeout(previewTimer);
      previewTimer = undefined;
      event("speech", { type: "finished" });
    }
    return {};
  },
  shutdown: () => {
    later(20, () => process.exit(0));
    return {};
  },
};

// MARK: Protocol

const decoder = new StringDecoder("utf8");
let buffered = "";
process.stdin.on("data", (chunk) => {
  buffered += decoder.write(chunk);
  let newline;
  while ((newline = buffered.indexOf("\n")) !== -1) {
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (line) handle(line);
  }
});
// The protocol: the helper exits when stdin closes.
process.stdin.on("end", () => process.exit(0));

process.on("SIGUSR1", () => {
  event("hotkey", { key: "ctrl+alt+space", state: "down" });
  later(100, () => event("hotkey", { key: "ctrl+alt+space", state: "up" }));
});
process.on("SIGUSR2", () => {
  event("hotkey", { key: "ctrl+alt+space", state: "down" });
  later(1500, () => event("hotkey", { key: "ctrl+alt+space", state: "up" }));
});

function handle(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return; // No id to answer.
  }
  const { id, method, params } = request ?? {};
  if (!Number.isInteger(id) || id <= 0 || typeof method !== "string") {
    if (Number.isInteger(id)) write({ id, error: { code: "bad_request", message: "missing method" } });
    return;
  }
  requests += 1;
  if (modes["exit-after"] !== undefined && requests > Number(modes["exit-after"])) process.exit(3);
  if (modes.silent === method) return;
  if (method === "capture" && capturing) {
    write({ id, error: { code: "busy", message: "A capture is already running." } });
    return;
  }

  const respond = () => {
    const failure = modes.fail?.split(":");
    if (failure && failure[0] === method) {
      // As the real helper: an `app_blocked` message is the blocked app's bundle id.
      const message = failure[1] === "app_blocked" ? "com.overlay.blocked" : "fake failure";
      write({ id, error: { code: failure[1] ?? "failed", message } });
      return;
    }

    const handler = handlers[method];
    if (!handler) {
      write({ id, error: { code: "unknown_method", message: `no method ${method}` } });
      return;
    }
    const result = handler(params);
    if (result && typeof result.error === "string") {
      write({ id, error: { code: result.error, message: "fake: rejected params" } });
      return;
    }
    write({ id, result });
    if (method === "hello" && "hotkey-demo" in modes) {
      later(300, () => event("hotkey", { key: "ctrl+alt+space", state: "down" }));
      later(900, () => event("hotkey", { key: "ctrl+alt+space", state: "up" }));
    }
  };
  const slow = modes.slow?.split(":");
  if (slow && slow[0] === method) {
    // A slow capture is "running" until it's answered, so a second one gets `busy`.
    if (method === "capture" && !capturing) {
      capturing = true;
      later(Number(slow[1] ?? 0), () => {
        capturing = false;
        respond();
      });
      return;
    }
    later(Number(slow[1] ?? 0), respond);
  } else respond();
}

function event(name, data) {
  write({ event: name, data });
}

function write(message) {
  if ("garbage" in modes) process.stdout.write("this is not json\n");
  const line = JSON.stringify(message) + "\n";
  if (!("split" in modes)) {
    process.stdout.write(line);
    return;
  }
  for (let index = 0; index < line.length; index += 7) process.stdout.write(line.slice(index, index + 7));
}

function later(ms, callback) {
  setTimeout(callback, ms).unref?.();
}

function parseModes(text) {
  const result = {};
  for (const part of text.split(",").map((item) => item.trim()).filter(Boolean)) {
    const equals = part.indexOf("=");
    if (equals === -1) result[part] = true;
    else result[part.slice(0, equals)] = part.slice(equals + 1);
  }
  return result;
}
