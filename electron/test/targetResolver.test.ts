// Ported from the Swift app's TargetResolverTests and TextRecognitionTests, with the same numbers.
import { describe, expect, it, vi } from "vitest";
import { globalRect, resolveTarget, type TargetDecision } from "../src/main/guide/targetResolver";
import type { CaptureElement, CaptureImage } from "../src/shared/protocol";

// Image pixels are 2x global points, offset by (100, 100).
const IMAGE: CaptureImage = { jpegBase64: "x", pixelWidth: 1600, pixelHeight: 1200, frame: { x: 100, y: 100, width: 800, height: 600 } };

const el = (id: string, role: string, label: string | null, frame: CaptureElement["frame"], containerId?: string): CaptureElement => ({
  id,
  role,
  label,
  frame,
  enabled: true,
  secure: false,
  containerId: containerId ?? null,
});
const word = (id: string, label: string, frame: CaptureElement["frame"]) => el(id, "OCRText", label, frame);
const decision = (fields: Partial<TargetDecision>): TargetDecision => ({ targetElementId: null, targetBox: null, message: "", ...fields });
const resolve = (d: TargetDecision, elements: CaptureElement[], image = IMAGE) => resolveTarget(d, { elements, image });

const SAVE = el("e1", "AXButton", "Save", { x: 110, y: 120, width: 80, height: 30 });

