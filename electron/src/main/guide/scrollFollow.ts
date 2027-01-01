// Keeping a step's box right while the person scrolls (the Swift app's ScrollFollow.swift):
// the box hides as soon as they scroll and is placed again once they stop, without asking
// Claude. The helper keeps running totals of scrolling in the guided window (`input.state` →
// `scroll`): counts and summed distances only, never what was on screen.

import type { ScreenWord, ScrollTotals } from "../../shared/protocol";
import type { Rect } from "../geometry";
import { normalized } from "./targetTracker";
import { distance } from "./targetResolver";

export type { ScreenWord, ScrollTotals };

export const NO_SCROLL: ScrollTotals = { events: 0, keyEvents: 0, impreciseEvents: 0, dx: 0, dy: 0, msSinceLast: null };

/** What scrolled between two totals. */
export interface ScrollChange {
  events: number;
  /** Only scrolling keys, no wheel or trackpad. */
  keysOnly: boolean;
  /** Every event had a known distance, so `dx`/`dy` is how far the content moved. */
  precise: boolean;
  dx: number;
  dy: number;
}

export function scrollChange(base: ScrollTotals, now: ScrollTotals): ScrollChange {
  const events = Math.max(0, now.events - base.events);
  return {
    events,
    keysOnly: events > 0 && now.keyEvents - base.keyEvents === events,
    precise: now.impreciseEvents === base.impreciseEvents,
    dx: now.dx - base.dx,
    dy: now.dy - base.dy,
  };
}

export const scrollDistance = (change: ScrollChange): number => Math.hypot(change.dx, change.dy);

export type ScrollPhase =
  | { kind: "idle" }
  | { kind: "scrolling" }
  /** Scrolling stopped: place the box again. `ms` is how long the scroll took. */
  | { kind: "settled"; change: ScrollChange; ms: number };

/**
 * How long nothing must scroll before the box is placed again, so trackpad momentum, which keeps
 * scrolling after the fingers lift, doesn't bring it back mid-glide.
 */
export const SETTLE_QUIET_MS = 200;

/** Follows the person's scrolling for one shown step (`ScrollWatch`). */
export class ScrollWatch {
  /** Events since `base` already handled, so each scroll is placed once. */
  private handled = 0;
  private startedAt: number | null = null;

  /**
   * `base`: the scroll totals the step's position was measured against (at the capture), moved
   * forward each time the box is placed again. A typing step ignores scrolling keys: Page Down in
   * a text area moves the text, and the box follows the field itself.
   */
  constructor(
    private base: ScrollTotals,
    readonly ignoresKeys = false,
  ) {}

  /** True when something scrolled since the capture that hasn't been placed again yet. */
  hasScrolled(now: ScrollTotals): boolean {
    const change = scrollChange(this.base, now);
    return change.events > this.handled && !(this.ignoresKeys && change.keysOnly);
  }

  update(now: ScrollTotals, time: number): ScrollPhase {
    const change = scrollChange(this.base, now);
    if (change.events <= this.handled) return { kind: "idle" };
    if (this.ignoresKeys && change.keysOnly) {
      this.handled = change.events;
      return { kind: "idle" };
    }
    const started = this.startedAt ?? time;
    this.startedAt = started;
    if (now.msSinceLast !== null && now.msSinceLast < SETTLE_QUIET_MS) return { kind: "scrolling" };
    this.handled = change.events;
    this.startedAt = null;
    return { kind: "settled", change, ms: Math.round(time - started) };
  }

  /** The box was placed again for the screen as it is now: later scrolls count from here. */
  rebase(now: ScrollTotals): void {
    this.base = now;
    this.handled = 0;
  }
}

/** Words that must agree on the content's movement before it is trusted. */
const MINIMUM_AGREEING = 3;
/** How far apart two words' movements may be and still agree. */
const AGREEMENT = 4;
/**
 * How many words nearest the box are used: a frozen header row or a sidebar elsewhere doesn't
 * move with the content, so only the box's neighborhood counts.
 */
const NEIGHBORHOOD = 9;
/**
 * Only words this close to the box (centre to centre) are used. After a long scroll the words
 * near the box have left the screen, and the ones still there are toolbars and sidebars that
 * didn't move, which would say "no movement".
 */
const NEIGHBORHOOD_RADIUS = 250;

/**
 * How far the content around `area` moved, measured from words read before and after the scroll
 * that occur exactly once in both and were near the box. Null unless at least three, and more
 * than half of the words used, agree.
 */
export function measuredShift(before: readonly ScreenWord[], after: readonly ScreenWord[], area: Rect): { dx: number; dy: number } | null {
  const old = unique(before);
  const now = unique(after);
  const pairs: { from: Rect; to: Rect }[] = [];
  for (const [key, from] of old) {
    const to = now.get(key);
    if (to && distance(from, area) <= NEIGHBORHOOD_RADIUS) pairs.push({ from, to });
  }
  pairs.sort((a, b) => distance(a.from, area) - distance(b.from, area));
  const used = pairs.slice(0, NEIGHBORHOOD);
  if (used.length < MINIMUM_AGREEING) return null;
  const moves = used.map(({ from, to }) => ({ dx: to.x - from.x, dy: to.y - from.y }));
  const shift = { dx: median(moves.map((move) => move.dx)), dy: median(moves.map((move) => move.dy)) };
  const agreeing = moves.filter((move) => Math.hypot(move.dx - shift.dx, move.dy - shift.dy) <= AGREEMENT).length;
  return agreeing >= Math.max(MINIMUM_AGREEING, Math.floor(moves.length / 2) + 1) ? shift : null;
}

