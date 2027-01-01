// Keeps a highlight on the right thing while the person moves or resizes the app's window. A
// screenshot position is only true for the window as it was, so each highlight follows something
// live whenever it can:
// - a listed control: its live frame;
// - an area containing a listed control: that control, keeping the same offset, so the area
//   stays right when the app rearranges itself on resize;
// - anything else (an estimate, or words read from the screenshot): the window while its size is
//   unchanged, hidden after a resize, since the app may have moved things and a wrong highlight
//   is worse than none.
// An area named by words read from the screenshot is placed again from words read on screen
// once a resize settles. After a scroll, an area with nothing live to follow is placed again
// from how far the content moved (`place`). Ported from TargetTracking.swift.

import type { CaptureElement } from "../../shared/protocol";
import type { Rect } from "../geometry";
import {
  BACK_TOLERANCE,
  agrees,
  liveCheck,
  measuredShift,
  pick,
  scrollDistance,
  tolerance,
  type ScreenWord,
  type ScrollChange,
} from "./scrollFollow";
import { OCR_ROLE, distance, inset, intersects, type ResolvedTarget } from "./targetResolver";

/** Words read on screen, and the window they were read in, to measure a later scroll against. */
export interface WordReference {
  words: readonly ScreenWord[];
  window: Rect;
  /** The followed control's frame when the words were read, if there is one. */
  live?: Rect | null;
}

/**
 * How a scroll was handled (logged): `live` follows the control as it says, `stale` and
 * `unconfirmed` hide a box whose control's position can't be trusted (`liveCheck`), the rest
 * place a word or an area.
 */
export type ScrollResult = "live" | "stale" | "unconfirmed" | "refound" | "moved" | "back" | "ambiguous" | "notfound";
/** Where the content's movement came from: words measured, the scroll distance, or nothing. */
export type ShiftSignal = "measured" | "delta" | "none";

export type TrackPlan =
  | { kind: "none" }
  | { kind: "element"; id: string }
  /** `offset` is the area relative to the anchor's top-left corner. */
  | { kind: "anchored"; anchorId: string; offset: Rect }
  /** An area named by words read from the screenshot: followed with the window. */
  | { kind: "word"; text: string; offset: Rect }
  | { kind: "window" };

/**
 * How long a control that can't be read is assumed to be where it was. Chromium apps briefly
 * rebuild their trees, but a control that stays unreadable has usually moved (such as a block
 * dragged elsewhere), and a box left behind looks broken.
 */
export const LOST_GRACE_MS = 1_000;
const SIZE_TOLERANCE = 1;
/** An anchor must be inside the area or this close to it. */
const ANCHOR_REACH = 24;

export class TargetTracker {
  readonly plan: TrackPlan;
  /** The area and the window it was measured in, for following the window. */
  private base: { region: Rect; window: Rect | null } | null;
  /** The window size the last re-read of the word was tried for. */
  private rereadSize: { width: number; height: number } | null = null;
  /** The area scrolled and couldn't be placed again, so it stays hidden until it is. */
  private away = false;
  /** When the followed control stopped being readable. */
  private lostSince: number | null = null;
  /** Where the followed control last put the highlight. */
  private lastLive: Rect | null = null;

  constructor(
    target: ResolvedTarget,
    decision: { targetElementId: string | null; message: string },
    screen: { elements: readonly CaptureElement[]; windowFrame: Rect | null },
  ) {
    if (target.kind === "none") {
      this.plan = { kind: "none" };
      this.base = null;
      return;
    }
    this.base = { region: { ...target.frame }, window: screen.windowFrame };
    if (target.kind === "element") {
      this.plan = { kind: "element", id: target.id };
      return;
    }
    const anchor = anchorFor(target.frame, decision, screen.elements);
    if (!anchor) {
      this.plan = { kind: "window" };
      return;
    }
    const offset = { ...target.frame, x: target.frame.x - anchor.frame.x, y: target.frame.y - anchor.frame.y };
    this.plan =
      anchor.role === OCR_ROLE ? { kind: "word", text: anchor.label ?? "", offset } : { kind: "anchored", anchorId: anchor.id, offset };
  }

  /** The listed element whose live frame the highlight follows, if any. */
  get liveElementId(): string | null {
    if (this.plan.kind === "element") return this.plan.id;
    if (this.plan.kind === "anchored") return this.plan.anchorId;
    return null;
  }

  /** Where to draw the highlight now; null hides it. `window` is the captured window's frame now. */
  frame(window: Rect | null, element: Rect | null, now: number): Rect | null {
    switch (this.plan.kind) {
      case "none":
        return null;
      case "element":
        if (this.away) return null;
        if (!element) return this.whileLost(window, now);
        return this.live({ ...element });
      case "anchored": {
        if (this.away) return null;
        if (!element) return this.whileLost(window, now);
        const { offset } = this.plan;
        return this.live({ x: offset.x + element.x, y: offset.y + element.y, width: offset.width, height: offset.height });
      }
      case "word":
      case "window":
        return this.away ? null : this.withWindow(window);
    }
  }

