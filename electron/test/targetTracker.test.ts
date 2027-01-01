// Ported from the Swift app's TargetTrackingTests. Re-reading words after a resize and placing
// again after a scroll are in scrollFollow.test.ts.
import { describe, expect, it } from "vitest";
import { TargetTracker } from "../src/main/guide/targetTracker";
import type { CaptureElement, Frame } from "../src/shared/protocol";

const WINDOW: Frame = { x: 100, y: 100, width: 800, height: 600 };
const SECTION: Frame = { x: 300, y: 120, width: 120, height: 60 };
const moved = (frame: Frame, dx: number, dy: number): Frame => ({ ...frame, x: frame.x + dx, y: frame.y + dy });
const el = (id: string, role: string, label: string, frame: Frame): CaptureElement => ({ id, role, label, frame, enabled: true, secure: false });
const explain = (message: string, id: string | null = null) => ({ targetElementId: id, message });
const page = (elements: CaptureElement[], windowFrame: Frame | null = WINDOW) => ({ elements, windowFrame });

describe("TargetTracker", () => {
  it("a control follows its live frame; while it's being rebuilt it stays put, moved with the window", () => {
    const tracker = new TargetTracker({ kind: "element", id: "b", frame: SECTION }, explain("Save"), page([]));
    expect(tracker.liveElementId).toBe("b");
    const live = { x: 500, y: 400, width: 90, height: 30 };
    // Not read yet and the app is rebuilding its tree: where it was measured, moved with the window.
    expect(tracker.frame(moved(WINDOW, 10, 0), null, 0)).toEqual(moved(SECTION, 10, 0));
    expect(tracker.frame(WINDOW, live, 100)).toEqual(live);
    // Unreadable for a moment after it moved: it stays where it was last seen, no jump back.
    expect(tracker.frame(WINDOW, null, 200)).toEqual(live);
    // After a resize the old position may be wrong, so nothing is shown until it can be read.
    expect(tracker.frame({ ...WINDOW, width: 700 }, null, 300)).toBeNull();
    expect(tracker.frame(null, null, 400)).toBeNull();
    expect(tracker.frame(WINDOW, live, 500)).toEqual(live);
  });

  it("a control that stays unreadable hides instead of staying behind, and shows again when found", () => {
    for (const target of [{ kind: "element", id: "b", frame: SECTION } as const, { kind: "region", frame: SECTION } as const]) {
      const anchor = el("b", "AXButton", "fill", { x: 310, y: 130, width: 100, height: 40 });
      const tracker = new TargetTracker(target, explain("Drag fill"), page([anchor]));
      expect(tracker.liveElementId).toBe("b");
      expect(tracker.frame(WINDOW, null, 0)).not.toBeNull();
      expect(tracker.frame(WINDOW, null, 900)).not.toBeNull();
      expect(tracker.frame(WINDOW, null, 1_100)).toBeNull();
      // Found again (the helper's refind succeeded): shown at once, and the wait starts over.
      expect(tracker.frame(WINDOW, anchor.frame, 2_000)).not.toBeNull();
      expect(tracker.frame(WINDOW, null, 2_500)).not.toBeNull();
    }
  });

  it("an area follows the control inside it when the app rearranges", () => {
    const title = el("t", "AXMenuButton", "MODIFY", { x: 330, y: 160, width: 60, height: 16 });
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("MODIFY changes shapes."), page([title]));
    expect(tracker.liveElementId).toBe("t");
    // A resize moved the section 200 points left, independently of the window.
    expect(tracker.frame({ ...WINDOW, x: 150, width: 700 }, moved(title.frame, -200, 0), 0)).toEqual(moved(SECTION, -200, 0));
  });

  it("an area with nothing to follow moves with the window and hides after a resize", () => {
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("This area holds tools."), page([]));
    expect(tracker.plan).toEqual({ kind: "window" });
    expect(tracker.needsWindow(null)).toBe(true);
    expect(tracker.frame(moved(WINDOW, 40, 25), null, 0)).toEqual(moved(SECTION, 40, 25));
    expect(tracker.frame({ ...WINDOW, width: 700 }, null, 0)).toBeNull();
    expect(tracker.frame(null, null, 0)).toBeNull(); // window closed, or the app in the background
  });

  it("an area named by a word read on screen follows the window", () => {
    const word = el("o", "OCRText", "CONFIGURE ▾", { x: 320, y: 160, width: 70, height: 14 });
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("CONFIGURE sets up parameters."), page([word]));
    expect(tracker.plan).toEqual({ kind: "word", text: "CONFIGURE ▾", offset: { x: -20, y: -40, width: 120, height: 60 } });
    expect(tracker.liveElementId).toBeNull();
    expect(tracker.frame(moved(WINDOW, 10, 0), null, 0)).toEqual(moved(SECTION, 10, 0));
    expect(tracker.frame({ ...WINDOW, width: 600 }, null, 0)).toBeNull();
  });

  it("anchors elsewhere on screen are never used", () => {
    const farTitle = el("f", "AXButton", "MODIFY", { x: 800, y: 600, width: 60, height: 16 });
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("MODIFY changes shapes.", "f"), page([farTitle]));
    expect(tracker.plan).toEqual({ kind: "window" });
  });

  it("a live control beats a word read on screen, and labels match whole words in any script", () => {
    const ocr = el("o", "OCRText", "Größe", { x: 305, y: 125, width: 40, height: 12 });
    const button = el("b", "AXButton", "Größe", { x: 380, y: 160, width: 30, height: 12 });
    const part = el("p", "AXButton", "röß", { x: 300, y: 130, width: 20, height: 12 });
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("Größe ändert die Schrift."), page([ocr, part, button]));
    expect(tracker.plan).toMatchObject({ kind: "anchored", anchorId: "b" });
  });

  it("without the window frame from the capture, an area stays where it was measured", () => {
    const tracker = new TargetTracker({ kind: "region", frame: SECTION }, explain("This area."), page([], null));
    expect(tracker.frame(null, null, 0)).toEqual(SECTION);
  });
});
