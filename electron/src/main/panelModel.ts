// What the panel shows as a round goes: pure changes to its state, and the check of what its
// page sends. PanelWindow draws the state; main.ts calls these as the helper and the guide
// report. Request and heard text stay on screen and in memory, never in a log.

import type { ListenMode, PanelAction, PanelState, PanelStep } from "../shared/ipc";
import type { StepShown } from "./guide/guideController";
import { CAPSULE_HEIGHT, clampWidth, DEFAULT_WIDTH, MAX_CARD_HEIGHT } from "./panelLayout";

export const MAX_REQUEST_LENGTH = 2_000;
/** The widest a floating button can say it is (a long "Done, next" fits easily). */
const MAX_FLOAT_WIDTH = 240;

export const INITIAL_PANEL: PanelState = {
  bar: "input",
  card: "none",
  request: null,
  heard: null,
  listening: null,
  work: null,
  appName: null,
  answer: null,
  step: null,
  stepNote: null,
  boxWhere: null,
  speaking: false,
  error: null,
  errorAction: null,
  glass: false,
  tone: "light",
  width: DEFAULT_WIDTH,
  cardLimit: MAX_CARD_HEIGHT,
  focusToken: 0,
  shownToken: 0,
  drawing: false,
  dictating: false,
  caretToken: 0,
  focus: false,
};

type Patch = Partial<PanelState>;

/** Back to the empty bar (Esc, the close button). Keeps the look, size and tokens. */
export function cleared(): Patch {
  const { bar, card, request, heard, listening, work, appName, answer, step, stepNote, boxWhere, speaking, error, errorAction, drawing, focus, dictating } =
    INITIAL_PANEL;
  return { bar, card, request, heard, listening, work, appName, answer, step, stepNote, boxWhere, speaking, error, errorAction, drawing, focus, dictating };
}

/**
 * Listening starts. A step, a question or an answer stays above (the person is answering it,
 * saying "next", or asking a follow-up); an error goes.
 */
export function listening(state: PanelState, mode: ListenMode): Patch {
  const keepsCard = state.card === "answer" || state.card === "step" || state.card === "question";
  return {
    bar: "listening",
    listening: mode,
    heard: "",
    ...(keepsCard ? {} : { card: "none" as const, error: null, errorAction: null }),
  };
}

/**
 * Dictation starts (the mic button): the bar stays a text field, the card stays as it is, and
 * the words heard go into the field (`heard`), where they can be edited before sending.
 */
export function dictationStarted(): Patch {
  return { dictating: true, heard: "", listening: null };
}

/** Dictation stopped: the last words go into the field, nothing is sent. */
export function dictationStopped(finalWords: string | null): Patch {
  return finalWords === null ? { dictating: false } : { dictating: false, heard: finalWords };
}

/** Listening ended without a request (nothing heard, or dropped). */
export function stoppedListening(state: PanelState): Patch {
  if (state.bar !== "listening") return { listening: null, heard: null };
  return { bar: "input", listening: null, heard: null };
}

/** A round starts: the old answer and highlight go; the bar shows the request. */
export function working(request: string): Patch {
  return {
    ...cleared(),
    bar: "working",
    request,
    work: "looking",
  };
}

/**
 * Overlay is working: reading the screen, then asking Claude. After a step or a question the bar
 * shows the request and what Overlay is doing again, and the old card goes. Ignored once the
 * request has ended (an answer or an error is up), and while the person is talking.
 */
export function workStage(state: PanelState, work: "looking" | "thinking", appName?: string | null): Patch {
  const app = cleanAppName(appName) ?? state.appName;
  if (state.bar === "working") return { work, appName: app };
  const guiding = state.bar === "input" && (state.card === "step" || state.card === "question");
  return guiding ? { ...working(state.request ?? ""), work, appName: app } : {};
}

/** A step: its label, the instruction, and the Next button's words. */
export function stepShown(step: StepShown): Patch {
  const panelStep: PanelStep = {
    label: step.of ? `${step.of.index} of ${step.of.total}` : `Step ${step.number}`,
    consequential: step.consequential,
    nextLabel: step.action === "explain" || !step.manualNext ? "Next" : "Done, next",
    wrongSpot: step.boxed,
  };
  return { bar: "input", work: null, card: "step", answer: step.message, step: panelStep, stepNote: null, error: null, errorAction: null };
}

/** Overlay asks something only the person can answer; the bar takes the answer. */
export function questionAsked(message: string): Patch {
  return { bar: "input", work: null, card: "question", answer: message, step: null, stepNote: null, error: null, errorAction: null };
}

export function answered(message: string): Patch {
  return { bar: "input", work: null, card: "answer", answer: message, step: null, stepNote: null, error: null, errorAction: null };
}

export function failed(message: string, action: "settings" | null = null): Patch {
  return {
    bar: "input",
    work: null,
    listening: null,
    heard: null,
    card: "error",
    error: message,
    errorAction: action,
    answer: null,
    step: null,
    stepNote: null,
    boxWhere: null,
  };
}

/** An app name fit to show: one line, not too long. */
export function cleanAppName(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const line = name.replace(/\s+/g, " ").trim();
  if (line.length === 0) return null;
  return line.length > 40 ? `${line.slice(0, 39)}…` : line;
}

/** Checks a message from the panel's page; null when it isn't one. */
export function parseAction(value: unknown): PanelAction | null {
  if (typeof value !== "object" || value === null) return null;
  const action = value as Record<string, unknown>;
  switch (action.type) {
    case "submit": {
      if (typeof action.text !== "string") return null;
      const text = action.text.trim().slice(0, MAX_REQUEST_LENGTH);
      return text.length > 0 ? { type: "submit", text } : null;
    }
    case "close":
    case "mic":
    case "stopSpeaking":
    case "next":
    case "wrongSpot":
    case "showAgain":
    case "openSettings":
    case "draw":
    case "clearFocus":
    case "focus":
      return { type: action.type };
    case "floats": {
      const width = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(Math.min(MAX_FLOAT_WIDTH, value)) : null;
      return { type: "floats", draw: width(action.draw), next: width(action.next) };
    }
    case "height": {
      if (typeof action.height !== "number" || !Number.isFinite(action.height)) return null;
      const height = Math.round(Math.min(CAPSULE_HEIGHT + MAX_CARD_HEIGHT, Math.max(CAPSULE_HEIGHT, action.height)));
      return { type: "height", height };
    }
    case "width": {
      if (typeof action.width !== "number" || !Number.isFinite(action.width)) return null;
      return { type: "width", width: clampWidth(action.width), done: action.done === true };
    }
    default:
      return null;
  }
}
