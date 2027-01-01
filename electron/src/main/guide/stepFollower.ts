// Keeps one step's box right while it's shown (the Swift session's `track` and
// GuidanceSession+Scroll.swift):
// - it follows its control, or the window, as `TargetTracker` plans;
// - after a resize, words read from the screenshot are read again once the window holds still,
//   and an area that can't be placed in the new layout asks Claude again (`relocationNeeded`);
// - it hides while the person scrolls and is placed again once they stop, from how far the
//   content moved; a control scrolled out of its list hides, and the panel says so;
// - in a click step, a click inside the box means it has done its job: it goes for the rest of
//   the step, however long the app takes to move on, and after 5 s the panel offers Show again.
// Clicks elsewhere leave it; the controller hides it once the screen really starts changing.

import type { CaptureElement, Frame, InputState } from "../../shared/protocol";
import { isUsableFrame, type Rect } from "../geometry";
import type { Action } from "./answer";
import { NO_SCROLL, ScrollWatch, visiblePart, type ScreenWord, type ScrollTotals } from "./scrollFollow";
import { sameRect, type ResolvedTarget } from "./targetResolver";
import { TargetTracker, type WordReference } from "./targetTracker";

/** A line on the step card about its box. */
export type StepNote = "showAgain" | "scrolledAway" | null;

export interface FollowerHelper {
  /** `element.frame`: `{ frame, visible }`. */
  elementFrame(id: string): Promise<unknown>;
  /** `window.frame`: `{ frame }`. */
  windowFrame(): Promise<unknown>;
  /** `input.state`, already checked. */
  inputState(): Promise<InputState | null>;
  /** `text.read`: `{ words }`. Kept in memory for the step only. */
  readText(): Promise<unknown>;
}

export interface FollowerOptions {
  action: Action;
  /** The latest click's number before the step appeared: only later clicks count. */
  clickBefore: number;
  /** Scrolling totals at the capture the target was measured in; null when unknown. */
  scrollAtCapture: ScrollTotals | null;
  showBox(frame: Frame | null): void;
  note(note: StepNote): void;
  log(event: string, fields: Record<string, unknown>): void;
  now(): number;
}

/** How long the window must hold still after a resize before words are read again. */
export const SETTLE_MS = 300;
/** After a click inside the box, if the screen still hasn't moved on, the panel offers Show again. */
export const SHOW_AGAIN_AFTER_MS = 5_000;

const RETIRES_ON_CLICK: ReadonlySet<Action> = new Set(["click", "double_click", "right_click"]);

export class StepFollower {
  readonly tracker: TargetTracker;
  /** Where the box was last shown, for "did the click land on it", Wrong spot and Show again. */
  lastShown: Frame | null;
  /** A resize left the box nowhere to go: Claude should be asked again for the new layout. */
  relocationNeeded = false;
  readonly stats = { polls: 0, moves: 0, gone: 0, retired: 0, scrolls: 0, reads: 0 };

  private readonly scroll: ScrollWatch | null;
  private reference: WordReference | null = null;
  private referenceTried = false;
  /** What's on screen now (null: hidden). */
  private shown: Frame | null = null;
  private lastWindow: Rect | null = null;
  private windowStill: number;
  private seenClick: number;
  private resyncClicks = false;
  private retiredAt: number | null = null;
  private offered = false;
  private movedOn = false;
  private clipped = false;
  private noteShown: StepNote = null;
  /** The followed control's size when the screen was read, to tell a control cut by its list's edge. */
  private readonly capturedArea: number | null;

  constructor(
    target: Exclude<ResolvedTarget, { kind: "none" }>,
    decision: { targetElementId: string | null; message: string },
    screen: { elements: readonly CaptureElement[]; windowFrame: Rect | null },
    private readonly helper: FollowerHelper,
    private readonly options: FollowerOptions,
  ) {
    this.tracker = new TargetTracker(target, decision, screen);
    const followed = this.tracker.liveElementId;
    const measured = target.kind === "element" ? target.frame : screen.elements.find((element) => element.id === followed)?.frame;
    this.capturedArea = followed !== null && measured ? measured.width * measured.height : null;
    this.lastShown = target.frame;
    this.seenClick = options.clickBefore;
    this.windowStill = options.now();
    this.scroll = options.scrollAtCapture ? new ScrollWatch(options.scrollAtCapture, options.action === "type") : null;
  }