describe("resolveTarget", () => {
  it("prefers the element over Claude's box", () => {
    const d = decision({ targetElementId: "e1", targetBox: { x: 0, y: 0, width: 5, height: 5 } });
    expect(resolve(d, [SAVE]).target).toEqual({ kind: "element", id: "e1", frame: SAVE.frame });
  });

  it("converts a box in screenshot pixels to global points", () => {
    const d = decision({ targetBox: { x: 200, y: 100, width: 40, height: 20 } });
    expect(resolve(d, [SAVE])).toEqual({ target: { kind: "region", frame: { x: 200, y: 150, width: 20, height: 10 } }, source: "screenshot" });
  });

  it("rejects an invented id and a box outside the image", () => {
    expect(resolve(decision({ targetElementId: "e999" }), [SAVE]).target).toEqual({ kind: "none" });
    expect(resolve(decision({ targetBox: { x: 5000, y: 5000, width: 10, height: 10 } }), [SAVE]).target).toEqual({ kind: "none" });
  });

  it("an invented id with a box keeps the box as an estimate", () => {
    const d = decision({ targetElementId: "e999", targetBox: { x: 200, y: 100, width: 40, height: 20 } });
    expect(resolve(d, [SAVE]).source).toBe("screenshot");
  });

  it("words on a button are boxed as the whole button, but words in a large row stay the words", () => {
    const button = el("b", "AXButton", "Open Folder", { x: 300, y: 300, width: 260, height: 40 });
    const wordsFrame = { x: 400, y: 311, width: 76, height: 17 };
    const words = el("w", "AXStaticText", "Open Folder", wordsFrame, "b");
    const row = el("r", "AXRow", null, { x: 0, y: 290, width: 3000, height: 60 });
    const d = decision({ targetElementId: "w", message: "Click Open Folder" });
    expect(resolve(d, [row, button, words]).target).toEqual({ kind: "element", id: "b", frame: button.frame });
    const inRow = el("w", "AXStaticText", "Open Folder", wordsFrame, "r");
    expect(resolve(d, [row, inRow]).target).toEqual({ kind: "element", id: "w", frame: wordsFrame });
  });

  it("a control that only lies under the words is not their button", () => {
    // PictoBlox: the Connect menu's "Serial" sits over a tab of the page behind the menu.
    const tabBehind = el("tab", "AXRadioButton", "Sounds", { x: 316, y: 179, width: 109, height: 36 });
    const serial = el("s", "AXStaticText", "Serial", { x: 357, y: 181, width: 34, height: 15 });
    const resolved = resolve(decision({ targetElementId: "s", message: "Click Serial" }), [tabBehind, serial]);
    expect(resolved.target).not.toEqual({ kind: "element", id: "tab", frame: tabBehind.frame });
  });

  it("words the app lists without their button are widened to the button drawn around them", () => {
    const words = el("w", "AXStaticText", "Open Folder", { x: 200, y: 160, width: 40, height: 10 });
    const seen: Array<{ x: number; y: number; width: number; height: number }> = [];
    const resolved = resolveTarget(decision({ targetElementId: "w" }), {
      elements: [words],
      image: IMAGE,
      shapeAround: (pixels) => {
        seen.push(pixels);
        return { x: 180, y: 110, width: 140, height: 40 };
      },
    });
    expect(seen).toEqual([{ x: 200, y: 120, width: 80, height: 20 }]); // asked in image pixels
    expect(resolved).toEqual({ target: { kind: "region", frame: { x: 190, y: 155, width: 70, height: 20 } }, source: "shape" });
    // No shape found: the words themselves.
    const plain = resolveTarget(decision({ targetElementId: "w" }), { elements: [words], image: IMAGE, shapeAround: () => null });
    expect(plain.source).toBe("tree");
  });

  it("words read from the screenshot are widened to the button drawn around them", () => {
    const exportWord = word("t3", "Export", { x: 200, y: 160, width: 40, height: 10 });
    const shapeAround = () => ({ x: 380, y: 300, width: 120, height: 40 }); // image pixels
    const named = resolveTarget(decision({ targetElementId: "t3", message: "Click Export." }), { elements: [exportWord], image: IMAGE, shapeAround });
    expect(named).toEqual({ target: { kind: "region", frame: { x: 290, y: 250, width: 60, height: 20 } }, source: "shape" });
    // Claude's word-sized estimate snaps to the word, then widens to its button.
    const box = { x: 190, y: 110, width: 100, height: 40 }; // around the word (200,120,80,20 in pixels)
    const snapped = resolveTarget(decision({ message: "Click Export.", targetBox: box }), { elements: [exportWord], image: IMAGE, shapeAround });
    expect(snapped.source).toBe("shape");
    // An area named by the word isn't shrunk to a button.
    const asked = vi.fn(shapeAround);
    const areaBox = { x: 300, y: 100, width: 600, height: 400 };
    const region = resolveTarget(decision({ message: "Export holds the file tools.", targetBox: areaBox }), { elements: [exportWord], image: IMAGE, shapeAround: asked });
    expect(region.source).toBe("snapped");
    expect(asked).not.toHaveBeenCalled();
  });

  it("recognized text is tracked as a region", () => {
    const create = word("t0", "CREATE", { x: 120, y: 130, width: 50, height: 14 });
    expect(resolve(decision({ targetElementId: "t0", message: "Click Create." }), [create])).toEqual({
      target: { kind: "region", frame: create.frame },
      source: "ocr",
    });
  });

  it("a word-sized box snaps to the named word, not its neighbor", () => {
    const create = word("t0", "CREATE", { x: 105, y: 102, width: 50, height: 14 });
    const modify = word("t1", "MODIFY", { x: 190, y: 102, width: 50, height: 14 });
    const d = decision({ message: "Click Modify.", targetBox: { x: 170, y: 0, width: 130, height: 40 } });
    expect(resolve(d, [create, modify])).toEqual({ target: { kind: "region", frame: modify.frame }, source: "snapped" });
  });

  it("a misplaced group box moves down to contain its label", () => {
    const label = word("t0", "CONFIGURE", { x: 300, y: 180, width: 70, height: 12 });
    const d = decision({ message: "CONFIGURE makes versions of a design.", targetBox: { x: 380, y: 20, width: 200, height: 100 } });
    expect(resolve(d, [label])).toEqual({ target: { kind: "region", frame: { x: 290, y: 146, width: 100, height: 50 } }, source: "snapped" });
  });

  it("an anchored area keeps the whole group, not just the word", () => {
    const label = word("t0", "CONSTRUCT", { x: 500, y: 180, width: 80, height: 12 });
    const d = decision({ targetElementId: "t0", message: "CONSTRUCT makes helper geometry.", targetBox: { x: 760, y: 40, width: 240, height: 160 } });
    expect(resolve(d, [label])).toEqual({ target: { kind: "region", frame: { x: 480, y: 120, width: 120, height: 80 } }, source: "anchored" });
  });

  it("a one-icon section is widened to its title, not shrunk to it", () => {
    const label = word("t0", "CONSTRUCT", { x: 500, y: 180, width: 80, height: 12 });
    const d = decision({ targetElementId: "t0", message: "CONSTRUCT makes helper geometry.", targetBox: { x: 840, y: 120, width: 80, height: 160 } });
    expect(resolve(d, [label])).toEqual({ target: { kind: "region", frame: { x: 496, y: 160, width: 88, height: 80 } }, source: "anchored" });
  });

  it("a panel isn't dragged onto a window title outside it (Antigravity, 2026-12-01)", () => {
    const ultrawide: CaptureImage = { jpegBase64: "x", pixelWidth: 2576, pixelHeight: 1078, frame: { x: 0, y: 0, width: 3440, height: 1440 } };
    const title = el("e14", "AXStaticText", "Overlay — Overlay-builder (2)", { x: 1583, y: 17, width: 290, height: 25 });
    const panel = { x: 56, y: 44, width: 1236, height: 980 };
    const d = decision({ targetElementId: "e14", message: "Two chat panels sit side by side.", targetBox: panel });
    const resolved = resolve(d, [title], ultrawide);
    expect(resolved.source).toBe("screenshot");
    expect(resolved.target).toEqual({ kind: "region", frame: globalRect(panel, ultrawide) });
  });

  it("a panel whose title is on its edge is still corrected", () => {
    const title = word("t0", "Inspector", { x: 320, y: 292, width: 80, height: 14 });
    const d = decision({ targetElementId: "t0", message: "The Inspector shows details.", targetBox: { x: 400, y: 400, width: 800, height: 600 } });
    expect(resolve(d, [title])).toEqual({ target: { kind: "region", frame: { x: 300, y: 288, width: 400, height: 300 } }, source: "anchored" });
  });

  it("far from its anchor, the estimate is dropped for the anchor", () => {
    const anchor = word("t0", "INSERT", { x: 700, y: 600, width: 40, height: 12 });
    const d = decision({ targetElementId: "t0", message: "INSERT adds files.", targetBox: { x: 0, y: 0, width: 100, height: 60 } });
    expect(resolve(d, [anchor]).target).toEqual({ kind: "region", frame: anchor.frame });
  });

  it("a box without matching text stays an estimate", () => {
    const d = decision({ message: "Click the gear icon.", targetBox: { x: 200, y: 100, width: 40, height: 20 } });
    expect(resolve(d, [SAVE]).source).toBe("screenshot");
  });

  it("a box partly outside the image is clipped to it", () => {
    expect(globalRect({ x: -20, y: 1180, width: 60, height: 100 }, IMAGE)).toEqual({ x: 100, y: 690, width: 20, height: 10 });
  });
});
