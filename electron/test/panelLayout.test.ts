import { describe, expect, it } from "vitest";
import {
  anchorFor,
  anchorOfWindow,
  BOTTOM_GAP,
  boxWhere,
  CAPSULE_HEIGHT,
  cardLimit,
  clampAnchor,
  clampWidth,
  cornerRadius,
  DEFAULT_WIDTH,
  FLOAT_GAP,
  FLOAT_HEIGHT,
  FLOAT_INSET,
  FLOAT_ROOM,
  floatRects,
  MARGIN,
  MAX_CARD_HEIGHT,
  MAX_WIDTH,
  MIN_CARD_HEIGHT,
  MIN_WIDTH,
  newPlace,
  placeFor,
  surfaceInWindow,
  surfaceOnScreen,
  windowFrame,
} from "../src/main/panelLayout";

// The ultrawide (3440 × 1440 at 1×) with the Dock at the bottom, and a laptop to its left.
const ULTRAWIDE = { x: 0, y: 25, width: 3440, height: 1340 };
const LAPTOP = { x: -1512, y: 0, width: 1512, height: 944 };
const displays = [
  { id: 1, bounds: { x: 0, y: 0, width: 3440, height: 1440 }, scaleFactor: 1 },
  { id: 2, bounds: { x: -1512, y: 0, width: 1512, height: 982 }, scaleFactor: 2 },
];

