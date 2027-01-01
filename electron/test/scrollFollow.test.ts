// Ported from the Swift app's ScrollFollowTests and TargetTrackingTests (resize and scroll parts):
// keeping the box right while the person scrolls or resizes the window.
import { describe, expect, it } from "vitest";
import { ScrollWatch, liveCheck, measuredShift, pick, scrollChange, visiblePart, NO_SCROLL, type ScreenWord, type ScrollTotals } from "../src/main/guide/scrollFollow";
import { TargetTracker, type WordReference } from "../src/main/guide/targetTracker";
import type { CaptureElement, Frame } from "../src/shared/protocol";

const WINDOW: Frame = { x: 100, y: 100, width: 800, height: 600 };
const SECTION: Frame = { x: 300, y: 120, width: 120, height: 60 };
const moved = (frame: Frame, dx: number, dy: number): Frame => ({ ...frame, x: frame.x + dx, y: frame.y + dy });
const ocr = (label: string, frame: Frame): CaptureElement => ({ id: "o", role: "OCRText", label, frame, enabled: true, secure: false });
const explain = (message: string) => ({ targetElementId: null, message });
const page = (elements: CaptureElement[]) => ({ elements, windowFrame: WINDOW });
const region = (elements: CaptureElement[], message: string) => new TargetTracker({ kind: "region", frame: SECTION }, explain(message), page(elements));

const totals = (patch: Partial<ScrollTotals>): ScrollTotals => ({ ...NO_SCROLL, ...patch });
const scrolled = (dy: number, precise = true, events = 5) =>
  scrollChange(NO_SCROLL, totals({ events, impreciseEvents: precise ? 0 : events, dy: precise ? dy : 0 }));
const words = (labels: Array<[string, number]>, dy = 0): ScreenWord[] =>
  labels.map(([text, y]) => ({ text, frame: { x: 320, y: y + dy, width: 60, height: 14 } }));
/** Rows of a sheet around the box, each label once. */
const ROWS: Array<[string, number]> = [["Revenue", 100], ["EBIT", 180], ["Taxes", 200], ["Cash", 220], ["Debt", 240]];
const NET_INCOME = ocr("Net income", { x: 320, y: 160, width: 60, height: 14 });

describe("ScrollWatch", () => {
  it("the box comes back only after scrolling has been quiet", () => {
    const watch = new ScrollWatch(NO_SCROLL);
    expect(watch.update(NO_SCROLL, 0)).toEqual({ kind: "idle" });
    expect(watch.update(totals({ events: 3, dy: -30, msSinceLast: 50 }), 50)).toEqual({ kind: "scrolling" });
    // The fingers lifted, but momentum kept scrolling until 100 ms ago.
    expect(watch.update(totals({ events: 4, dy: -30, msSinceLast: 100 }), 250)).toEqual({ kind: "scrolling" });
    const settled = watch.update(totals({ events: 4, dy: -30, msSinceLast: 210 }), 360);
    expect(settled.kind).toBe("settled");
    if (settled.kind === "settled") expect(settled.change.events).toBe(4);
    expect(watch.update(totals({ events: 4, dy: -30, msSinceLast: 250 }), 400)).toEqual({ kind: "idle" }); // placed once
  });

  it("a typing step ignores scrolling keys", () => {
    const watch = new ScrollWatch(NO_SCROLL, true);
    const pageDown = totals({ events: 1, keyEvents: 1, impreciseEvents: 1, msSinceLast: 0 });
    expect(watch.hasScrolled(pageDown)).toBe(false);
    expect(watch.update(pageDown, 0)).toEqual({ kind: "idle" });
    expect(watch.update({ ...pageDown, events: 2, dy: -20 }, 0)).toEqual({ kind: "scrolling" });
  });

  it("later scrolls count from where the box was placed again", () => {
    const watch = new ScrollWatch(NO_SCROLL);
    const after = totals({ events: 5, dy: -40, msSinceLast: 500 });
    expect(watch.update(after, 1_000).kind).toBe("settled");
    watch.rebase(after);
    expect(watch.hasScrolled(after)).toBe(false);
    expect(watch.hasScrolled({ ...after, events: 6 })).toBe(true);
  });
});

