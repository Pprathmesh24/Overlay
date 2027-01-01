// The Electron app's settings, in a JSON file in its data folder (mode 0600). Every value is
// checked when it's read, so a damaged or hand-edited file falls back to the defaults field by
// field instead of breaking the app. The same names and defaults as the Swift app's.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { HelperSettings, OcrMode } from "../shared/protocol";
import { clampWidth, DEFAULT_WIDTH, type PanelPlace } from "./panelLayout";

export const WAKE_WORD = "Jarvis";

/** The Claude models offered in Settings. */
export const MODELS = [
  { id: "claude-haiku-5-5", name: "Haiku 5.5", detail: "cheapest, less accurate, about 0.1¢ a step" },
  { id: "claude-sonnet-5-6", name: "Sonnet 5.6", detail: "recommended, about 2.5¢ a step" },
  { id: "claude-opus-5-5", name: "Opus 5.5", detail: "most capable, about 5¢ a step" },
] as const;

/** Sonnet 5.6 (chosen 2026-12-31): Haiku, the Swift app's default, too often pointed at the wrong thing. */
export const DEFAULT_MODEL_ID = "claude-sonnet-5-6";

/** Models Settings used to offer, and the one that took their place at the same price. */
const REPLACED_MODELS: Readonly<Record<string, string>> = { "claude-sonnet-5-5": "claude-sonnet-5-6" };

export const OCR_MODES: readonly OcrMode[] = ["off", "auto", "always"];

/** As the Swift Settings' Text Recognition picker. */
export const OCR_MODE_LABELS: Record<OcrMode, string> = { off: "Off", auto: "Automatic", always: "Always" };

/** Paradee's Heart (Swift `SpokenStepSettings.defaultVoice`). */
export const DEFAULT_VOICE = "natural:af_heart";

export interface Settings {
  /** Listen for the wake word. Off by default (it keeps the microphone open). */
  wakeWord: boolean;
  /** Claude model id. One of `MODELS`, or another id as given (the Swift app allows IT to set one). */
  model: string;
  /** Read steps aloud. */
  speakSteps: boolean;
  /** A `speech.voices` id. Applied by the helper. */
  voice: string;
  /** Lower the Mac's sound while Overlay listens. Applied by the helper. */
  lowerSound: boolean;
  /** Text recognition. Applied by the helper. */
  ocrMode: OcrMode;
  /** The Settings pane open last (a `SettingsSection` id), or null. */
  settingsSection: string | null;
  /**
   * The helper-applied settings above are the person's: imported from the helper (the Swift
   * app's values) at first launch, or changed here. Until then nothing is pushed to the helper,
   * so it keeps using the Swift app's settings.
   */
  helperSettingsOwned: boolean;
  /** The panel's width in points (dragged by its sides). */
  panelWidth: number;
  /** Where the person put the panel on each display (by Electron display id). */
  panelPlaces: Record<string, PanelPlace>;
  /** Send error reports (errorReports.ts). Null until the person has been asked; nothing is sent then. */
  errorReports: boolean | null;
}

export const DEFAULT_SETTINGS: Settings = {
  wakeWord: false,
  model: DEFAULT_MODEL_ID,
  speakSteps: true,
  voice: DEFAULT_VOICE,
  lowerSound: true,
  ocrMode: "auto",
  settingsSection: null,
  helperSettingsOwned: false,
  panelWidth: DEFAULT_WIDTH,
  panelPlaces: {},
  errorReports: null,
};

/** At most this many displays are remembered; the oldest go first. */
export const MAX_PANEL_PLACES = 12;
const DISPLAY_ID = /^[0-9]{1,20}$/;
const PLACE_LIMIT = 20_000;

const MODEL_ID = /^claude-[a-z0-9.-]{1,60}$/;
const VOICE_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SECTION_ID = /^[A-Za-z]{1,40}$/;

export const isModelId = (value: unknown): value is string => typeof value === "string" && MODEL_ID.test(value);
export const isVoiceId = (value: unknown): value is string => typeof value === "string" && VOICE_ID.test(value);
export const isOcrMode = (value: unknown): value is OcrMode => typeof value === "string" && (OCR_MODES as readonly string[]).includes(value);

/** Keeps each valid field of `value`; anything missing or invalid takes the default. */
export function validateSettings(value: unknown): Settings {
  const input = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const bool = (key: keyof Settings, fallback: boolean) => (typeof input[key] === "boolean" ? (input[key] as boolean) : fallback);
  return {
    wakeWord: bool("wakeWord", DEFAULT_SETTINGS.wakeWord),
    model: isModelId(input.model) ? (REPLACED_MODELS[input.model] ?? input.model) : DEFAULT_SETTINGS.model,
    speakSteps: bool("speakSteps", DEFAULT_SETTINGS.speakSteps),
    voice: isVoiceId(input.voice) ? input.voice : DEFAULT_SETTINGS.voice,
    lowerSound: bool("lowerSound", DEFAULT_SETTINGS.lowerSound),
    ocrMode: isOcrMode(input.ocrMode) ? input.ocrMode : DEFAULT_SETTINGS.ocrMode,
    settingsSection: typeof input.settingsSection === "string" && SECTION_ID.test(input.settingsSection) ? input.settingsSection : null,
    helperSettingsOwned: bool("helperSettingsOwned", DEFAULT_SETTINGS.helperSettingsOwned),
    panelWidth: typeof input.panelWidth === "number" && Number.isFinite(input.panelWidth) ? clampWidth(input.panelWidth) : DEFAULT_SETTINGS.panelWidth,
    panelPlaces: validPlaces(input.panelPlaces),
    errorReports: typeof input.errorReports === "boolean" ? input.errorReports : null,
  };
}

/** Keeps the well-formed places (whole points, within reason), the last `MAX_PANEL_PLACES`. */
function validPlaces(value: unknown): Record<string, PanelPlace> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const places: Array<[string, PanelPlace]> = [];
  for (const [id, place] of Object.entries(value as Record<string, unknown>)) {
    if (!DISPLAY_ID.test(id) || typeof place !== "object" || place === null) continue;
    const { dx, dy } = place as Record<string, unknown>;
    if (!isCoordinate(dx) || !isCoordinate(dy)) continue;
    places.push([id, { dx: Math.round(dx), dy: Math.round(dy) }]);
  }
  return Object.fromEntries(places.slice(-MAX_PANEL_PLACES));
}

function isCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= PLACE_LIMIT;
}

export function loadSettings(path: string): Settings {
  try {
    return validateSettings(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** Returns whether it was saved; when not, the settings still apply until quit. */
export function saveSettings(path: string, settings: Settings): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch {
    return false;
  }
}

/** The fields the helper applies (`settings.apply`). */
export function helperSettings(settings: Settings): HelperSettings {
  return { voice: settings.voice, lowerSound: settings.lowerSound, ocrMode: settings.ocrMode };
}

/**
 * First launch: start from what the helper has in effect (the Swift app's settings). Invalid
 * values from the helper are ignored field by field. Afterwards the settings are the person's.
 */
export function importHelperSettings(settings: Settings, read: unknown): Settings {
  const input = typeof read === "object" && read !== null ? (read as Record<string, unknown>) : {};
  return {
    ...settings,
    voice: isVoiceId(input.voice) ? input.voice : settings.voice,
    lowerSound: typeof input.lowerSound === "boolean" ? input.lowerSound : settings.lowerSound,
    ocrMode: isOcrMode(input.ocrMode) ? input.ocrMode : settings.ocrMode,
    helperSettingsOwned: true,
  };
}