  /**
   * Where the box goes as the step appears: for the window as it is now, which may differ from
   * the screenshot's. Something placed from the screenshot waits for a scroll since the capture to
   * be measured. `lost`: a resize left it nowhere, so the step shouldn't show.
   */
  async start(): Promise<{ frame: Frame | null; lost: boolean }> {
    const input = await this.helper.inputState();
    let { frame, window } = await this.place(() => true);
    if (this.tracker.needsWordsAfterScroll && input && this.scroll?.hasScrolled(input.scroll ?? NO_SCROLL)) frame = null;
    if (this.tracker.lostAfterResize(window)) return { frame: null, lost: true };
    this.lastWindow = window;
    if (frame) this.lastShown = frame;
    this.shown = frame;
    return { frame, lost: false };
  }

  /** One look: moves, hides or brings back the box. Calls never overlap (the controller waits). */
  async tick(): Promise<void> {
    this.stats.polls += 1;
    if (!this.referenceTried) await this.readReference();
    const now = this.options.now();
    const input = await this.helper.inputState();
    const scrolling = input?.scroll ? await this.followScroll(input.scroll) : false;
    let frame: Frame | null = null;
    let window: Rect | null = null;
    if (!scrolling) {
      ({ frame, window } = await this.place((current) => {
        if (!sameRect(current, this.lastWindow)) {
          this.lastWindow = current;
          this.windowStill = now;
        }
        return now - this.windowStill >= SETTLE_MS;
      }));
      const settled = now - this.windowStill >= SETTLE_MS;
      if (settled && frame === null && this.retiredAt === null && !this.movedOn && this.tracker.lostAfterResize(window)) {
        this.relocationNeeded = true;
      }
    }

    const click = input?.click ?? null;
    if (this.resyncClicks) {
      this.resyncClicks = false;
      this.seenClick = Math.max(this.seenClick, click?.number ?? 0);
    } else if (click && click.number > this.seenClick) {
      this.seenClick = click.number;
      const box = this.shown ?? frame;
      if (RETIRES_ON_CLICK.has(this.options.action) && this.retiredAt === null && box && contains(box, click)) {
        this.retiredAt = now;
        this.stats.retired += 1;
      }
    }

    if (this.movedOn) {
      frame = null; // The screen is moving on; this step's box no longer applies.
    } else if (this.retiredAt !== null) {
      frame = null;
      if (!this.offered && now - this.retiredAt >= SHOW_AGAIN_AFTER_MS) this.offered = true;
    }
    this.setNote(this.offered ? "showAgain" : !scrolling && (this.tracker.scrolledAway || this.clipped) ? "scrolledAway" : null);
    if (frame) this.lastShown = frame;
    if (!sameRect(frame, this.shown)) {
      if (frame) this.stats.moves += 1;
      else this.stats.gone += 1;
      this.shown = frame;
      this.options.showBox(frame);
    }
  }

  /** The screen started moving on: the box goes for good. */
  screenMovedOn(): void {
    if (this.movedOn) return;
    this.movedOn = true;
    this.setNote(null);
    if (this.shown) {
      this.shown = null;
      this.options.showBox(null);
    }
  }

  get hasMovedOn(): boolean {
    return this.movedOn;
  }

  /** Show again: the box comes back where it was, and a click inside it hides it again. */
  showAgain(): Frame | null {
    if (this.movedOn) return null;
    this.retiredAt = null;
    this.offered = false;
    this.resyncClicks = true;
    this.setNote(null);
    if (this.lastShown && !sameRect(this.lastShown, this.shown)) {
      this.shown = this.lastShown;
      this.options.showBox(this.lastShown);
    }
    return this.lastShown;
  }

  /**
   * Where the box goes now: the followed control's live frame cut to the part that can be seen in
   * its window and scroll area, or the area moved with the window. Words named by the step are
   * read again after a resize once `settled` says the window holds still.
   */
  private async place(settled: (window: Rect | null) => boolean): Promise<{ frame: Frame | null; window: Rect | null }> {
    const id = this.tracker.liveElementId;
    const element = id === null ? null : await this.helper.elementFrame(id);
    const live = frameOf(element);
    const window = this.tracker.needsWindow(live) || this.tracker.needsWordsAfterScroll ? frameOf(await this.helper.windowFrame()) : null;
    if (settled(window) && window && this.tracker.needsReread(window)) {
      this.stats.reads += 1;
      const placed = this.tracker.reread(await this.readWords(), window);
      this.options.log("reread", { found: placed !== null });
    }
    const frame = this.tracker.frame(window, live, this.options.now());
    this.clipped = false;
    if (!frame || id === null || !live) return { frame, window };
    const area = visibleOf(element);
    // Chromium reports a control cut by its list's edge as only the part still showing, so the
    // check below would see all of it: a control shrunk to under half its size against that edge
    // has scrolled away.
    if (area && this.capturedArea !== null && live.width * live.height < CUT_SHARE * this.capturedArea && againstEdge(live, area)) {
      this.clipped = true;
      return { frame: null, window };
    }
    const visible = visiblePart(frame, area);
    this.clipped = visible === null;
    return { frame: visible, window };
  }

