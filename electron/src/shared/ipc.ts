// Types shared by the main process, the preloads and the pages. Types only: the renderer and
// the main process are compiled separately, so nothing here may be a runtime value.

import type { Frame } from "./protocol";

/**
 * The panel is a bar (the capsule) and a card that grows above it. The bar takes a request
 * ("input"), shows sound bars and the words heard ("listening"), or the request and what
 * Overlay is doing ("working"). The card holds a step, Overlay's question, the answer, or what
 * went wrong; it stays while the person talks, and goes when Overlay looks at the screen again.
 * During a step the bar takes a message for Overlay; during a question, the answer.
 */
export type PanelBar = "input" | "listening" | "working";
export type PanelCard = "none" | "step" | "question" | "answer" | "error";

/** The step on the card (its text is `answer`). */
export interface PanelStep {
  /** "Step 2", or "3 of 7" in an explanation tour. */
  label: string;
  /** It makes a real change: the card says to check before going on. */
  consequential: boolean;
  /** "Next", or "Done, next" when the person acts and Overlay can't see it (typing). */
  nextLabel: string;
  /** A highlight is shown, so Wrong spot is offered. */
  wrongSpot: boolean;
}

/** How the person is talking: holding the keys, clicked the mic, or the wake word. */
export type ListenMode = "hold" | "click" | "auto";

export interface PanelState {
  appearance?: Appearance;
  bar: PanelBar;
  card: PanelCard;
  /** The request being answered (typed or heard). On screen only, never logged. */
  request: string | null;
  /** Words heard so far while listening (in memory only). */
  heard: string | null;
  listening: ListenMode | null;
  /** While working: reading the screen, then asking Claude. */
  work: "looking" | "thinking" | null;
  /** The app being read, once known ("Finding the next step in Pages…"). */
  appName: string | null;
  /** The step's instruction, Overlay's question, or the answer: on screen only, never logged. */
  answer: string | null;
  step: PanelStep | null;
  /**
   * A line under a step about its box: it scrolled out of view, or it was clicked and nothing
   * has changed yet (with Show again).
   */
  stepNote: "scrolledAway" | "showAgain" | null;
  /** Where the highlight is, for the chip under the answer; null without a highlight. */
  boxWhere: { text: string; angle: number | null } | null;
  /** Overlay is reading the answer aloud. */
  speaking: boolean;
  error: string | null;
  /** A button the error offers. */
  errorAction: "settings" | null;
  /** Liquid Glass is behind the page: it draws no background of its own. */
  glass: boolean;
  /**
   * Whether the panel is light or dark right now. Liquid Glass follows what's behind it (light
   * over a white document even in dark mode, as Spotlight does); the text follows the glass.
   * Without the glass, the system's light or dark.
   */
  tone: "light" | "dark";
  /** The bar's width in points. */
  width: number;
  /** How tall the card may grow, in points. */
  cardLimit: number;
  /** Changes when the text field should take focus (a quick press opened the panel). */
  focusToken: number;
  /** Changes each time the panel appears, to play its entrance. */
  shownToken: number;
  /** The person is drawing around what they mean (the Draw button or holding ⌃⌥D). */
  drawing: boolean;
  /** A loop is drawn: the next question is about what's inside it. */
  focus: boolean;
  /**
   * Dictation (the mic button): the words heard go into the text field, where they can be edited;
   * the mic stops it and Return or the arrow sends. `heard` has the words so far.
   */
  dictating: boolean;
  /** Changes when the text field should take focus with the caret at the end, keeping its text. */
  caretToken: number;
}

export interface BoxUpdate {
  /** Window-local points, or null to hide the box. */
  rect: Frame | null;
}

export type PanelAction =
  | { type: "submit"; text: string }
  /** Esc or the close button. */
  | { type: "close" }
  /** The mic button: starts dictation into the text field, or stops it (nothing is sent). */
  | { type: "mic" }
  /** A click in the text field while the panel doesn't have the keyboard: give it the keyboard. */
  | { type: "focus" }
  | { type: "stopSpeaking" }
  /** Next on a step (the button, or Return with nothing typed). */
  | { type: "next" }
  | { type: "wrongSpot" }
  /** The box was clicked and nothing changed: put it back. */
  | { type: "showAgain" }
  | { type: "openSettings" }
  /** The height the page needs (capsule and card), in points: the glass follows it. */
  | { type: "height"; height: number }
  /** The person drags a side; `done` when they let go (then it's remembered). */
  | { type: "width"; width: number; done: boolean }
  /** The floating Draw button: draw around what you mean. */
  | { type: "draw" }
  /** Take the drawn loop away. */
  | { type: "clearFocus" }
  /** The floating buttons' widths in points, null when one isn't shown: their glass follows. */
  | { type: "floats"; draw: number | null; next: number | null };