/** A precise scroll longer than this must be matched by the measured movement. */
const CROSS_CHECK_DISTANCE = 40;

/**
 * False when a precise scroll went much further than the measured movement: the words that
 * matched were ones that didn't scroll. Compared by size only.
 */
export function agrees(shift: { dx: number; dy: number }, change: ScrollChange): boolean {
  if (!change.precise || change.keysOnly || scrollDistance(change) <= CROSS_CHECK_DISTANCE) return true;
  return Math.hypot(shift.dx, shift.dy) >= 0.25 * scrollDistance(change);
}

/** How a followed control's reported move after a scroll compares with the content around it. */
export type LiveCheck = "agrees" | "stale" | "unconfirmed";
/** Below this, the content around the box didn't move: the scroll was somewhere else. */
const CONTENT_STILL = 8;
/** Below this, the control's reported position didn't move at all. */
const CONTROL_STILL = 2;

/**
 * Whether a followed control's position can be trusted after a scroll. Browsers sometimes keep
 * reporting where a control was before the page moved (found in a block-based editor in Comet:
 * the box came back where the block no longer was), and an area anchored to something that
 * didn't scroll stays behind too. So the control's move is checked against how far the words
 * around the box moved:
 * - `stale`: the content moved and the control's position doesn't agree;
 * - `unconfirmed`: nothing could be measured, a long precise scroll happened, and the control
 *   says it didn't move at all;
 * - `agrees`: anything else, including a scroll somewhere else (the words around stayed put).
 */
export function liveCheck(shift: { dx: number; dy: number } | null, control: { dx: number; dy: number } | null, change: ScrollChange): LiveCheck {
  if (!control) return "agrees";
  if (shift) {
    const moved = Math.hypot(shift.dx, shift.dy);
    if (moved < CONTENT_STILL) return "agrees";
    return Math.hypot(control.dx - shift.dx, control.dy - shift.dy) > tolerance(moved) ? "stale" : "agrees";
  }
  const long = change.precise && !change.keysOnly && scrollDistance(change) > CROSS_CHECK_DISTANCE;
  return long && Math.hypot(control.dx, control.dy) < CONTROL_STILL ? "unconfirmed" : "agrees";
}

/**
 * How far from its predicted place a found word may be: a little room for apps that snap to whole
 * rows, growing with the scroll distance.
 */
export const tolerance = (distanceMoved: number): number => 24 + 0.05 * distanceMoved;

export type Pick =
  | { kind: "accepted"; frame: Rect; error: number }
  /** Two candidates nearly as close: spreadsheets repeat words and numbers, so guessing would point at the wrong cell. */
  | { kind: "ambiguous" }
  | { kind: "notFound" };

/**
 * The candidate nearest `predicted` (its top-left corner), if it is within `limit` and the next
 * nearest is at least twice as far away (or outside the limit).
 */
export function pick(candidates: readonly Rect[], predicted: { x: number; y: number }, limit: number): Pick {
  const away = (frame: Rect) => Math.hypot(frame.x - predicted.x, frame.y - predicted.y);
  const sorted = [...candidates].sort((a, b) => away(a) - away(b));
  const best = sorted[0];
  if (!best || away(best) > limit) return { kind: "notFound" };
  const second = sorted[1];
  if (second && away(second) <= limit && away(second) < 2 * away(best)) return { kind: "ambiguous" };
  return { kind: "accepted", frame: best, error: away(best) };
}

/** Below both of these, a box cut by the edge of its scroll area is hidden. */
const MINIMUM_VISIBLE_SHARE = 0.5;
const MINIMUM_VISIBLE_SIZE = { width: 40, height: 20 };

/**
 * The part of `frame` inside the visible `area`, or null when too little of it shows. A null area
 * means the element isn't clipped, such as a menu item.
 */
export function visiblePart(frame: Rect, area: Rect | null): Rect | null {
  if (!area) return frame;
  const x = Math.max(frame.x, area.x);
  const y = Math.max(frame.y, area.y);
  const right = Math.min(frame.x + frame.width, area.x + area.width);
  const bottom = Math.min(frame.y + frame.height, area.y + area.height);
  if (right <= x || bottom <= y) return null;
  const visible = { x, y, width: right - x, height: bottom - y };
  const share = (visible.width * visible.height) / Math.max(frame.width * frame.height, 1);
  const bigEnough = visible.width >= MINIMUM_VISIBLE_SIZE.width && visible.height >= MINIMUM_VISIBLE_SIZE.height;
  return share >= MINIMUM_VISIBLE_SHARE || bigEnough ? visible : null;
}

/** Below this, a precise scroll that came back counts as back where it started. */
export const BACK_TOLERANCE = 2;

/** Words that occur once, by their normalized text (at least two letters). */
function unique(words: readonly ScreenWord[]): Map<string, Rect> {
  const seen = new Map<string, Rect>();
  const repeated = new Set<string>();
  for (const word of words) {
    const key = normalized(word.text);
    if (key.length < 2) continue;
    if (seen.has(key)) repeated.add(key);
    else seen.set(key, word.frame);
  }
  for (const key of repeated) seen.delete(key);
  return seen;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}
