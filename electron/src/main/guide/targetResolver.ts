// Where a highlight goes. The AI decides what, the system measures where: Claude names a listed
// element, estimates a box in screenshot pixels, or both, and exact positions from the
// Accessibility tree or text recognition win over the estimate. Ported from Geometry.swift
// (TargetResolver) and TextRecognition.swift (namedText) with their tests; the Swift app's
// "Wrong spot" rejection isn't ported yet, since the panel has no Wrong-spot chip.

import type { CaptureElement, CaptureImage } from "../../shared/protocol";
import { isUsableFrame, type Rect } from "../geometry";

/** Role of words read from the screenshot (OCR), as the helper lists them. */
export const OCR_ROLE = "OCRText";

/** As `UIElementInfo.actionableRoles` in Models.swift. */
export const ACTIONABLE_ROLES: ReadonlySet<string> = new Set([
  "AXButton", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXLink",
  "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXMenuItem", "AXMenuBarItem",
  "AXTab", "AXTabButton", "AXDisclosureTriangle", "AXSlider", "AXSwitch", "AXRow", "AXCell",
]);

export const isActionable = (element: CaptureElement): boolean => ACTIONABLE_ROLES.has(element.role);

/** A box Claude estimated, in screenshot pixels. */
export interface TargetBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TargetDecision {
  targetElementId: string | null;
  targetBox: TargetBox | null;
  /** The instruction shown to the person: words it names can correct an estimate. */
  message: string;
}

export type ResolvedTarget = { kind: "element"; id: string; frame: Rect } | { kind: "region"; frame: Rect } | { kind: "none" };

/**
 * Where a target's position came from, logged to judge each method: tree and ocr are exact,
 * anchored and snapped are estimates corrected by an exact position, shape is words widened to
 * the button drawn around them, screenshot is Claude's estimate alone.
 */
export type TargetSource = "tree" | "ocr" | "anchored" | "snapped" | "shape" | "screenshot" | "none";

export interface TargetScreen {
  elements: readonly CaptureElement[];
  image: CaptureImage;
  /**
   * The button drawn around some words, in image pixels, given the words' rect in image pixels;
   * null when there's none. Reads the screenshot, so it's supplied by the caller.
   */
  shapeAround?: (words: Rect) => Rect | null;
}

/** A box at most this many times its named word's area is meant to be that word. */
const WORD_SIZED_BOX_RATIO = 4;
/** A box this many times its anchor's area is a panel or region, not a toolbar group. */
const REGION_AREA_RATIO = 40;
/** Roles that are only the visible part of a control, such as the words on a button. */
const PART_ROLES: ReadonlySet<string> = new Set(["AXStaticText", "AXImage", "AXHeading"]);
/** A control more than this many times the area of its text is a region (a row, a panel). */
const ENCLOSING_AREA_RATIO = 40;

/**
 * Exact positions win; estimates are corrected by exact positions where possible. Claude's
 * output is never trusted: unknown ids and boxes outside the image are dropped.
 * - id only: that element exactly (or the control its words belong to);
 * - id and box: an area anchored by an element inside it, moved if needed to contain it;
 * - box only: snapped onto a word the instruction names if the box is word-sized, or moved to
 *   contain that word if it's a larger area; else Claude's estimate.
 */
