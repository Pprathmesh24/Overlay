import { describe, expect, it } from "vitest";
import { areaFromStroke, cropFor, elementsIn, holds, inImagePixels, MIN_STROKE, thin, type Point } from "../src/main/guide/focusArea";
import { parseStroke } from "../src/main/windows/drawWindows";
import type { CaptureElement, CaptureImage } from "../src/shared/protocol";

/** A hand-drawn loop: a circle around (cx, cy), with its end coming back near its start. */
function loop(cx: number, cy: number, r: number, turn = 0.95): Point[] {
  return Array.from({ length: 60 }, (_, i) => {
    const angle = (i / 59) * turn * 2 * Math.PI;
    return { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) };
  });
}

const element = (id: string, x: number, y: number, width = 20, height = 20): CaptureElement => ({
  id,
  role: "AXButton",
  label: id,
  frame: { x, y, width, height },
  enabled: true,
  secure: false,
});

/** A 2× screenshot of a window at (100, 50), 800 × 600 points. */
const IMAGE: CaptureImage = { jpegBase64: "", pixelWidth: 1600, pixelHeight: 1200, frame: { x: 100, y: 50, width: 800, height: 600 } };

describe("the area the person drew around", () => {
  it("turns a loop into an area: closed, with the rectangle around it", () => {
    const area = areaFromStroke(loop(400, 300, 60))!;
    expect(area.closed).toBe(true);
    expect(area.bounds.x).toBeCloseTo(340, -1);
    expect(area.bounds.width).toBeCloseTo(120, -1);
    expect(area.points.length).toBeGreaterThan(10);
  });

  it("takes a click or a slip as nothing", () => {
    expect(areaFromStroke([{ x: 10, y: 10 }])).toBeNull();
    expect(areaFromStroke([{ x: 10, y: 10 }, { x: 10 + MIN_STROKE - 1, y: 12 }])).toBeNull();
    expect(areaFromStroke([])).toBeNull();
  });

  it("counts an underline too: its rectangle, with room around it", () => {
    const area = areaFromStroke([{ x: 100, y: 200 }, { x: 160, y: 201 }, { x: 220, y: 202 }])!;
    expect(area.closed).toBe(false);
    // 2 high plus 12 each side is 26: grown to the 28-point minimum about its centre.
    expect(area.bounds).toEqual({ x: 88, y: 187, width: 144, height: 28 });
  });

  it("holds the controls inside the loop, not those just outside it in the corners of its rectangle", () => {
    const area = areaFromStroke(loop(400, 300, 60))!;
    const inside = element("centre", 390, 290);
    const corner = element("corner", 338, 238, 6, 6); // In the rectangle, outside the circle.
    const away = element("away", 700, 300);
    expect(holds(area, inside.frame)).toBe(true);
    expect(holds(area, corner.frame)).toBe(false);
    expect([...elementsIn(area, [inside, corner, away])]).toEqual(["centre"]);
  });

  it("thins a long stroke and drops points that aren't numbers", () => {
    const many = Array.from({ length: 2_000 }, (_, i) => ({ x: i * 3, y: 0 }));
    expect(thin(many)).toHaveLength(400);
    expect(thin([{ x: 0, y: 0 }, { x: Number.NaN, y: 1 }, { x: 0.5, y: 0 }, { x: 5, y: 0 }])).toEqual([{ x: 0, y: 0 }, { x: 5, y: 0 }]);
  });

  it("says where the area is in the screenshot's pixels, cut to the screenshot", () => {
    expect(inImagePixels({ x: 200, y: 150, width: 50, height: 25 }, IMAGE)).toEqual({ x: 200, y: 200, width: 100, height: 50 });
    // Half outside the window's left edge.
    expect(inImagePixels({ x: 80, y: 150, width: 40, height: 20 }, IMAGE)).toEqual({ x: 0, y: 200, width: 40, height: 40 });
    // On another display.
    expect(inImagePixels({ x: 2000, y: 150, width: 40, height: 20 }, IMAGE)).toBeNull();
  });

  it("crops the area with room around it for context", () => {
    const area = areaFromStroke(loop(400, 300, 60))!;
    const crop = cropFor(area, IMAGE)!;
    const exact = inImagePixels(area.bounds, IMAGE)!;
    expect(crop.x).toBeLessThan(exact.x);
    expect(crop.y).toBeLessThan(exact.y);
    expect(crop.width).toBeGreaterThan(exact.width);
    expect(cropFor({ ...area, bounds: { x: 5000, y: 5000, width: 10, height: 10 } }, IMAGE)).toBeNull();
  });
});

describe("a stroke from a drawing window", () => {
  it("keeps only finite points, and knows Esc", () => {
    expect(parseStroke({ type: "stroke", points: [{ x: 1, y: 2 }, { x: "3", y: 4 }, { x: Infinity, y: 1 }, null] })).toEqual({
      type: "stroke",
      points: [{ x: 1, y: 2 }],
    });
    expect(parseStroke({ type: "cancel" })).toEqual({ type: "cancel" });
    expect(parseStroke({ type: "stroke" })).toBeNull();
    expect(parseStroke("stroke")).toBeNull();
  });
});
