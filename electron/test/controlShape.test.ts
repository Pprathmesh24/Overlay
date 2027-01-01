// Ported from the Swift app's ControlShapeTests, on a drawn bitmap instead of a CGImage.
import { describe, expect, it } from "vitest";
import { shapeBounds, type Bitmap } from "../src/main/guide/controlShape";
import type { Frame } from "../src/shared/protocol";

type RGB = [number, number, number];
const BLUE: RGB = [0, 120, 214];
const WHITE: RGB = [255, 255, 255];
const WORDS: Frame = { x: 200, y: 111, width: 76, height: 17 };

/** A 600x300 picture with a dark background and the given filled rectangles (top-left origin). */
function picture(fills: Array<[Frame, RGB]>): Bitmap {
  const width = 600;
  const height = 300;
  const data = new Uint8Array(width * height * 4);
  const fill = (rect: Frame, [r, g, b]: RGB) => {
    for (let y = rect.y; y < rect.y + rect.height; y += 1) {
      for (let x = rect.x; x < rect.x + rect.width; x += 1) {
        const index = (y * width + x) * 4;
        // Stored as BGRA, as Electron's toBitmap() gives it on macOS: the order mustn't matter.
        data.set([b, g, r, 255], index);
      }
    }
  };
  fill({ x: 0, y: 0, width, height }, [31, 31, 31]);
  for (const [rect, color] of fills) fill(rect, color);
  return { width, height, data };
}

describe("shapeBounds", () => {
  it("words on a blue button expand to the button", () => {
    const shape = shapeBounds(WORDS, picture([[{ x: 100, y: 100, width: 260, height: 40 }, BLUE], [WORDS, WHITE]]));
    expect(shape).not.toBeNull();
    expect(Math.abs(shape!.x - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(shape!.x + shape!.width - 360)).toBeLessThanOrEqual(1);
    expect(Math.abs(shape!.y - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(shape!.y + shape!.height - 140)).toBeLessThanOrEqual(1);
  });

  it("plain text on the background stays the text", () => {
    expect(shapeBounds(WORDS, picture([[WORDS, WHITE]]))).toBeNull();
  });

  it("text on a large panel is not treated as a button", () => {
    expect(shapeBounds(WORDS, picture([[{ x: 20, y: 20, width: 560, height: 260 }, BLUE], [WORDS, WHITE]]))).toBeNull();
  });

  it("words in an outlined button (white inside, thin grey line) expand to the whole button", () => {
    // The Export button on 2026-12-11: boxed as its word alone, a capsule inside a square button.
    const toolbar: RGB = [246, 246, 248];
    const line: RGB = [201, 201, 206];
    const button = { x: 100, y: 100, width: 260, height: 40 };
    const bitmap = picture([
      [{ x: 0, y: 60, width: 600, height: 120 }, toolbar],
      [button, line],
      [{ x: 101, y: 101, width: 258, height: 38 }, WHITE],
      [WORDS, [29, 29, 31]],
    ]);
    expect(shapeBounds(WORDS, bitmap)).toEqual(button);
  });

  it("strokes that stop the search on each side but don't go round are not an outline", () => {
    const toolbar: RGB = [246, 246, 248];
    const stroke: RGB = [90, 90, 90];
    const bitmap = picture([
      [{ x: 0, y: 60, width: 600, height: 120 }, toolbar],
      [{ x: 100, y: 100, width: 260, height: 40 }, WHITE],
      [{ x: 100, y: 105, width: 1, height: 8 }, stroke],
      [{ x: 359, y: 105, width: 1, height: 8 }, stroke],
      [{ x: 230, y: 100, width: 16, height: 1 }, stroke],
      [{ x: 230, y: 139, width: 16, height: 1 }, stroke],
      [WORDS, [29, 29, 31]],
    ]);
    expect(shapeBounds(WORDS, bitmap)).toBeNull();
  });

  it("a list item between the window's edge, a divider and lines of text is not a button", () => {
    // "Budget 2026" in a test window's sidebar, 2026-12-11: boxed as a 259×59 button before.
    const item: Frame = { x: 120, y: 150, width: 90, height: 15 };
    const glyphs = (y: number): Array<[Frame, RGB]> =>
      [0, 1, 2, 3, 4, 5, 6].map((index): [Frame, RGB] => [{ x: 120 + index * 14, y, width: 12, height: 12 }, [60, 60, 60]]);
    const bitmap = picture([
      [{ x: 100, y: 20, width: 260, height: 260 }, WHITE], // the sidebar; the dark picture around it is the desktop
      [{ x: 359, y: 20, width: 1, height: 260 }, [220, 220, 224]], // the divider
      ...glyphs(126), // the heading above
      [item, [29, 29, 31]],
      ...glyphs(182), // the next item below
    ]);
    expect(shapeBounds(item, bitmap)).toBeNull();
  });

  it("a picture too small for its stated size is ignored", () => {
    expect(shapeBounds(WORDS, { width: 600, height: 300, data: new Uint8Array(10) })).toBeNull();
  });
});