  /**
   * Words to measure a later scroll against, read once when a step with no control to follow
   * appears. None if something already scrolled since the capture, or scrolls while they're read.
   */
  private async readReference(): Promise<void> {
    this.referenceTried = true;
    if (!this.tracker.readsWordsForScroll || !this.scroll) return;
    const before = (await this.helper.inputState())?.scroll;
    if (!before || this.scroll.hasScrolled(before)) return;
    const window = frameOf(await this.helper.windowFrame());
    if (!window) return;
    const words = await this.readWords();
    const live = await this.liveFrame();
    const after = (await this.helper.inputState())?.scroll;
    if (!after || after.events !== before.events || words.length === 0) return;
    this.reference = { words, window, live };
  }

  /** The followed control's frame now, or null when there's none or it can't be read. */
  private async liveFrame(): Promise<Rect | null> {
    const id = this.tracker.liveElementId;
    return id === null ? null : frameOf(await this.helper.elementFrame(id));
  }

  /** True while the person scrolls (the box hides). Once they stop, places the box again. */
  private async followScroll(totals: ScrollTotals): Promise<boolean> {
    if (!this.scroll) return false;
    const phase = this.scroll.update(totals, this.options.now());
    if (phase.kind === "idle") return false;
    if (phase.kind === "scrolling") return true;
    this.stats.scrolls += 1;
    const window = frameOf(await this.helper.windowFrame());
    if (!window) return false;
    const live = this.tracker.liveElementId !== null;
    // A control is checked against the words only when there's a reference to measure from.
    const words = this.tracker.needsWordsAfterScroll || (live && this.reference) ? await this.readWords() : [];
    const after = live ? await this.liveFrame() : null;
    const before = this.reference?.live ?? null;
    const placed = live
      ? { ...this.tracker.checkLive(phase.change, this.reference, words, after), error: null }
      : this.tracker.place(phase.change, this.reference, words, window);
    // A box that agrees with the screen becomes the new starting point; one that doesn't keeps
    // the old one, so scrolling back brings it back.
    if (placed.result !== "ambiguous" && placed.result !== "notfound" && placed.result !== "stale" && placed.result !== "unconfirmed") {
      this.scroll.rebase(totals);
      if (words.length > 0) this.reference = { words, window, live: after };
    }
    this.options.log("scroll settled", {
      events: phase.change.events,
      ms: phase.ms,
      plan: this.tracker.plan.kind,
      result: placed.result,
      shift: placed.signal,
      err_pt: placed.error === null ? undefined : Math.round(placed.error),
      scroll_dy: Math.round(phase.change.dy),
      control_dy: before && after ? Math.round(after.y - before.y) : undefined,
    });
    return false;
  }

  private async readWords(): Promise<ScreenWord[]> {
    try {
      return wordsOf(await this.helper.readText());
    } catch {
      return [];
    }
  }

  private setNote(note: StepNote): void {
    if (note === this.noteShown) return;
    this.noteShown = note;
    this.options.note(note);
  }
}

/** Below this share of its size when the screen was read, a control against its list's edge is cut by it. */
const CUT_SHARE = 0.5;
const EDGE_SLACK = 2;

/** The frame lies along one of the area's edges. */
function againstEdge(frame: Frame, area: Frame): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= EDGE_SLACK;
  return (
    near(frame.y, area.y) ||
    near(frame.y + frame.height, area.y + area.height) ||
    near(frame.x, area.x) ||
    near(frame.x + frame.width, area.x + area.width)
  );
}

function contains(frame: Frame, point: { x: number; y: number }): boolean {
  return point.x >= frame.x && point.x <= frame.x + frame.width && point.y >= frame.y && point.y <= frame.y + frame.height;
}

export function frameOf(result: unknown): Frame | null {
  const candidate = (result as { frame?: unknown } | null)?.frame;
  return isUsableFrame(candidate) ? candidate : null;
}

function visibleOf(result: unknown): Frame | null {
  const candidate = (result as { visible?: unknown } | null)?.visible;
  return isUsableFrame(candidate) ? candidate : null;
}

/** `text.read`'s words that have text and a usable frame. */
export function wordsOf(result: unknown): ScreenWord[] {
  const words = (result as { words?: unknown } | null)?.words;
  if (!Array.isArray(words)) return [];
  return words.filter(
    (word): word is ScreenWord =>
      typeof word === "object" && word !== null && typeof (word as ScreenWord).text === "string" && isUsableFrame((word as ScreenWord).frame),
  );
}
