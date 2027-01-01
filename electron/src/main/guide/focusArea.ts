// The area the person drew around to say what they mean (draw mode). Pure geometry in global
// points (geometry.ts), so it can be tested without a screen.
//
// A freehand loop is turned into an area: its outline (to tell which controls it holds) and the
// rectangle around it. A loop that isn't closed, such as a quick underline, still counts: its
// rectangle, padded, is the area. Only the shape and position are kept, never what's inside.

import type { CaptureElement, CaptureImage } from "../../shared/protocol";
import type { Rect } from "../geometry";

export interface Point {
  x: number;
  y: number;
}

/** What was drawn, in global points. */
export interface FocusArea {
  /** The loop as drawn (thinned), global points. */
  points: Point[];
  /** The rectangle the area covers, global points. */
  bounds: Rect;
  /** True when the stroke came back near its start: its outline says what's inside. */
  closed: boolean;
}

/** Strokes smaller than this both ways are taken as a slip, not a loop. */
export const MIN_STROKE = 14;
/** An open stroke (an underline) covers this much around it. */
const OPEN_PADDING = 12;
/** The least an area covers each way, so a tiny loop still holds the control in it. */
const MIN_AREA = 28;
/** The stroke is closed when its ends are this close, relative to the loop's size. */
const CLOSED_SHARE = 0.35;
/** Points closer than this to the last kept one are dropped. */
const THIN_STEP = 2;
/** At most this many points are kept: plenty for a hand-drawn loop. */
const MAX_POINTS = 400;

export function boundsOf(points: readonly Point[]): Rect {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const point of points) {
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Drops points too close together, then evenly thins a long stroke. */
export function thin(points: readonly Point[]): Point[] {
  const kept: Point[] = [];
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const last = kept.at(-1);
    if (!last || Math.hypot(point.x - last.x, point.y - last.y) >= THIN_STEP) kept.push({ x: point.x, y: point.y });
  }
  if (kept.length <= MAX_POINTS) return kept;
  const step = kept.length / MAX_POINTS;
  return Array.from({ length: MAX_POINTS }, (_, index) => kept[Math.floor(index * step)]!);
}

/**
 * The area a stroke (global points) marks, or null when it's too small to mean anything: a
 * click, or a slip of the mouse.
 */
export function areaFromStroke(stroke: readonly Point[]): FocusArea | null {
  const points = thin(stroke);
  if (points.length < 2) return null;
  const box = boundsOf(points);
  if (box.width < MIN_STROKE && box.height < MIN_STROKE) return null;
  const size = Math.max(box.width, box.height);
  const first = points[0]!;
  const last = points.at(-1)!;
  const closed = points.length >= 4 && Math.hypot(last.x - first.x, last.y - first.y) <= CLOSED_SHARE * size;
  const padded = closed ? box : { x: box.x - OPEN_PADDING, y: box.y - OPEN_PADDING, width: box.width + 2 * OPEN_PADDING, height: box.height + 2 * OPEN_PADDING };
  return { points, bounds: atLeast(padded, MIN_AREA), closed };
}

/** Grows a rect about its centre to at least `min` each way. */
function atLeast(rect: Rect, min: number): Rect {
  const width = Math.max(rect.width, min);
  const height = Math.max(rect.height, min);
  return {
    x: Math.round(rect.x - (width - rect.width) / 2),
    y: Math.round(rect.y - (height - rect.height) / 2),
    width: Math.round(width),
    height: Math.round(height),
  };
}

/** Whether a point is inside a polygon (even-odd rule). */
export function insidePolygon(point: Point, polygon: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Whether the centre of a frame (global points) is in the area: inside the loop when it's closed. */
export function holds(area: FocusArea, frame: Rect): boolean {
  const centre = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
  const { bounds } = area;
  const inBounds = centre.x >= bounds.x && centre.x <= bounds.x + bounds.width && centre.y >= bounds.y && centre.y <= bounds.y + bounds.height;
  if (!inBounds) return false;
  return area.closed ? insidePolygon(centre, area.points) : true;
}

/** The ids of the listed elements in the area. */
export function elementsIn(area: FocusArea, elements: readonly CaptureElement[]): Set<string> {
  return new Set(elements.filter((element) => holds(area, element.frame)).map((element) => element.id));
}

/** A global rect in the screenshot's pixels, cut to the screenshot; null when it's outside it. */
export function inImagePixels(rect: Rect, image: CaptureImage): Rect | null {
  const frame = image.frame;
  if (frame.width <= 0 || frame.height <= 0) return null;
  const sx = image.pixelWidth / frame.width;
  const sy = image.pixelHeight / frame.height;
  const left = Math.max(0, Math.round((rect.x - frame.x) * sx));
  const top = Math.max(0, Math.round((rect.y - frame.y) * sy));
  const right = Math.min(image.pixelWidth, Math.round((rect.x + rect.width - frame.x) * sx));
  const bottom = Math.min(image.pixelHeight, Math.round((rect.y + rect.height - frame.y) * sy));
  if (right - left < 4 || bottom - top < 4) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * The part of the screenshot to send enlarged: the area with some room around it, so what's
 * just outside the loop gives context. Screenshot pixels; null when the area isn't in the shot.
 */
export function cropFor(area: FocusArea, image: CaptureImage): Rect | null {
  const { bounds } = area;
  const room = Math.max(16, 0.15 * Math.max(bounds.width, bounds.height));
  return inImagePixels({ x: bounds.x - room, y: bounds.y - room, width: bounds.width + 2 * room, height: bounds.height + 2 * room }, image);
}
