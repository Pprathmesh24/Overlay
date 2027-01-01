import { describe, expect, it } from "vitest";
import {
  BOX_PADDING,
  boxInWindow,
  centeredOrigin,
  displayFor,
  isUsableFrame,
  nearestDisplay,
  snapToDevicePixels,
  toLocal,
  type DisplayInfo,
} from "../src/main/geometry";

// The user's setup: a Retina MacBook (main, 2×) and a 1× ultrawide. Global points, origin at the
// main display's top-left, y down: displays left of or above the main one are negative.
const main: DisplayInfo = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, scaleFactor: 2 };
const ultrawideLeft: DisplayInfo = { id: 2, bounds: { x: -3440, y: -229, width: 3440, height: 1440 }, scaleFactor: 1 };
const ultrawideRight: DisplayInfo = { id: 3, bounds: { x: 1512, y: -458, width: 3440, height: 1440 }, scaleFactor: 1 };
const above: DisplayInfo = { id: 4, bounds: { x: -264, y: -1080, width: 1920, height: 1080 }, scaleFactor: 1 };
const below: DisplayInfo = { id: 5, bounds: { x: 0, y: 982, width: 2560, height: 1440 }, scaleFactor: 1.5 };

const pad = BOX_PADDING;

describe("boxInWindow", () => {
  it("on the main display, the box is the frame plus padding, in window points", () => {
    expect(boxInWindow({ x: 100, y: 200, width: 80, height: 30 }, main)).toEqual({
      x: 100 - pad,
      y: 200 - pad,
      width: 80 + 2 * pad,
      height: 30 + 2 * pad,
    });
  });

  it("on an ultrawide to the left (negative x, offset y), subtracts its origin", () => {
    const frame = { x: -1000, y: 300, width: 120, height: 40 };
    expect(boxInWindow(frame, ultrawideLeft)).toEqual({ x: 3440 - 1000 - pad, y: 300 + 229 - pad, width: 130, height: 50 });
    expect(boxInWindow(frame, main)).toBeNull();
  });

  it("on an ultrawide to the right, raised above the main display's top", () => {
    const frame = { x: 2000, y: -400, width: 60, height: 20 };
    expect(boxInWindow(frame, ultrawideRight)).toEqual({ x: 488 - pad, y: 58 - pad, width: 70, height: 30 });
    expect(boxInWindow(frame, main)).toBeNull();
    expect(boxInWindow(frame, ultrawideLeft)).toBeNull();
  });

  it("on a display above the main one (negative y)", () => {
    const frame = { x: 10, y: -500, width: 100, height: 50 };
    expect(boxInWindow(frame, above)).toEqual({ x: 274 - pad, y: 580 - pad, width: 110, height: 60 });
    expect(boxInWindow(frame, main)).toBeNull();
  });

  it("on a display below at 1.5×, snaps to that display's device pixels", () => {
    const frame = { x: 100.2, y: 1000.1, width: 50.3, height: 20.2 };
    const box = boxInWindow(frame, below)!;
    // Every edge lands on a whole device pixel (multiples of 1/1.5 point).
    for (const edge of [box.x, box.y, box.x + box.width, box.y + box.height]) {
      expect(Math.abs(edge * 1.5 - Math.round(edge * 1.5))).toBeLessThan(1e-9);
    }
    expect(box.x).toBeCloseTo(100.2 - pad, 0);
    expect(box.y).toBeCloseTo(1000.1 - 982 - pad, 0);
  });

  it("scale never changes where a whole-point box goes", () => {
    const frame = { x: 300, y: 400, width: 90, height: 30 };
    const at = (scaleFactor: number) => boxInWindow(frame, { ...main, scaleFactor });
    expect(at(1)).toEqual(at(2));
    expect(at(2)).toEqual(at(3));
  });

  it("a control across two displays is drawn on both; each window clips its part", () => {
    const frame = { x: -40, y: 100, width: 80, height: 30 };
    expect(boxInWindow(frame, main)).toEqual({ x: -45, y: 95, width: 90, height: 40 });
    expect(boxInWindow(frame, ultrawideLeft)).toEqual({ x: 3440 - 45, y: 100 + 229 - pad, width: 90, height: 40 });
  });

  it("uses the window's real position when the system moved it", () => {
    const frame = { x: 100, y: 200, width: 80, height: 30 };
    const window = { x: 0, y: 25, width: 1512, height: 957 }; // e.g. pushed below the menu bar
    expect(boxInWindow(frame, main, window)).toEqual({ x: 95, y: 170, width: 90, height: 40 });
  });

  it("no box for a missing or unusable frame", () => {
    expect(boxInWindow(null, main)).toBeNull();
    expect(boxInWindow({ x: 10, y: 10, width: 0, height: 20 }, main)).toBeNull();
    expect(boxInWindow({ x: Number.NaN, y: 10, width: 10, height: 20 }, main)).toBeNull();
  });

  it("a box just touching a display's edge from outside isn't drawn there", () => {
    const frame = { x: 1512 + pad, y: 100, width: 50, height: 20 }; // starts where the main display ends, plus padding
    expect(boxInWindow(frame, main)).toBeNull();
    expect(boxInWindow(frame, ultrawideRight)).not.toBeNull();
  });
});

