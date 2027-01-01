// Where the panel goes and how big it is. Pure geometry in Electron's global points (origin at
// the top left of the main display, y downward), so it can be tested without a screen.
//
// The panel is a glass capsule at the bottom centre of the screen in use, like Spotlight's bar
// but just above the Dock. An answer grows it upward into a card. The person can drag it
// (remembered per display) and drag its sides to make it wider or narrower.
//
// With Liquid Glass the window never changes size while it shows: it is as big as the largest
// card and the widest bar, clear and click-through outside the glass, and only the glass moves.
// Resizing a window makes Chromium redraw the page each frame and the bottom row visibly jumps
// (measured: up to 16 px for ten frames); a fixed window doesn't. Without the glass (other
// systems) the window is the panel itself and is resized instead.

import type { Rect } from "./geometry";
import { displayFor, intersects, type DisplayInfo } from "./geometry";

/** The capsule: Spotlight's height on macOS 26 (measured: 56 points). */
export const CAPSULE_HEIGHT = 56;
/** Spotlight's width on macOS 26 (measured: 640 points). */
export const DEFAULT_WIDTH = 640;
export const MIN_WIDTH = 440;
export const MAX_WIDTH = 900;
/** The tallest the answer card gets above the capsule; a longer answer scrolls. */
export const MAX_CARD_HEIGHT = 440;
/** The least room a card gets: the panel can't be dragged so high that less is left above. */
export const MIN_CARD_HEIGHT = 140;
/** Between the capsule and the bottom of the work area (the Dock, when it shows). */
export const BOTTOM_GAP = 24;
/** Clear room around the glass in the window, for the shadow and the working glow. */
export const MARGIN = 36;
/** Keeps the panel this far inside the work area's edges. */
const EDGE_GAP = 8;
/**
 * The buttons that float just above the panel (Draw on the left, Next on the right): their
 * height, the gap under them, and how far in from the panel's sides they sit.
 */
export const FLOAT_HEIGHT = 34;
export const FLOAT_GAP = 10;
export const FLOAT_INSET = 6;
/** The room the floating buttons take above the panel. */
export const FLOAT_ROOM = FLOAT_HEIGHT + FLOAT_GAP;

/** Where the panel sits on a display: its bottom centre, relative to the work area's. */
export interface PanelPlace {
  /** Points right of the work area's centre. */
  dx: number;
  /** Points above the work area's bottom edge. */
  dy: number;
}

/** The panel's bottom centre in global points. */
export interface Anchor {
  x: number;
  bottom: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Widths are whole, even points: the bar is centred in the window, so its edges fall on whole points. */
export function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_WIDTH;
  const even = Math.round(width / 2) * 2;
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, even));
}

/** The default place: centred, just above the bottom of the work area. */
export const DEFAULT_PLACE: PanelPlace = { dx: 0, dy: BOTTOM_GAP };

/** The anchor for a place on a work area, kept inside it with room for a card above. */
export function anchorFor(workArea: Rect, place: PanelPlace | undefined, width: number): Anchor {
  const p = place ?? DEFAULT_PLACE;
  return clampAnchor({ x: workArea.x + workArea.width / 2 + p.dx, bottom: workArea.y + workArea.height - p.dy }, workArea, width);
}

/** The place to remember for an anchor on a work area. */
export function placeFor(anchor: Anchor, workArea: Rect): PanelPlace {
  return {
    dx: Math.round(anchor.x - (workArea.x + workArea.width / 2)),
    dy: Math.round(workArea.y + workArea.height - anchor.bottom),
  };
}

/**
 * The key of a place on a display if it differs from `previous` (the last one saved), else
 * null: dropping the panel where it was, or the settle after a drop, saves nothing.
 */
export function newPlace(previous: string | null, displayId: string, place: PanelPlace): string | null {
  const key = `${displayId}:${place.dx}:${place.dy}`;
  return key === previous ? null : key;
}

/**
 * Keeps the capsule inside the work area, with at least `MIN_CARD_HEIGHT` free above it and room
 * for the floating buttons above that.
 */
export function clampAnchor(anchor: Anchor, workArea: Rect, width: number): Anchor {
  const half = Math.min(width, workArea.width - 2 * EDGE_GAP) / 2;
  const minX = workArea.x + EDGE_GAP + half;
  const maxX = workArea.x + workArea.width - EDGE_GAP - half;
  const minBottom = Math.min(workArea.y + EDGE_GAP + FLOAT_ROOM + CAPSULE_HEIGHT + MIN_CARD_HEIGHT, workArea.y + workArea.height - EDGE_GAP);
  const maxBottom = workArea.y + workArea.height - EDGE_GAP;
  return {
    x: Math.round(clamp(anchor.x, minX, Math.max(minX, maxX))),
    bottom: Math.round(clamp(anchor.bottom, minBottom, maxBottom)),
  };
}