describe("finding a word again after a scroll", () => {
  it("a measured shift beats a wrong distance in a sheet that snaps to rows", () => {
    // The sheet moved 40 points (two rows) though the trackpad said 33, and another "Net income"
    // a row below now sits near where 33 would put it.
    const after = [
      ...words(ROWS, -40),
      { text: "Net income", frame: { x: 320, y: 120, width: 60, height: 14 } },
      { text: "Net income", frame: { x: 320, y: 140, width: 60, height: 14 } },
    ];
    const guessing = region([NET_INCOME], "Net income is the profit.");
    const guess = guessing.place(scrolled(-33), null, after, WINDOW);
    expect([guess.result, guess.signal]).toEqual(["ambiguous", "delta"]);
    expect(guessing.frame(WINDOW, null, 0)).toBeNull();

    const measuring = region([NET_INCOME], "Net income is the profit.");
    const reference: WordReference = { words: [...words(ROWS), ...words([["Net income", 160]])], window: WINDOW };
    const placed = measuring.place(scrolled(-33), reference, after, WINDOW);
    expect(placed).toEqual({ result: "refound", signal: "measured", error: 0 });
    expect(measuring.frame(WINDOW, null, 0)).toEqual(moved(SECTION, 0, -40));
  });

  it("too few agreeing words fall back to the scroll distance, or stay hidden", () => {
    const reference: WordReference = { words: words(ROWS.slice(0, 2)), window: WINDOW };
    const after = [...words(ROWS.slice(0, 2), -30), ...words([["Net income", 130]])];
    const precise = region([NET_INCOME], "Net income is the profit.");
    const byDelta = precise.place(scrolled(-30), reference, after, WINDOW);
    expect([byDelta.result, byDelta.signal]).toEqual(["refound", "delta"]);

    const wheel = region([NET_INCOME], "Net income is the profit.");
    const byNothing = wheel.place(scrolled(0, false), reference, after, WINDOW);
    expect([byNothing.result, byNothing.signal]).toEqual(["notfound", "none"]);
    expect(wheel.scrolledAway).toBe(true);
  });

  it("the second match must be twice as far away", () => {
    const best = { x: 100, y: 108, width: 40, height: 14 };
    expect(pick([best, { ...best, y: 112 }], { x: 100, y: 100 }, 30)).toEqual({ kind: "ambiguous" });
    expect(pick([best, { ...best, y: 124 }], { x: 100, y: 100 }, 30)).toEqual({ kind: "accepted", frame: best, error: 8 });
    expect(pick([{ ...best, y: 140 }], { x: 100, y: 100 }, 30)).toEqual({ kind: "notFound" });
  });

  it("a frozen header elsewhere doesn't skew the measured shift", () => {
    const header = [1, 2, 3, 4, 5, 6].map((n) => ({ text: `Header ${n}`, frame: { x: 100 + n * 90, y: 600, width: 60, height: 14 } }));
    expect(measuredShift([...words(ROWS), ...header], [...words(ROWS, -40), ...header], SECTION)).toEqual({ dx: 0, dy: -40 });
    expect(measuredShift(words(ROWS.slice(0, 2)), words(ROWS.slice(0, 2), -40), SECTION)).toBeNull();
  });

  it("only a majority of nearby words decides the shift", () => {
    const frozen = [0, 1, 2, 3].map((n) => ({ text: `Label ${n}`, frame: { x: 240, y: 110 + n * 20, width: 40, height: 14 } }));
    expect(measuredShift([...frozen, ...words(ROWS)], [...frozen, ...words(ROWS, -40)], SECTION)).toEqual({ dx: 0, dy: -40 });
    const moreFrozen = [...frozen, { text: "Label 4", frame: { x: 240, y: 190, width: 40, height: 14 } }];
    const shift = measuredShift([...moreFrozen, ...words(ROWS.slice(0, 3))], [...moreFrozen, ...words(ROWS.slice(0, 3), -40)], SECTION);
    expect(shift === null || (shift.dx === 0 && shift.dy === 0)).toBe(true);
  });

  it("words far from the box are not used", () => {
    const far = [0, 1, 2, 3, 4].map((n) => ({ text: `Far ${n}`, frame: { x: 800, y: 600 + n * 20, width: 40, height: 14 } }));
    expect(measuredShift(far, far, SECTION)).toBeNull();
  });
});