export function resolveTarget(decision: TargetDecision, screen: TargetScreen): { target: ResolvedTarget; source: TargetSource } {
  const id = decision.targetElementId;
  const element = id === null ? undefined : screen.elements.find((candidate) => candidate.id === id && isUsableFrame(candidate.frame));
  const box = decision.targetBox ? globalRect(decision.targetBox, screen.image) : null;

  if (element && box) {
    // A panel-sized area that doesn't even touch the element named inside it: the element is the
    // wrong one, not the area (the Swift app saw a window title drag a chat panel's box away).
    if (isUnrelated(element.frame, box)) return { target: { kind: "region", frame: box }, source: "screenshot" };
    const corrected = area(box, element.frame);
    // An unusable box leaves just the element, which keeps live tracking.
    if (sameRect(corrected, element.frame)) return exact(element);
    return { target: { kind: "region", frame: corrected }, source: "anchored" };
  }
  if (element) {
    const control = enclosingControl(element, screen.elements);
    if (control) return exact(control);
    const shape = visibleShape(element, screen);
    if (shape) return { target: { kind: "region", frame: shape }, source: "shape" };
    return exact(element);
  }
  if (box) {
    const word = namedText(box, decision.message, screen.elements);
    if (!word) return { target: { kind: "region", frame: box }, source: "screenshot" };
    const isWordSized = box.width * box.height <= word.frame.width * word.frame.height * WORD_SIZED_BOX_RATIO;
    if (!isWordSized) return { target: { kind: "region", frame: area(box, word.frame) }, source: "snapped" };
    // Words on a button: the whole button, not a capsule inside it.
    const shape = visibleShape(word, screen);
    return shape
      ? { target: { kind: "region", frame: shape }, source: "shape" }
      : { target: { kind: "region", frame: { ...word.frame } }, source: "snapped" };
  }
  return { target: { kind: "none" }, source: "none" };
}

function exact(element: CaptureElement): { target: ResolvedTarget; source: TargetSource } {
  // Recognized text has no live handle, so it is tracked like a screen region.
  if (element.role === OCR_ROLE) return { target: { kind: "region", frame: { ...element.frame } }, source: "ocr" };
  return { target: { kind: "element", id: element.id, frame: { ...element.frame } }, source: "tree" };
}

/** The anchor lies wholly outside a region-sized box, so it can't be the box's label. */
function isUnrelated(anchor: Rect, box: Rect): boolean {
  const anchorArea = Math.max(anchor.width * anchor.height, 1);
  return box.width * box.height >= anchorArea * REGION_AREA_RATIO && !intersects(box, anchor);
}

/**
 * Web-based apps (Electron, browsers) list a button's words as a separate text element inside
 * it. Pointing at the words boxes only them, so the control they belong to is used instead. It
 * must hold them in the app's own structure: a control that only lies under them on screen, such
 * as a tab behind an open menu, is something else.
 */
export function enclosingControl(element: CaptureElement, elements: readonly CaptureElement[]): CaptureElement | null {
  if (!PART_ROLES.has(element.role) || !element.containerId) return null;
  const control = elements.find((candidate) => candidate.id === element.containerId);
  if (!control || !isActionable(control) || !isUsableFrame(control.frame)) return null;
  const words = element.frame.width * element.frame.height;
  if (!contains(inset(control.frame, -1, -1), element.frame)) return null;
  if (control.frame.width * control.frame.height > words * ENCLOSING_AREA_RATIO) return null;
  return control;
}

/**
 * The button drawn around some words when the app doesn't list the button itself: words the app
 * lists (as in the Swift app) or words read from the screenshot (added in the Electron app).
 */
function visibleShape(element: CaptureElement, screen: TargetScreen): Rect | null {
  if (!(PART_ROLES.has(element.role) || element.role === OCR_ROLE) || !screen.shapeAround) return null;
  const shape = screen.shapeAround(pixelRect(element.frame, screen.image));
  return shape ? globalRect(shape, screen.image) : null;
}

/**
 * Recognized text that the instruction names, near an estimated box. The search reaches a full
 * box height above and below, because estimates for toolbar groups are most often off vertically.
 */
