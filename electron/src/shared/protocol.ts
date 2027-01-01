// Types for the helper protocol, version 1. The contract is native/PROTOCOL.md: this file
// mirrors it and must not drift from it. Frames are global points, origin at the top-left of
// the main display, y growing downward (the same space as Electron's `screen` API).

export const PROTOCOL_VERSION = 1;

export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Error codes the helper may answer with (PROTOCOL.md → Messages). For `app_blocked` the
 * message is the blocked app's bundle id.
 */
export type HelperErrorCode = "bad_request" | "unknown_method" | "no_permission" | "no_target" | "app_blocked" | "password_entry" | "busy" | "failed";

export interface HelloResult {
  protocol: number;
  platform: string;
  helperVersion: string;
}

export type PermissionState = "granted" | "denied" | "notDetermined";
export type PermissionKind = "accessibility" | "screenRecording" | "microphone" | "speechRecognition";

export interface PermissionsStatus {
  accessibility: boolean;
  screenRecording: boolean;
  microphone: PermissionState;
  speechRecognition: PermissionState;
}

export interface HelperDisplay {
  id: string;
  frame: Frame;
  scale: number;
  isMain: boolean;
}

export interface CaptureElement {
  id: string;
  role: string;
  label: string | null;
  frame: Frame;
  enabled: boolean;
  secure: boolean;
  /** A menu item's menus, such as ["File", "Export"]; null elsewhere. Checked before use (`appMemory`). */
  menuPath?: string[] | null;
  containerId?: string | null;
  /** Checkboxes, radio buttons and switches only: whether it's on. Absent for everything else. */
  on?: boolean;
}

export interface CaptureImage {
  jpegBase64: string;
  pixelWidth: number;
  pixelHeight: number;
  /** The screen area the image covers, in global points. */
  frame: Frame;
}

export interface CaptureResult {
  app: { name: string; bundleId: string | null; version?: string | null };
  windowTitle?: string | null;
  windowFrame?: Frame | null;
  elements: CaptureElement[];
  image: CaptureImage;
  /** A hash cut to 53 bits, so a JavaScript number holds it exactly. */
  fingerprint?: number;
  timing: { treeMs: number; captureMs: number; ocrMs?: number | null };
}

type Empty = Record<string, never>;

export type OcrMode = "off" | "auto" | "always";

/** The settings the helper applies (PROTOCOL.md → Settings). `voice` is a `speech.voices` id. */
export interface HelperSettings {
  voice: string;
  lowerSound: boolean;
  ocrMode: OcrMode;
}

export interface HelperVoice {
  id: string;
  name: string;
  detail: string;
  kind: "natural" | "system";
}

/** Every method: its params (undefined when it takes none) and its result. */
/** `input.state` → `scroll`: running totals of scrolling in the captured window (counts and distances only). */
export interface ScrollTotals {
  /** Wheel and trackpad events, momentum included, plus scrolling keys. */
  events: number;
  /** Page Up, Page Down, Home and End. */
  keyEvents: number;
  /** Events without a known distance: wheels that scroll by lines, and keys. */
  impreciseEvents: number;
  /** Summed distance of the precise events, in points: content moves by this much. */
  dx: number;
  dy: number;
  /** How long ago the latest scroll event was, null before the first. */
  msSinceLast: number | null;
}

/** `input.state`: counts only, and the latest mouse press in global points. */
export interface InputState {
  count: number;
  click: { x: number; y: number; number: number } | null;
  /** Null from a helper older than 2026-12-11's scroll totals. */
  scroll: ScrollTotals | null;
}

/** `text.read`: a word on screen now, in global points. In memory only, never logged. */
export interface ScreenWord {
  text: string;
  frame: Frame;
}

/** `screen.check`: `reason` is the rule that decided, "unreadable" when it couldn't look. */
export interface ScreenCheck {
  major: boolean;
  reason: string;
  shared: number;
  total: number;
  /** The screen's fingerprint now (as `capture`'s), null when unreadable: any change at all. */
  fingerprint: number | null;
}

export interface Methods {
  hello: { params: undefined; result: HelloResult };
  "permissions.status": { params: undefined; result: PermissionsStatus };
  "permissions.request": { params: { kind: PermissionKind }; result: Empty };
  "displays.list": { params: undefined; result: { displays: HelperDisplay[] } };
  capture: { params: undefined; result: CaptureResult };
  /** `visible`: where the element can be seen (its window cut to its scroll area); null when nothing clips it. */
  "element.frame": { params: { id: string }; result: { frame: Frame | null; visible?: Frame | null } };
  /** Where the latest capture's window is now (added 2026-12-11). */
  "window.frame": { params: undefined; result: { frame: Frame | null } };
  /** Clicks and key presses in other apps (counts), and where the latest press was. */
  "input.state": { params: undefined; result: InputState };
  /** Whether the app's screen really changed since the latest capture (`ScreenChange`). */
  "screen.check": { params: { use: "general" | "typing" }; result: ScreenCheck };
  /** Words on the captured window now, to place a box again after a resize or a scroll (added 2026-12-11). */
  "text.read": { params: undefined; result: { words: ScreenWord[] } };
  "voice.setWakeWord": { params: { enabled: boolean; word: string }; result: Empty };
  "voice.beginHold": { params: undefined; result: Empty };
  "voice.endHold": { params: undefined; result: Empty };
  /** Stop listening now and discard what was heard (the panel was closed). */
  "voice.drop": { params: undefined; result: Empty };
  "voice.setEchoCancelling": { params: { on: boolean }; result: Empty };
  /** Answered once the first audio is scheduled; `{}` too when stopped or replaced before it starts. */
  "speech.say": { params: { text: string }; result: Empty };
  /** Loads the voice ahead of time (the natural voice is slow the first time). */
  "speech.prepare": { params: undefined; result: Empty };
  "speech.stop": { params: undefined; result: Empty };
  "settings.read": { params: undefined; result: HelperSettings };
  "settings.apply": { params: Partial<HelperSettings>; result: Empty };
  "speech.voices": { params: undefined; result: { voices: HelperVoice[] } };
  "speech.preview": { params: { voice: string }; result: Empty };
  "speech.stopPreview": { params: undefined; result: Empty };
  shutdown: { params: undefined; result: Empty };
}

export type MethodName = keyof Methods;

export type VoiceEvent =
  | { type: "listening" }
  | { type: "partial"; text: string }
  | { type: "heard"; text: string }
  | { type: "nothing" };

export interface Events {
  hotkey: { key: string; state: "down" | "up" };
  voice: VoiceEvent;
  speech: { type: "started" | "finished" };
  permissions: PermissionsStatus;
}

export type EventName = keyof Events;

export const HOTKEY = "ctrl+alt+space";
/** Held, the person draws around what they mean (PROTOCOL.md → Events). */
export const DRAW_HOTKEY = "ctrl+alt+d";

/** The helper treats this pid as "Overlay itself" (never read, left out of screenshots). */
export const APP_PID_VARIABLE = "OVERLAY_APP_PID";