export interface PanelBridge {
  act(action: PanelAction): void;
  onState(listener: (state: PanelState) => void): void;
}

export interface OverlayBridge {
  onBox(listener: (update: BoxUpdate) => void): void;
}

// MARK: Drawing around what the person means

/** Window-local points. */
export interface DrawPoint {
  x: number;
  y: number;
}

/** From the main process to a drawing window. */
export type DrawCommand =
  /** Take the mouse and draw; anything drawn before is cleared. */
  | { type: "draw" }
  /** The key was let go: send what's drawn so far. */
  | { type: "finish" }
  /** Show the finished loop (the window no longer takes the mouse). */
  | { type: "show"; points: DrawPoint[]; closed: boolean };

/** From a drawing window: a finished stroke, or Esc (`cancel`). */
export type DrawStroke = { type: "stroke"; points: DrawPoint[] } | { type: "cancel" };

export interface DrawBridge {
  onCommand(listener: (command: DrawCommand) => void): void;
  send(stroke: DrawStroke): void;
}

// MARK: Settings window

export interface SettingsOption {
  value: string;
  label: string;
}

/** An SF Symbol drawn by the system: a PNG data URL, and its size in CSS pixels at the size shown. */
export interface SymbolIcon {
  url: string;
  width: number;
  height: number;
}

export interface SettingsSidebarItem {
  id: string;
  title: string;
  /** The SF Symbol (macOS), or null. */
  icon: SymbolIcon | null;
  attention: boolean;
}

/** How macOS looks right now, so the pages can match it. */
export interface Appearance {
  /** The system accent colour, "#rrggbb". */
  accent: string;
  /** A selected sidebar row's colour (AppKit's selectedContentBackgroundColor), "#rrggbb". */
  selection: string;
  /** Increase Contrast. */
  highContrast: boolean;
  /** Reduce Transparency. */
  reduceTransparency: boolean;
  /** SF Symbols as PNG data URLs (macOS), by name. */
  symbols: Record<string, string>;
}

/** Everything the Settings page shows. Sent whole on every change; never holds the API key. */
export interface SettingsViewState {
  appearance: Appearance;
  section: string;
  sidebar: SettingsSidebarItem[];
  version: string;
  /** False until the helper answers: permission rows then say so instead of offering Grant. */
  helperReady: boolean;
  accessibility: boolean;
  screenRecording: boolean;
  /** Microphone and speech recognition both granted. */
  canHear: boolean;
  hasKey: boolean;
  keySaveFailed: boolean;
  /** Shown under the key field. */
  keyNote: string;
  model: string;
  models: SettingsOption[];
  /** Set when the model can't be changed here (e.g. OVERLAY_MODEL for this run). */
  modelLockedNote: string | null;
  wakeWord: boolean;
  wakeWordLabel: string;
  lowerSound: boolean;
  speakSteps: boolean;
  voice: string;
  /** Null while loading or when the helper can't list them. */
  voices: { natural: SettingsOption[]; system: SettingsOption[] } | null;
  previewing: boolean;
  ocrMode: string;
  ocrModes: SettingsOption[];
  /** Settings → Privacy: error reports are on. Null when this build can't send any. */
  errorReports: boolean | null;
}

export type SettingsAction =
  | { type: "select"; section: string }
  | { type: "grant"; what: "accessibility" | "screenRecording" | "hearing" }
  | { type: "saveKey"; key: string }
  | { type: "setModel"; model: string }
  | { type: "setWakeWord"; on: boolean }
  | { type: "setLowerSound"; on: boolean }
  | { type: "setSpeakSteps"; on: boolean }
  | { type: "setVoice"; voice: string }
  | { type: "preview" }
  | { type: "stopPreview" }
  | { type: "setOcrMode"; mode: string }
  | { type: "setErrorReports"; on: boolean }
  /** Opens a picker's menu over its control (page coordinates of the control). */
  | { type: "openPicker"; picker: string; x: number; y: number; width: number; height: number };

export interface SettingsBridge {
  act(action: SettingsAction): void;
  onState(listener: (state: SettingsViewState) => void): void;
}