describe("helpers", () => {
  it("toLocal subtracts the origin only", () => {
    expect(toLocal({ x: -10, y: -20, width: 5, height: 6 }, { x: -100, y: -50 })).toEqual({ x: 90, y: 30, width: 5, height: 6 });
  });

  it("snapToDevicePixels rounds edges at 1× and 2×", () => {
    expect(snapToDevicePixels({ x: 10.4, y: 10.6, width: 20.2, height: 5.5 }, 1)).toEqual({ x: 10, y: 11, width: 21, height: 5 });
    expect(snapToDevicePixels({ x: 10.3, y: 10.8, width: 20.2, height: 5.4 }, 2)).toEqual({ x: 10.5, y: 11, width: 20, height: 5 });
  });

  it("isUsableFrame needs finite numbers and a positive size", () => {
    expect(isUsableFrame({ x: 0, y: 0, width: 1, height: 1 })).toBe(true);
    expect(isUsableFrame({ x: -5, y: -5, width: 1, height: 1 })).toBe(true);
    expect(isUsableFrame({ x: 0, y: 0, width: -1, height: 1 })).toBe(false);
    expect(isUsableFrame({ x: "0", y: 0, width: 1, height: 1 })).toBe(false);
    expect(isUsableFrame(null)).toBe(false);
    expect(isUsableFrame({ x: 0, y: 0, width: Infinity, height: 1 })).toBe(false);
  });

  it("displayFor picks the display holding most of a rect, else the nearest", () => {
    const displays = [main, ultrawideLeft, ultrawideRight];
    expect(displayFor({ x: -30, y: 100, width: 100, height: 20 }, displays)?.id).toBe(1);
    expect(displayFor({ x: -80, y: 100, width: 100, height: 20 }, displays)?.id).toBe(2);
    expect(displayFor({ x: 600, y: 1100, width: 10, height: 10 }, displays)?.id).toBe(1);
  });

  it("nearestDisplay is the one containing the point", () => {
    expect(nearestDisplay({ x: -5, y: 0 }, [main, ultrawideLeft])?.id).toBe(2);
    expect(nearestDisplay({ x: 5, y: 5 }, [main, ultrawideLeft])?.id).toBe(1);
  });

  it("centeredOrigin centers a panel on any display, including negative ones", () => {
    expect(centeredOrigin(main.bounds, { width: 560, height: 210 })).toEqual({ x: 476, y: 386 });
    expect(centeredOrigin(ultrawideLeft.bounds, { width: 560, height: 210 })).toEqual({ x: -2000, y: 386 });
  });
});
