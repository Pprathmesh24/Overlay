// Finds the visible shape of a button around its words, for apps that draw buttons as plain
// boxes without telling macOS they are buttons (common in web-based apps), and for words read
// from the screenshot. Looks at the screenshot only, on this Mac: if the words sit on a solid
// shape whose color differs from what surrounds it, or inside a thin outline drawn all the way
// round, the shape's edges are the button's. Ported from ControlShape.swift, which finds filled
// buttons only; outlined buttons were added here on 2026-12-11 (the Export button in a test
// window was boxed as its word alone, a capsule inside a square button).

import type { Rect } from "../geometry";

/** Decoded screenshot pixels, 4 bytes each, top-left origin. The channel order doesn't matter. */
export interface Bitmap {
  width: number;
  height: number;
  data: Uint8Array;
}

/** A button is at most this many times as tall as its text, and this many text heights wide. */
const MAX_HEIGHT_RATIO = 4;
const MAX_WIDTH_RATIO = 30;
/** Colors closer than this (0-255 per channel) count as the same fill. */
const TOLERANCE = 24;

type Color = readonly [number, number, number];

/** The button's frame in image pixels, or null when the words aren't on a distinct shape. */
export function shapeBounds(text: Rect, bitmap: Bitmap): Rect | null {
  if (text.width < 2 || text.height < 2 || bitmap.data.length < bitmap.width * bitmap.height * 4) return null;
  const color = (x: number, y: number): Color | null => {
    if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) return null;
    const index = (y * bitmap.width + x) * 4;
    return [bitmap.data[index] ?? 0, bitmap.data[index + 1] ?? 0, bitmap.data[index + 2] ?? 0];
  };
  const limitX = text.height * MAX_WIDTH_RATIO;
  const limitY = text.height * MAX_HEIGHT_RATIO;
  // Sample the fill just above the words, clear of the letters and of any icon beside them.
  const probeY = Math.trunc(text.y) - 2;
  const midX = Math.trunc(text.x + text.width / 2);
  const fill = color(midX, probeY);
  if (!fill) return null;

  const runX = (x: number, y: number, step: number, limit: number): number | null => {
    let current = x;
    while (Math.abs(current - x) < limit) {
      const next = color(current + step, y);
      if (!next) return null;
      if (!same(next, fill)) return current;
      current += step;
    }
    return null;
  };
  const runY = (y: number, x: number, step: number, limit: number): number | null => {
    let current = y;
    while (Math.abs(current - y) < limit) {
      const next = color(x, current + step);
      if (!next) return null;
      if (!same(next, fill)) return current;
      current += step;
    }
    return null;
  };

  const maxX = Math.trunc(limitX / 2) + Math.trunc(text.width);
  const maxY = Math.trunc(limitY);
  const left = runX(midX, probeY, -1, maxX);
  const right = runX(midX, probeY, 1, maxX);
  const top = runY(probeY, midX, -1, maxY);
  const bottom = runY(Math.trunc(text.y + text.height) + 2, midX, 1, maxY);
  if (left === null || right === null || top === null || bottom === null) return null;
  const shape = { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  // It must really surround the words, and stand out from what is around it.
  const around = { x: shape.x - 1, y: shape.y - 1, width: shape.width + 2, height: shape.height + 2 };
  const surrounds =
    around.x <= text.x &&
    around.y <= text.y &&
    around.x + around.width >= text.x + text.width &&
    around.y + around.height >= text.y + text.height;
  if (!surrounds || shape.height > limitY || shape.width > limitX || shape.height < text.height * 1.2) return null;
  // A real edge runs along all four sides. Letters, icons or a divider nearby can stop the
  // search on one side or two, but never all the way round: on 2026-12-11 a list item between
  // the window's edge, a sidebar divider and the lines of text above and below it passed the
  // Swift app's check (which looks at the left side only) as a 259×59 "button".
  if (!isEnclosed(shape, fill, color)) return null;
  const outside = color(Math.trunc(shape.x) - 3, Math.trunc(shape.y + shape.height / 2));
  if (!outside) return null;
  // A filled button stands out from what is around it; an outlined one is the same color
  // inside and out, so its thin line is included.
  return same(outside, fill) ? { x: shape.x - 1, y: shape.y - 1, width: shape.width + 2, height: shape.height + 2 } : shape;
}

/** How far an edge may sit outside the shape: the search row can be inside a rounded corner. */
const EDGE_REACH = 3;

/**
 * True when something that isn't the fill runs along all four sides, just outside the shape: a
 * background of another color, or an outline. Corners are skipped, since they may be rounded.
 */
function isEnclosed(shape: Rect, fill: Color, color: (x: number, y: number) => Color | null): boolean {
  const right = shape.x + shape.width - 1;
  const bottom = shape.y + shape.height - 1;
  const skipY = Math.min(10, Math.floor(shape.height / 3));
  const skipX = Math.min(10, Math.floor(shape.width / 3));
  const lineAt = (points: (step: number) => [number, number]) => {
    for (let step = 1; step <= EDGE_REACH; step += 1) {
      const point = color(...points(step));
      if (point && !same(point, fill)) return true;
    }
    return false;
  };
  for (let y = shape.y + skipY; y <= bottom - skipY; y += 1) {
    if (!lineAt((step) => [shape.x - step, y]) || !lineAt((step) => [right + step, y])) return false;
  }
  for (let x = shape.x + skipX; x <= right - skipX; x += 1) {
    if (!lineAt((step) => [x, shape.y - step]) || !lineAt((step) => [x, bottom + step])) return false;
  }
  return true;
}

function same(a: Color, b: Color): boolean {
  return Math.abs(a[0] - b[0]) <= TOLERANCE && Math.abs(a[1] - b[1]) <= TOLERANCE && Math.abs(a[2] - b[2]) <= TOLERANCE;
}