  /** The area scrolled out of view or couldn't be found again after a scroll. */
  get scrolledAway(): boolean {
    return this.away;
  }

  /** Plans that need words read on screen to be placed again after a scroll. */
  get needsWordsAfterScroll(): boolean {
    return this.plan.kind === "word" || this.plan.kind === "window";
  }

  /** Plans that read words to check a scroll against: placed from them, or a control checked with them. */
  get readsWordsForScroll(): boolean {
    return this.needsWordsAfterScroll || this.liveElementId !== null;
  }

  /**
   * After a scroll, a followed control is trusted only if its reported move agrees with the words
   * around the box (`liveCheck`); otherwise the box stays hidden until a later scroll agrees again,
   * such as scrolling back. `live`: the control's frame now.
   */
  checkLive(
    change: ScrollChange,
    reference: WordReference | null,
    words: readonly ScreenWord[],
    live: Rect | null,
  ): { result: ScrollResult; signal: ShiftSignal } {
    // Measured around the box as it was shown (an anchored area's anchor may sit at its edge).
    const area = this.lastLive ?? this.base?.region;
    const shift = reference && area ? measuredShift(reference.words, words, area) : null;
    const before = reference?.live ?? null;
    const control = before && live ? { dx: live.x - before.x, dy: live.y - before.y } : null;
    const check = liveCheck(shift, control, change);
    this.away = check !== "agrees";
    return { result: check === "agrees" ? "live" : check, signal: shift ? "measured" : "none" };
  }

  /** True when the window was resized since the word was last found: read it again once the window stops changing. */
  needsReread(window: Rect | null): boolean {
    const measuredIn = this.base?.window;
    if (this.plan.kind !== "word" || !window || !measuredIn || sameSize(window, measuredIn)) return false;
    return this.rereadSize === null || !sameSize(this.rereadSize, window);
  }

  /**
   * True when the window was resized and the area can't be placed in it: it had nothing live to
   * follow, or its word was read again and not found. Claude is then asked again for the new layout.
   */
  lostAfterResize(window: Rect | null): boolean {
    const measuredIn = this.base?.window;
    if (!window || !measuredIn || sameSize(window, measuredIn)) return false;
    if (this.plan.kind === "window") return true;
    if (this.plan.kind === "word") return this.rereadSize !== null && sameSize(this.rereadSize, window);
    return false;
  }

  /** Places the area relative to the word read again in `window`, the match nearest to where the window's move alone puts it. */
  reread(words: readonly ScreenWord[], window: Rect): Rect | null {
    this.rereadSize = { width: window.width, height: window.height };
    if (this.plan.kind !== "word" || !this.base) return null;
    const { text, offset } = this.plan;
    const measuredIn = this.base.window ?? window;
    const expected = { ...this.base.region, x: this.base.region.x + window.x - measuredIn.x, y: this.base.region.y + window.y - measuredIn.y };
    const key = normalized(text);
    let match: ScreenWord | null = null;
    for (const word of words) {
      if (key.length === 0 || normalized(word.text) !== key) continue;
      if (!match || distance(word.frame, expected) < distance(match.frame, expected)) match = word;
    }
    if (!match) return null;
    const region = { ...offset, x: offset.x + match.frame.x, y: offset.y + match.frame.y };
    this.base = { region, window };
    return { ...region };
  }

  /**
   * Places the area again after a scroll, from what scrolled and the words read now. The
   * content's movement is measured from words around the area when it can be, else taken from a
   * precise scroll distance. A word must be found near where that movement puts it; an estimate
   * only moves by a measured shift, or comes back when the scroll returned to where it started.
   * Otherwise the area stays hidden.
   */
  place(
    change: ScrollChange,
    reference: WordReference | null,
    words: readonly ScreenWord[],
    window: Rect,
  ): { result: ScrollResult; signal: ShiftSignal; error: number | null } {
    if (!this.needsWordsAfterScroll || !this.base) return { result: "live", signal: "none", error: null };
    const base = this.base;
    const measuredIn = base.window ?? window;
    const windowMove = { dx: window.x - measuredIn.x, dy: window.y - measuredIn.y };
    let move: { dx: number; dy: number } | null = null;
    let signal: ShiftSignal = "none";
    const shift = reference ? measuredShift(reference.words, words, base.region) : null;
    if (reference && shift && agrees(shift, change)) {
      // Measured in screen points, so it includes any window movement since the reference.
      move = { dx: reference.window.x - measuredIn.x + shift.dx, dy: reference.window.y - measuredIn.y + shift.dy };
      signal = "measured";
    } else if (change.precise && !change.keysOnly) {
      move = { dx: windowMove.dx + change.dx, dy: windowMove.dy + change.dy };
      signal = "delta";
    }
    if (this.plan.kind === "word" && move) {
      const { text, offset } = this.plan;
      // Where the word itself was: the area minus its offset from the word.
      const predicted = { x: base.region.x - offset.x + move.dx, y: base.region.y - offset.y + move.dy };
      const key = normalized(text);
      const candidates = words.filter((word) => key.length > 0 && normalized(word.text) === key).map((word) => word.frame);
      const found = pick(candidates, predicted, tolerance(Math.hypot(move.dx - windowMove.dx, move.dy - windowMove.dy)));
      if (found.kind === "accepted") {
        this.settle({ ...offset, x: offset.x + found.frame.x, y: offset.y + found.frame.y }, window);
        return { result: "refound", signal, error: found.error };
      }
      this.away = true;
      return { result: found.kind === "ambiguous" ? "ambiguous" : "notfound", signal, error: null };
    }
    if (this.plan.kind === "window" && signal === "measured" && move) {
      this.settle({ ...base.region, x: base.region.x + move.dx, y: base.region.y + move.dy }, window);
      return { result: "moved", signal, error: null };
    }
    if (change.precise && scrollDistance(change) <= BACK_TOLERANCE) {
      this.settle({ ...base.region, x: base.region.x + windowMove.dx, y: base.region.y + windowMove.dy }, window);
      return { result: "back", signal, error: null };
    }
    this.away = true;
    return { result: "notfound", signal, error: null };
  }

