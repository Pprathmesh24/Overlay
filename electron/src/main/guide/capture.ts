// Checks a `capture` result before it's used: the helper is another program, so its answer is
// validated like any input. Elements without a string id are dropped; frames are checked
// when a box is drawn.

import type { CaptureElement, CaptureResult } from "../../shared/protocol";
import { isUsableFrame } from "../geometry";
import { HelperError } from "../helper/helperClient";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function validateCapture(value: unknown): CaptureResult {
  const invalid = (what: string) => new HelperError("failed", `invalid capture result: ${what}`, "capture");
  if (!isRecord(value)) throw invalid("not an object");
  const { app, elements, image, timing } = value;
  if (!isRecord(app) || typeof app.name !== "string") throw invalid("app");
  if (!Array.isArray(elements)) throw invalid("elements");
  if (!isRecord(image) || typeof image.jpegBase64 !== "string" || image.jpegBase64.length === 0) throw invalid("image");
  if (typeof image.pixelWidth !== "number" || typeof image.pixelHeight !== "number" || !isUsableFrame(image.frame)) {
    throw invalid("image size");
  }
  if (!isRecord(timing)) throw invalid("timing");
  const kept = elements.filter(
    (element): element is CaptureElement => isRecord(element) && typeof element.id === "string" && typeof element.role === "string",
  );
  return { ...(value as unknown as CaptureResult), elements: kept };
}

/** Bytes of JPEG the base64 text decodes to. */
export function jpegBytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** A number for the log, or undefined when the helper didn't send one. */
export function ms(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined;
}