describe("panel layout", () => {
  it("starts at the bottom centre of the work area, just above the Dock, at Spotlight's size", () => {
    const anchor = anchorFor(ULTRAWIDE, undefined, DEFAULT_WIDTH);
    expect(anchor).toEqual({ x: 1720, bottom: 25 + 1340 - BOTTOM_GAP });
    expect(surfaceOnScreen(anchor, { width: DEFAULT_WIDTH, height: CAPSULE_HEIGHT })).toEqual({
      x: 1400,
      y: 1341 - 56,
      width: 640,
      height: 56,
    });
  });

  it("remembers a place relative to the work area, so it lands the same way on the same display", () => {
    const moved = { x: 1000, bottom: 900 };
    const place = placeFor(moved, ULTRAWIDE);
    expect(place).toEqual({ dx: -720, dy: 465 });
    expect(anchorFor(ULTRAWIDE, place, DEFAULT_WIDTH)).toEqual(moved);
  });

  it("keeps the capsule inside the work area with room for a card and the floating buttons above it", () => {
    // Dragged off the left edge and up to the menu bar.
    expect(clampAnchor({ x: -500, bottom: 10 }, ULTRAWIDE, 640)).toEqual({ x: 8 + 320, bottom: 25 + 8 + FLOAT_ROOM + CAPSULE_HEIGHT + MIN_CARD_HEIGHT });
    // Below the bottom of the work area.
    expect(clampAnchor({ x: 1720, bottom: 5000 }, ULTRAWIDE, 640).bottom).toBe(25 + 1340 - 8);
    // A place remembered on a bigger display still lands on a smaller one.
    const anchor = anchorFor(LAPTOP, { dx: 2000, dy: 1200 }, 640);
    expect(anchor.x + 320).toBeLessThanOrEqual(LAPTOP.x + LAPTOP.width);
    expect(anchor.bottom).toBeGreaterThanOrEqual(LAPTOP.y + CAPSULE_HEIGHT + MIN_CARD_HEIGHT);
  });

  it("lets the card grow only as far as the room above the capsule, leaving room for the floating buttons", () => {
    expect(cardLimit({ x: 0, bottom: 1341 }, ULTRAWIDE)).toBe(MAX_CARD_HEIGHT);
    expect(cardLimit({ x: 0, bottom: 25 + 8 + FLOAT_ROOM + CAPSULE_HEIGHT + 200 }, ULTRAWIDE)).toBe(200);
  });

  it("keeps widths whole, even and between the limits", () => {
    expect(clampWidth(641)).toBe(642);
    expect(clampWidth(100)).toBe(MIN_WIDTH);
    expect(clampWidth(5000)).toBe(MAX_WIDTH);
    expect(clampWidth(Number.NaN)).toBe(DEFAULT_WIDTH);
  });

  it("with glass, keeps one window around the widest bar and tallest card, the glass at its bottom centre", () => {
    const anchor = { x: 1720, bottom: 1317 };
    const capsule = windowFrame(true, anchor, { width: 640, height: CAPSULE_HEIGHT });
    const card = windowFrame(true, anchor, { width: 640, height: 300 });
    // The window doesn't change while the card grows: only the glass inside it.
    expect(card).toEqual(capsule);
    expect(capsule.width).toBe(MAX_WIDTH + 2 * MARGIN);
    expect(capsule.height).toBe(CAPSULE_HEIGHT + MAX_CARD_HEIGHT + 2 * MARGIN + FLOAT_ROOM);
    const glass = surfaceInWindow(true, { width: 640, height: 300 });
    expect(glass).toEqual({ x: (capsule.width - 640) / 2, y: capsule.height - MARGIN - 300, width: 640, height: 300 });
    // Its place on screen is the panel's.
    expect({ ...glass, x: glass.x + capsule.x, y: glass.y + capsule.y }).toEqual(surfaceOnScreen(anchor, { width: 640, height: 300 }));
    expect(anchorOfWindow(true, capsule)).toEqual(anchor);
  });

  it("without glass, the window is the panel (with room for the floating buttons) and grows upward from the same bottom edge", () => {
    const anchor = { x: 1720, bottom: 1317 };
    expect(windowFrame(false, anchor, { width: 640, height: 56 })).toEqual({ x: 1400, y: 1261 - FLOAT_ROOM, width: 640, height: 56 + FLOAT_ROOM });
    expect(windowFrame(false, anchor, { width: 640, height: 200 })).toEqual({ x: 1400, y: 1117 - FLOAT_ROOM, width: 640, height: 200 + FLOAT_ROOM });
    expect(anchorOfWindow(false, { x: 1400, y: 1117 - FLOAT_ROOM, width: 640, height: 200 + FLOAT_ROOM })).toEqual(anchor);
    expect(surfaceInWindow(false, { width: 640, height: 200 })).toEqual({ x: 0, y: FLOAT_ROOM, width: 640, height: 200 });
  });

  it("floats Draw above the panel's left end and Next above its right end, rising with the card", () => {
    const surface = { x: 100, y: 500, width: 640, height: 56 };
    const { draw, next } = floatRects(surface, { draw: 80, next: 96 });
    expect(draw).toEqual({ x: 100 + FLOAT_INSET, y: 500 - FLOAT_GAP - FLOAT_HEIGHT, width: 80, height: FLOAT_HEIGHT });
    expect(next).toEqual({ x: 100 + 640 - FLOAT_INSET - 96, y: 500 - FLOAT_GAP - FLOAT_HEIGHT, width: 96, height: FLOAT_HEIGHT });
    const taller = floatRects({ ...surface, y: 300, height: 256 }, { draw: 80, next: null });
    expect(taller.draw?.y).toBe(300 - FLOAT_GAP - FLOAT_HEIGHT);
    expect(taller.next).toBeNull();
  });

  it("is a full capsule at its own height, a card with softer corners once it grows", () => {
    expect(cornerRadius(CAPSULE_HEIGHT)).toBe(28);
    expect(cornerRadius(200)).toBe(26);
  });

  it("saves a place once: the settle after a drop, or a drop where it was, saves nothing", () => {
    const first = newPlace(null, "1", { dx: 374, dy: 32 });
    expect(first).not.toBeNull();
    expect(newPlace(first, "1", { dx: 374, dy: 32 })).toBeNull();
    expect(newPlace(first, "1", { dx: 303, dy: 36 })).not.toBeNull();
    expect(newPlace(first, "2", { dx: 374, dy: 32 })).not.toBeNull();
  });
});

describe("where the highlight is", () => {
  const panel = { x: 1400, y: 1261, width: 640, height: 56 };

  it("points from the panel to a control on the same display", () => {
    expect(boxWhere({ x: 3300, y: 40, width: 40, height: 20 }, panel, displays)).toEqual({ text: "Highlighted on screen", angle: 52 });
    expect(boxWhere({ x: 1700, y: 100, width: 40, height: 20 }, panel, displays).angle).toBe(0);
    expect(boxWhere({ x: 100, y: 1280, width: 40, height: 20 }, panel, displays).angle).toBe(-90);
  });

  it("says when the control is behind the panel", () => {
    expect(boxWhere({ x: 1500, y: 1270, width: 40, height: 20 }, panel, displays)).toEqual({ text: "Highlighted behind this panel", angle: null });
  });

  it("names the other display when the control is there", () => {
    expect(boxWhere({ x: -800, y: 300, width: 60, height: 24 }, panel, displays)).toEqual({ text: "On your left display", angle: -90 });
    const onLaptop = { x: -1200, y: 700, width: 640, height: 56 };
    expect(boxWhere({ x: 2000, y: 300, width: 60, height: 24 }, onLaptop, displays)).toEqual({ text: "On your right display", angle: 90 });
  });
});