  private settle(region: Rect, window: Rect): void {
    this.base = { region, window };
    this.rereadSize = null;
    this.away = false;
  }

  /** True when the highlight needs the window's frame for this reading. */
  needsWindow(element: Rect | null): boolean {
    return this.plan.kind === "word" || this.plan.kind === "window" || element === null;
  }

  private live(frame: Rect): Rect {
    this.lostSince = null;
    this.lastLive = frame;
    return { ...frame };
  }

  /**
   * A control that can't be read stays where it was last seen, for `LOST_GRACE_MS` (the Swift
   * app went back to where it was first measured, which jumps if the control had moved). Never
   * read yet: where it was measured, moved with the window. Hidden while the window can't be read
   * or after a resize, as the control has probably moved.
   */
  private whileLost(window: Rect | null, now: number): Rect | null {
    const since = this.lostSince ?? now;
    this.lostSince = since;
    if (now - since >= LOST_GRACE_MS) return null;
    if (!this.lastLive) return this.withWindow(window);
    const measuredIn = this.base?.window ?? null;
    if (measuredIn && (!window || !sameSize(window, measuredIn))) return null;
    return { ...this.lastLive };
  }

  /**
   * The measured position moved with the window; null once the window was resized (the app may
   * have rearranged itself) or while it can't be read (closed, or another app in front). Without a
   * window frame from the capture, the position stays where it was measured.
   */
  private withWindow(window: Rect | null): Rect | null {
    if (!this.base) return null;
    const measuredIn = this.base.window;
    if (!measuredIn) return { ...this.base.region };
    if (!window || !sameSize(window, measuredIn)) return null;
    return { ...this.base.region, x: this.base.region.x + window.x - measuredIn.x, y: this.base.region.y + window.y - measuredIn.y };
  }
}

/**
 * The element Claude named, or else a listed element the message names inside or near the area.
 * Elements elsewhere on screen are never used.
 */
export function anchorFor(
  region: Rect,
  decision: { targetElementId: string | null; message: string },
  elements: readonly CaptureElement[],
): CaptureElement | null {
  const reach = inset(region, -ANCHOR_REACH, -ANCHOR_REACH);
  const named = decision.targetElementId === null ? undefined : elements.find((element) => element.id === decision.targetElementId);
  if (named && intersects(reach, named.frame) && (named.label ?? "").length > 0) return named;
  const message = decision.message.toLowerCase();
  const candidates = elements.filter((element) => {
    const label = element.label ? normalized(element.label) : "";
    if (label.length < 3 || !intersects(reach, element.frame)) return false;
    // Whole words only, in any script (JavaScript's \b knows only ASCII letters).
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${escapeRegExp(label)}(?![\\p{L}\\p{M}\\p{N}_])`, "u").test(message);
  });
  // A live control beats a word read from the screenshot, then the nearest wins.
  let best: CaptureElement | null = null;
  for (const candidate of candidates) {
    if (!best) {
      best = candidate;
      continue;
    }
    const [candidateTree, bestTree] = [candidate.role !== OCR_ROLE, best.role !== OCR_ROLE];
    if (candidateTree !== bestTree) {
      if (candidateTree) best = candidate;
      continue;
    }
    if (distance(candidate.frame, region) < distance(best.frame, region)) best = candidate;
  }
  return best;
}

/** Letters, digits and spaces only, lowercased, so "CREATE ▾" matches "create". */
export function normalized(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N} ]/gu, "")
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sameSize(a: { width: number; height: number }, b: { width: number; height: number }): boolean {
  return Math.abs(a.width - b.width) <= SIZE_TOLERANCE && Math.abs(a.height - b.height) <= SIZE_TOLERANCE;
}
