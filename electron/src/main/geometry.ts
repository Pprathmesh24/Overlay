// Geometry for the overlay box. Everything here is in points, in the global space the helper
// and Electron's `screen` API share: origin at the top-left of the main display, y downward.
// Displays left of or above the main one have negative coordinates. Scale only matters when
// snapping to device pixels; it never enters a frame (PROTOCOL.md → Coordinates).

import type { Frame } from "../shared/protocol";

export type Rect = Frame;

export interface DisplayInfo {
  id: number | string;
  /** The display's area in global points (Electron's `display.bounds`). */
  bounds: Rect;
  /** Device pixels per point: 2 on Retina, 1 on most ultrawides. */
  scaleFactor: number;
}

/** A frame that can be drawn: finite numbers and a positive size. */
export function isUsableFrame(frame: unknown): frame is Rect {
  if (!frame || typeof frame !== "object") return false;
  const { x, y, width, height } = frame as Record<string, unknown>;
  return (
    typeof x === "number" &&
    typeof y === "number" &&
    typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  );
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function inflate(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + 2 * by, height: rect.height + 2 * by };
}

/** A global rect in the coordinates of a window whose top-left is at `origin` (global points). */
export function toLocal(rect: Rect, origin: { x: number; y: number }): Rect {
  return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
}

/** Rounds a rect's edges to the display's device pixels, so the glow's edge stays crisp. */
export function snapToDevicePixels(rect: Rect, scaleFactor: number): Rect {
  const scale = scaleFactor > 0 ? scaleFactor : 1;
  const left = Math.round(rect.x * scale) / scale;
  const top = Math.round(rect.y * scale) / scale;
  const right = Math.round((rect.x + rect.width) * scale) / scale;
  const bottom = Math.round((rect.y + rect.height) * scale) / scale;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Space between the control and the glow, as in the Swift overlay. */
export const BOX_PADDING = 5;

/**
 * Where the box goes in one display's overlay window: window-local points, or null when the
 * target isn't on that display. `windowBounds` is where the window actually is (normally the
 * display's bounds); using it rather than the display keeps the box right even if the system
 * placed the window slightly differently. A target spanning two displays is drawn on both;
 * each window clips its part.
 */
export function boxInWindow(
  target: Rect | null,
  display: DisplayInfo,
  windowBounds: Rect = display.bounds,
  padding = BOX_PADDING,
): Rect | null {
  if (!target || !isUsableFrame(target)) return null;
  const box = inflate(target, padding);
  if (!intersects(box, display.bounds)) return null;
  return snapToDevicePixels(toLocal(box, windowBounds), display.scaleFactor);
}

/** The display that holds the most of a rect, or the nearest one if it's on none. */
export function displayFor<D extends DisplayInfo>(rect: Rect, displays: readonly D[]): D | undefined {
  let best: D | undefined;
  let bestArea = 0;
  for (const display of displays) {
    const area = overlapArea(rect, display.bounds);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  if (best) return best;
  const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  return nearestDisplay(center, displays);
}

export function nearestDisplay<D extends DisplayInfo>(point: { x: number; y: number }, displays: readonly D[]): D | undefined {
  let best: D | undefined;
  let bestDistance = Infinity;
  for (const display of displays) {
    const { x, y, width, height } = display.bounds;
    const dx = Math.max(x - point.x, 0, point.x - (x + width));
    const dy = Math.max(y - point.y, 0, point.y - (y + height));
    const distance = dx * dx + dy * dy;
    if (distance < bestDistance) {
      best = display;
      bestDistance = distance;
    }
  }
  return best;
}

/** Top-left for a window of `size` centered in `area` (global points, whole points). */
export function centeredOrigin(area: Rect, size: { width: number; height: number }): { x: number; y: number } {
  return {
    x: Math.round(area.x + (area.width - size.width) / 2),
    y: Math.round(area.y + (area.height - size.height) / 2),
  };
}

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}
