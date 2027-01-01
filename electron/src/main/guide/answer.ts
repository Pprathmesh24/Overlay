// Reads Claude's answer (prompt.ts → ANSWER_SCHEMA): a step, a question, done or cannot_help,
// with what to point at, and for explanations of several things the rest as a tour
// (GuidanceDecision in the Swift app).
//
// The AI decides what, the system measures where: the answer names an element and/or estimates a
// box in screenshot pixels. Where the highlight goes is decided by `resolveTarget`, from the
// capture's exact positions; an id that isn't in the capture is never boxed.

import type { CaptureElement } from "../../shared/protocol";
import { isUsableFrame } from "../geometry";
import { ACTIONS, STATUSES } from "./prompt";
import type { TargetBox } from "./targetResolver";

export type Status = (typeof STATUSES)[number];
export type Action = (typeof ACTIONS)[number];

/** One explanation: what to show and say, and what to point at. */
export interface TourItem {
  message: string;
  say: string;
  targetElementId: string | null;
  targetBox: TargetBox | null;
}

export interface Decision extends TourItem {
  status: Status;
  /** Null when the model gave none (an older answer, or done): then it's treated as explain. */
  action: Action | null;
  /** The step would create, change, delete, send or pay for something real. */
  consequential: boolean;
  /** For requests that cover several things: the full list, in order, on the first step. */
  outline: string[] | null;
  /** The rest of an explanation of things visible now, shown one by one without asking again. */
  tour: TourItem[] | null;
}

export type ParsedAnswer =
  | {
      ok: true;
      answer: Decision;
      /** How the element id turned out: named and found, named but not in the capture, or none named. */
      element: "found" | "unknown" | "unusable_frame" | "none";
    }
  | { ok: false; reason: "not_json" | "not_object" | "missing_message" | "wrong_types" };

export function parseAnswer(text: string, elements: readonly CaptureElement[]): ParsedAnswer {
  const value = parseJSONObject(text);
  if (value === undefined) return { ok: false, reason: "not_json" };
  if (!isRecord(value)) return { ok: false, reason: "not_object" };

  const item = tourItem(value);
  if (item === "wrong_types" || item === "missing_message") return { ok: false, reason: item };
  const { status, action, consequential, outline, tour } = value;
  if (status !== undefined && !STATUSES.includes(status as Status)) return { ok: false, reason: "wrong_types" };
  if (consequential !== undefined && typeof consequential !== "boolean") return { ok: false, reason: "wrong_types" };

  const answer: Decision = {
    ...item,
    // An answer without a status (the one-step shape) is a step.
    status: (status as Status | undefined) ?? "step",
    action: ACTIONS.includes(action as Action) ? (action as Action) : null,
    consequential: consequential === true,
    outline: Array.isArray(outline) ? outline.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0) : null,
    // A tour item that can't be read is left out; the rest still go in order.
    tour: Array.isArray(tour)
      ? tour.map((entry) => (isRecord(entry) ? tourItem(entry) : "wrong_types")).filter((entry): entry is TourItem => typeof entry === "object")
      : null,
  };
  if (answer.outline?.length === 0) answer.outline = null;
  if (answer.tour?.length === 0) answer.tour = null;

  const id = answer.targetElementId;
  if (id === null) return { ok: true, answer, element: "none" };
  const named = elements.find((element) => element.id === id);
  if (!named) return { ok: true, answer, element: "unknown" };
  if (!isUsableFrame(named.frame)) return { ok: true, answer, element: "unusable_frame" };
  return { ok: true, answer, element: "found" };
}

/** The fields a step and a tour item share. */
function tourItem(record: Record<string, unknown>): TourItem | "wrong_types" | "missing_message" {
  const { message, say } = record;
  const elementId = record.target_element_id;
  const box = record.target_box;
  if (message === undefined) return "missing_message";
  if (typeof message !== "string") return "wrong_types";
  if (say !== undefined && typeof say !== "string") return "wrong_types";
  if (elementId !== undefined && elementId !== null && typeof elementId !== "string") return "wrong_types";
  if (box !== undefined && box !== null && (typeof box !== "object" || Array.isArray(box))) return "wrong_types";
  const text = tidy(message);
  if (text.length === 0) return "missing_message";
  return {
    message: text,
    // A missing `say` is spoken as the message; an empty one stays silent.
    say: tidy(say ?? message),
    targetElementId: typeof elementId === "string" && elementId.trim().length > 0 ? elementId.trim() : null,
    targetBox: targetBox(box),
  };
}

/**
 * Removes stray formatting the model sometimes leaves on its text, such as an unmatched closing
 * quotation mark (`GuidanceDecision.tidy`).
 */
export function tidy(text: string): string {
  let result = text.trim();
  if (result.endsWith('"') && (result.match(/"/g)?.length ?? 0) % 2 === 1) result = result.slice(0, -1).trimEnd();
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A box with finite numbers and a positive size, or null: a broken estimate is no estimate. */
function targetBox(value: unknown): TargetBox | null {
  if (!value || typeof value !== "object") return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  return isUsableFrame({ x, y, width, height }) ? { x: x as number, y: y as number, width: width as number, height: height as number } : null;
}

/** The JSON object in the text; tolerates a code fence or words around it. */
function parseJSONObject(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return undefined;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return undefined;
    }
  }
}