export function namedText(box: Rect, message: string, elements: readonly CaptureElement[]): CaptureElement | null {
  const lowered = message.toLowerCase();
  const searchArea = inset(box, -box.width * 0.25 - 8, -box.height - 8);
  const matches = elements.filter((element) => {
    const label = element.label?.toLowerCase();
    if (element.role !== OCR_ROLE || !label || label.length < 3) return false;
    return intersects(element.frame, searchArea) && lowered.includes(label);
  });
  // With several candidates, prefer the one the estimate covers most, then the nearest.
  let best: CaptureElement | null = null;
  for (const match of matches) {
    if (!best) {
      best = match;
      continue;
    }
    const [overlapMatch, overlapBest] = [overlapArea(match.frame, box), overlapArea(best.frame, box)];
    if (overlapMatch > overlapBest || (overlapMatch === overlapBest && distance(match.frame, box) < distance(best.frame, box))) best = match;
  }
  return best;
}

/**
 * Moves an estimated area the least distance needed to contain its anchor. An area narrower than
 * its label, such as a toolbar section with one icon above a long title, is widened to include the
 * label. A box smaller than the anchor itself, or one that would have to move far, is unreliable,
 * so the anchor alone is used.
 */
export function area(box: Rect, anchor: Rect): Rect {
  const padding = 4;
  const padded = inset(anchor, -padding, -padding);
  if (!(padded.width <= box.width && padded.height <= box.height)) {
    const isRealArea = box.width * box.height >= anchor.width * anchor.height;
    const isNear = distance(box, anchor) <= Math.max(box.width, box.height, anchor.width) * 1.5;
    return isRealArea && isNear ? union(box, padded) : { ...anchor };
  }
  let dx = 0;
  let dy = 0;
  if (anchor.x - padding < box.x) dx = anchor.x - padding - box.x;
  if (anchor.x + anchor.width + padding > box.x + box.width) dx = anchor.x + anchor.width + padding - (box.x + box.width);
  if (anchor.y - padding < box.y) dy = anchor.y - padding - box.y;
  if (anchor.y + anchor.height + padding > box.y + box.height) dy = anchor.y + anchor.height + padding - (box.y + box.height);
  if (Math.hypot(dx, dy) > Math.max(box.width, box.height) * 1.5) return { ...anchor };
  return { x: box.x + dx, y: box.y + dy, width: box.width, height: box.height };
}

/** A box in screenshot pixels as global points, clipped to the image; null if nothing is left. */
export function globalRect(box: TargetBox, image: CaptureImage): Rect | null {
  const values = [box.x, box.y, box.width, box.height];
  if (image.pixelWidth <= 0 || image.pixelHeight <= 0 || !values.every(Number.isFinite)) return null;
  const left = Math.max(box.x, 0);
  const top = Math.max(box.y, 0);
  const right = Math.min(box.x + box.width, image.pixelWidth);
  const bottom = Math.min(box.y + box.height, image.pixelHeight);
  if (right - left < 1 || bottom - top < 1) return null;
  const scaleX = image.frame.width / image.pixelWidth;
  const scaleY = image.frame.height / image.pixelHeight;
  return {
    x: image.frame.x + left * scaleX,
    y: image.frame.y + top * scaleY,
    width: (right - left) * scaleX,
    height: (bottom - top) * scaleY,
  };
}

/** Global points as screenshot pixels, the inverse of `globalRect`. */
export function pixelRect(rect: Rect, image: CaptureImage): Rect {
  const scaleX = image.pixelWidth / Math.max(image.frame.width, 1);
  const scaleY = image.pixelHeight / Math.max(image.frame.height, 1);
  return {
    x: (rect.x - image.frame.x) * scaleX,
    y: (rect.y - image.frame.y) * scaleY,
    width: rect.width * scaleX,
    height: rect.height * scaleY,
  };
}

// Rect helpers with CGRect's meaning.

export function inset(rect: Rect, dx: number, dy: number): Rect {
  return { x: rect.x + dx, y: rect.y + dy, width: rect.width - 2 * dx, height: rect.height - 2 * dy };
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function contains(outer: Rect, inner: Rect): boolean {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height
  );
}

function union(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

export function distance(a: Rect, b: Rect): number {
  return Math.hypot(a.x + a.width / 2 - (b.x + b.width / 2), a.y + a.height / 2 - (b.y + b.height / 2));
}

export function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