describe("a box placed from the screenshot, after a scroll", () => {
  it("a long scroll that left only still toolbar words keeps the box hidden", () => {
    const toolbar = ["Wrap", "Merge", "Format", "Insert"].map((text, index) => ({ text, frame: { x: 300 + index * 70, y: 104, width: 50, height: 14 } }));
    const reference: WordReference = { words: [...toolbar, ...words(ROWS)], window: WINDOW };
    expect(measuredShift(reference.words, toolbar, SECTION)).toEqual({ dx: 0, dy: 0 });
    const tracker = region([], "This area holds totals.");
    const placed = tracker.place(scrolled(-600), reference, toolbar, WINDOW);
    expect([placed.result, placed.signal]).toEqual(["notfound", "delta"]);
    expect(tracker.frame(WINDOW, null, 0)).toBeNull();
  });

  it("an estimate moves only by a measured shift, and comes back when the scroll returns", () => {
    const measured = region([], "This area holds totals.");
    const reference: WordReference = { words: words(ROWS), window: WINDOW };
    expect(measured.place(scrolled(-33), reference, words(ROWS, -40), WINDOW).result).toBe("moved");
    expect(measured.frame(WINDOW, null, 0)).toEqual(moved(SECTION, 0, -40));

    // A scroll distance alone isn't trusted: the sheet may snap, or have hit its end.
    const guessed = region([], "This area holds totals.");
    expect(guessed.place(scrolled(-80), null, [], WINDOW).result).toBe("notfound");
    expect(guessed.frame(WINDOW, null, 0)).toBeNull();
    expect(guessed.place(scrolled(1), null, [], WINDOW).result).toBe("back");
    expect(guessed.frame(WINDOW, null, 0)).toEqual(SECTION);
  });

  it("a followed control needs nothing placed", () => {
    const tracker = new TargetTracker({ kind: "element", id: "b", frame: SECTION }, explain("Save"), page([]));
    expect(tracker.needsWordsAfterScroll).toBe(false);
    expect(tracker.place(scrolled(-40), null, [], WINDOW).result).toBe("live");
  });
});

describe("checking a followed control after a scroll", () => {
  it("trusts a control that moved with the content, or any control when the content around the box stayed put", () => {
    expect(liveCheck({ dx: 0, dy: -120 }, { dx: 0, dy: -118 }, scrolled(-120))).toBe("agrees");
    // The scroll was in another pane: the words around the box didn't move.
    expect(liveCheck({ dx: 0, dy: 0 }, { dx: 0, dy: 0 }, scrolled(-300))).toBe("agrees");
    expect(liveCheck({ dx: 0, dy: 2 }, { dx: 0, dy: 40 }, scrolled(-300))).toBe("agrees");
  });

  it("calls a control stale when the content moved and its reported position didn't follow", () => {
    // A block-based editor in Comet: the block scrolled up, the browser still said it was where it was.
    expect(liveCheck({ dx: 0, dy: -150 }, { dx: 0, dy: 0 }, scrolled(-150))).toBe("stale");
    // Moved, but nowhere near as far as the content.
    expect(liveCheck({ dx: 0, dy: -400 }, { dx: 0, dy: -100 }, scrolled(-400))).toBe("stale");
  });

  it("can't confirm a control that didn't move after a long precise scroll when nothing could be measured", () => {
    expect(liveCheck(null, { dx: 0, dy: 0 }, scrolled(-600))).toBe("unconfirmed");
    // Short or imprecise scrolls, or a control that moved, are trusted as before.
    expect(liveCheck(null, { dx: 0, dy: 0 }, scrolled(-30))).toBe("agrees");
    expect(liveCheck(null, { dx: 0, dy: 0 }, scrolled(-600, false))).toBe("agrees");
    expect(liveCheck(null, { dx: 0, dy: -590 }, scrolled(-600))).toBe("agrees");
    expect(liveCheck({ dx: 0, dy: -150 }, null, scrolled(-150))).toBe("agrees");
  });

  it("a control's box stays hidden after a scroll it didn't follow, and comes back when the scroll returns", () => {
    const block = { x: 320, y: 160, width: 60, height: 14 };
    const tracker = new TargetTracker({ kind: "element", id: "b", frame: block }, explain("Drag the block"), page([]));
    expect(tracker.frame(WINDOW, block, 0)).toEqual(block);
    const reference: WordReference = { words: words(ROWS), window: WINDOW, live: block };
    expect(tracker.checkLive(scrolled(-100), reference, words(ROWS, -100), block)).toEqual({ result: "stale", signal: "measured" });
    expect(tracker.scrolledAway).toBe(true);
    expect(tracker.frame(WINDOW, block, 100)).toBeNull();
    expect(tracker.checkLive(scrolled(0), reference, words(ROWS), block)).toEqual({ result: "live", signal: "measured" });
    expect(tracker.frame(WINDOW, block, 200)).toEqual(block);
  });
});