/**
 * How tall the card may grow above the capsule at this anchor without it, or the buttons floating
 * above it, leaving the work area.
 */
export function cardLimit(anchor: Anchor, workArea: Rect): number {
  const room = anchor.bottom - CAPSULE_HEIGHT - EDGE_GAP - FLOAT_ROOM - workArea.y;
  return Math.max(0, Math.min(MAX_CARD_HEIGHT, Math.floor(room)));
}

/**
 * The window's size. With glass: fixed, room for the widest bar, the tallest card and the buttons
 * floating above it. Without: the panel and the room for the buttons above it.
 */
export function windowSize(glass: boolean, surface: Size): Size {
  if (!glass) return { width: surface.width, height: surface.height + FLOAT_ROOM };
  return { width: MAX_WIDTH + 2 * MARGIN, height: CAPSULE_HEIGHT + MAX_CARD_HEIGHT + 2 * MARGIN + FLOAT_ROOM };
}

/** The floating buttons' widths in points, as the page measured them; null when one isn't shown. */
export interface FloatWidths {
  draw: number | null;
  next: number | null;
}

/**
 * Where the floating buttons go for a panel at `surface` (in any space: window or screen): Draw
 * above its left end, Next above its right end, just above its top edge, so they rise with the card.
 */
export function floatRects(surface: Rect, widths: FloatWidths): { draw: Rect | null; next: Rect | null } {
  const y = surface.y - FLOAT_GAP - FLOAT_HEIGHT;
  const rect = (x: number, width: number): Rect => ({ x: Math.round(x), y, width: Math.round(width), height: FLOAT_HEIGHT });
  return {
    draw: widths.draw === null ? null : rect(surface.x + FLOAT_INSET, widths.draw),
    next: widths.next === null ? null : rect(surface.x + surface.width - FLOAT_INSET - widths.next, widths.next),
  };
}

/** The window's frame for an anchor. */
export function windowFrame(glass: boolean, anchor: Anchor, surface: Size): Rect {
  const size = windowSize(glass, surface);
  const margin = glass ? MARGIN : 0;
  return {
    x: Math.round(anchor.x - size.width / 2),
    y: Math.round(anchor.bottom + margin - size.height),
    width: size.width,
    height: size.height,
  };
}

/** The anchor of a window at `frame` (after the person dragged it). */
export function anchorOfWindow(glass: boolean, frame: Rect): Anchor {
  const margin = glass ? MARGIN : 0;
  return { x: Math.round(frame.x + frame.width / 2), bottom: Math.round(frame.y + frame.height - margin) };
}

/** The glass's rect inside the window (window points from the top left): bottom centre. */
export function surfaceInWindow(glass: boolean, surface: Size): Rect {
  const window = windowSize(glass, surface);
  const margin = glass ? MARGIN : 0;
  return {
    x: Math.round((window.width - surface.width) / 2),
    y: window.height - margin - surface.height,
    width: surface.width,
    height: surface.height,
  };
}

/** The panel's rect on screen (global points). */
export function surfaceOnScreen(anchor: Anchor, surface: Size): Rect {
  return { x: Math.round(anchor.x - surface.width / 2), y: anchor.bottom - surface.height, width: surface.width, height: surface.height };
}

/** The glass's corner radius: a full capsule, or a card's softer corners once it grows. */
export function cornerRadius(height: number): number {
  return height <= CAPSULE_HEIGHT ? CAPSULE_HEIGHT / 2 : 26;
}

/** Where the highlight is, said from the panel: for the chip under an answer. */
export interface BoxWhere {
  text: string;
  /** Degrees clockwise from straight up, for the chip's arrow; null when there's no direction. */
  angle: number | null;
}

/**
 * Says where the highlighted control is, so the person knows where to look: on the same
 * display (with an arrow from the panel towards it), under the panel, or on another display.
 */
export function boxWhere(box: Rect, panel: Rect, displays: readonly DisplayInfo[]): BoxWhere {
  const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  const boxDisplay = displayFor(box, displays);
  const panelDisplay = displayFor(panel, displays);
  if (boxDisplay && panelDisplay && boxDisplay.id !== panelDisplay.id) {
    const from = center(panelDisplay.bounds);
    const to = center(boxDisplay.bounds);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      return dx < 0 ? { text: "On your left display", angle: -90 } : { text: "On your right display", angle: 90 };
    }
    return dy < 0 ? { text: "On the display above", angle: 0 } : { text: "On the display below", angle: 180 };
  }
  if (intersects(box, panel)) return { text: "Highlighted behind this panel", angle: null };
  const from = center(panel);
  const to = center(box);
  const angle = (Math.atan2(to.x - from.x, -(to.y - from.y)) * 180) / Math.PI;
  return { text: "Highlighted on screen", angle: Math.round(angle) };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