describe("a followed control in a scroll area", () => {
  it("is cut to its scroll area, or hidden when mostly out of view", () => {
    const area = { x: 100, y: 100, width: 800, height: 500 };
    expect(visiblePart({ x: 300, y: 580, width: 100, height: 40 }, area)).toEqual({ x: 300, y: 580, width: 100, height: 20 });
    expect(visiblePart({ x: 300, y: 588, width: 100, height: 40 }, area)).toBeNull(); // 30% showing
    expect(visiblePart({ x: 300, y: 700, width: 100, height: 40 }, area)).toBeNull();
    // A tall list half out of view still shows its visible part.
    expect(visiblePart({ x: 120, y: 300, width: 200, height: 700 }, area)).toEqual({ x: 120, y: 300, width: 200, height: 300 });
  });

  it("a menu item has no area that clips it", () => {
    const item = { x: 850, y: 650, width: 180, height: 22 };
    expect(visiblePart(item, null)).toEqual(item);
  });
});

describe("after a resize", () => {
  it("an area named by a word is found again", () => {
    const tracker = region([ocr("CONFIGURE ▾", { x: 320, y: 160, width: 70, height: 14 })], "CONFIGURE sets up parameters.");
    expect(tracker.plan).toEqual({ kind: "word", text: "CONFIGURE ▾", offset: { x: -20, y: -40, width: 120, height: 60 } });
    const resized = { ...WINDOW, width: 600 };
    expect(tracker.frame(resized, null, 0)).toBeNull();
    expect(tracker.needsReread(resized)).toBe(true);
    const seen = [
      { text: "configure", frame: { x: 900, y: 900, width: 70, height: 14 } }, // far away: not this one
      { text: "CONFIGURE", frame: { x: 220, y: 160, width: 70, height: 14 } },
    ];
    expect(tracker.reread(seen, resized)).toEqual({ x: 200, y: 120, width: 120, height: 60 });
    expect(tracker.needsReread(resized)).toBe(false);
    // Afterwards it moves with the window again.
    expect(tracker.frame(moved(resized, 10, 0), null, 0)).toEqual({ x: 210, y: 120, width: 120, height: 60 });
  });

  it("a word that can't be found stays hidden and isn't read again for the same size", () => {
    const tracker = region([ocr("INSPECT", { x: 320, y: 160, width: 60, height: 14 })], "INSPECT measures.");
    const resized = { ...WINDOW, width: 500 };
    expect(tracker.reread([], resized)).toBeNull();
    expect(tracker.needsReread(resized)).toBe(false);
    expect(tracker.needsReread({ ...WINDOW, width: 450 })).toBe(true);
  });

  it("knows when a resize left an area with nowhere to go", () => {
    const resized = { ...WINDOW, width: 600 };
    const plain = region([], "This area holds tools.");
    expect(plain.lostAfterResize(moved(WINDOW, 30, 0))).toBe(false); // moved, not resized
    expect(plain.lostAfterResize(resized)).toBe(true);
    const named = region([ocr("INSPECT", { x: 320, y: 160, width: 60, height: 14 })], "INSPECT measures.");
    expect(named.lostAfterResize(resized)).toBe(false); // not read again yet
    named.reread([], resized);
    expect(named.lostAfterResize(resized)).toBe(true); // read again, not found
    const control = new TargetTracker({ kind: "element", id: "b", frame: SECTION }, explain("Save"), page([]));
    expect(control.lostAfterResize(resized)).toBe(false); // followed live instead
  });
});
