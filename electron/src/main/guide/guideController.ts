// A guide session (the Swift app's GuidanceSession): the request, then look → ask Claude → show
// one step → wait until the person did it or pressed Next, and again, until Claude says it's done.
// An explanation of several things on screen comes as one answer (a tour): Next shows the next
// item at once, without asking Claude again, while the screen stays the same.
//
// The AI decides what, the system measures where: Claude names an element and/or estimates a
// box; `resolveTarget` places the highlight from the capture's exact positions (Accessibility
// tree, words read on screen), and `TargetTracker` keeps it on the control or the window.
//
// A step moves on by itself only after the person acts (`input.state` counts their clicks and
// keys, never what they were) and the screen then changes (`screen.check`): live updates in a
// busy app never cost a new answer. Explanations, typing and steps with nothing to highlight
// wait for Next.

import type { CaptureResult, Frame, InputState, ScreenCheck, ScrollTotals } from "../../shared/protocol";
import { isUsableFrame } from "../geometry";
import { HelperError } from "../helper/helperClient";
import type { Logger } from "../timingLog";
import { parseAnswer, type Action, type Decision, type TourItem } from "./answer";
import type { AppKnowledge, AppMemoryLike, ControlOutcome, LearnedKnowledge } from "./appMemory";
import { jpegBytes, ms, validateCapture } from "./capture";
import { GuideModelError, type GuideModel, type GuideOutput } from "./claude";
import { shapeBounds, type Bitmap } from "./controlShape";
import { cropFor, elementsIn, inImagePixels, type FocusArea } from "./focusArea";
import { clean, type AdvanceReason, type FocusInput, type HistoryEntry } from "./prompt";
import { stepLine } from "./spokenText";
import { StepFollower, frameOf, type StepNote } from "./stepFollower";
import { pixelRect, resolveTarget, type ResolvedTarget, type TargetSource } from "./targetResolver";

export interface GuideHelper {
  capture(): Promise<unknown>;
  /** `element.frame`: `{ frame }`, null when the element is gone. */
  elementFrame(id: string): Promise<unknown>;
  /** `window.frame`: `{ frame }` of the captured window, null when it's gone or behind another app. */
  windowFrame(): Promise<unknown>;
  /** `input.state`: counts of the person's clicks and keys in other apps, and the latest click. */
  inputState(): Promise<unknown>;
  /** `screen.check`: whether the app's screen really changed since the latest capture. */
  screenCheck(use: "general" | "typing"): Promise<unknown>;
  /** `text.read`: words on the captured window now, to place a box again after a resize or a scroll. */
  readText(): Promise<unknown>;
  say(text: string): Promise<unknown>;
  stopSpeech(): Promise<unknown>;
  setEchoCancelling(on: boolean): Promise<unknown>;
}

export type GuideStatus = "looking" | "thinking";

/** A step as the panel shows it. */
export interface StepShown {
  number: number;
  /** In an explanation tour: this item and how many there are ("3 of 7"); null otherwise. */
  of: { index: number; total: number } | null;
  message: string;
  action: Action;
  consequential: boolean;
  /** Only Next moves it on: an explanation, typing, or nothing to highlight. */
  manualNext: boolean;
  /** A highlight is shown for it, so it can be called the wrong spot. */
  boxed: boolean;
}

export interface GuideView {
  /** Overlay is working again; with "thinking", the app being read (to say "…in Pages"). */
  showStatus(status: GuideStatus | null, appName?: string): void;
  showStep(step: StepShown): void;
  /** Claude needs a decision only the person has. */
  showQuestion(message: string): void;
  /** The request is finished: done, or Claude says it couldn't be done and why. */
  showAnswer(message: string, outcome: "done" | "cannot_help"): void;
  showError(message: string): void;
  /** Hides the box and keeps the overlay (if any) for the next one. */
  hideBox(): void;
  /** Gets the overlay ready (hidden), so a box can show at once. */
  prepareBox(): void;
  /** Moves the box, or hides it (null) while keeping the overlay ready. */
  showBox(frame: Frame | null): void;
  /** Takes the overlay away. */
  clearBox(): void;
  /** A line on the step card about its box: it scrolled out of view, or Show again. */
  stepNote(note: StepNote): void;
}

export interface GuideDeps {
  helper: GuideHelper;
  /** The model, or null when there's no API key. Asked each turn, so a key added later works. */
  model: () => GuideModel | null;
  view: GuideView;
  log: Logger;
  now?: () => number;
  followEveryMs?: number;
  /** How often a step checks whether it's done (the Swift app's pollInterval). */
  pollEveryMs?: number;
  onNeedsPermission?: () => void;
  /** Settings → Voice → "Read steps aloud" (default on). Asked each step. */
  speakSteps?: () => boolean;
  /**
   * Decodes the capture's JPEG, to find the button drawn around words the app lists without
   * their button. Kept in memory for the turn only. Without it, words are boxed as words.
   */
  decodeImage?: (jpegBase64: string) => Bitmap | null;
  /** What Overlay learned about each app (app packs). Without it nothing is learned or given. */
  memory?: AppMemoryLike;
  /** Gives Claude what was learned (default on); off to compare steps per task without it. */
  useLearnedKnowledge?: () => boolean;
  /**
   * Cuts a part of the capture's JPEG (screenshot pixels) and enlarges it, for the area the person
   * drew around. In memory only, for the turn. Without it Claude gets the area's position alone.
   */
  cropImage?: (jpegBase64: string, rect: Frame) => string | null;
}

/** What the person is looking at, so what they say or type goes to the right place. */
export type GuidePhase = "idle" | "working" | "step" | "question" | "ended";

/** How often the box follows its target, and checks for clicks and scrolling. */
export const FOLLOW_EVERY_MS = 100;
export const POLL_EVERY_MS = 500;
/** As in the Swift app: a request that takes more answers than this stops. */
export const MAX_TURNS = 40;
/** Finished requests kept as context for a follow-up (AppController.maxEarlierRequests). */
const MAX_EARLIER = 6;
const MAX_FOLLOW_FAILURES = 8;
/** As in the Swift app: echo cancelling stays on a while after Overlay talked, for a follow-up. */
const ECHO_AFTER_ANSWER_MS = 45_000;
const ECHO_AFTER_CLEAR_MS = 5_000;

export const TOUR_DONE = "That covers everything you asked about.";
export const TOO_MANY_STEPS = "This is taking more steps than expected, so I stopped. Try a more specific request.";
const OUT_OF_DATE_NOTE =
  "The person did something while you were working and the screen changed, so your last answer was never shown. " +
  "Look at the screen as it is now and continue from there; they may already have done that step.";

/** What's left of an explanation tour: the items, the screen they describe, and where it's up to. */
interface Tour {
  items: TourItem[];
  capture: CaptureResult;
  /** Scrolling totals when that screen was captured. */
  scroll: ScrollTotals | null;
  /** The next item's place, from 1. */
  index: number;
  total: number;
}

/** Thrown inside a session that was stopped or replaced; never reaches the view. */
class Stopped extends Error {}

/** One request, from the person asking to done (or stopped). */
interface Run {
  id: number;
  goal: string;
  source: "typed" | "voice";
  started: number;
  phase: GuidePhase;
  /** Wakes a wait early: Next, a message, a reply, Stop. */
  wake?: () => void;
  /** Cancels the Claude request in flight, when a message makes its answer out of date. */
  turn?: AbortController;
  next: boolean;
  wrongSpot: boolean;
  /** A message typed or said during guidance, not yet given to Claude. */
  message: string | null;
  reply: string | null;
  /** The line said for the step shown, to say it again on "show me again". */
  line: string | null;
  shownLogged: boolean;
  /** The area the person drew around before asking: it applies until the first step is shown. */
  focus: FocusArea | null;
}

interface Following {
  run: number;
  step: number;
  timer: NodeJS.Timeout;
  follower: StepFollower;
}

export class GuideController {
  private runs = 0;
  private run: Run | undefined;
  /** The id of the request being guided; `run` stays after it finished. */
  private guiding: number | null = null;
  private following: Following | undefined;
  private capturing: Promise<unknown> | undefined;
  private echoOffTimer: NodeJS.Timeout | undefined;
  /** Finished requests in this conversation (until the panel closes), for follow-ups. */
  private conversation: HistoryEntry[] = [];
  private lastScreenCheck: string | undefined;
  private readonly now: () => number;

  /** Whether a request is being guided now. */
  get isBusy(): boolean {
    return this.guiding !== null;
  }

  constructor(private readonly deps: GuideDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  get phase(): GuidePhase {
    return this.run?.phase ?? "idle";
  }

  /** Next (the button, Return, or "next"): the step is done or read. */
  next(): void {
    const run = this.run;
    if (run?.phase !== "step") return;
    run.next = true;
    run.wake?.();
  }

  /** The person says the highlight is on the wrong thing: Claude looks again. */
  wrongSpot(): void {
    const run = this.run;
    if (run?.phase !== "step") return;
    run.wrongSpot = true;
    run.wake?.();
  }

  /** Show again: the box comes back after a click inside it seemed to do nothing. */
  showAgain(): void {
    if (this.run?.phase !== "step") return;
    this.following?.follower.showAgain();
  }

  /** "Show me again": says the step again and puts its box back if the screen hasn't moved on. */
  repeat(): void {
    const run = this.run;
    if (run?.phase !== "step" || !run.line) return;
    this.following?.follower.showAgain();
    this.speak(run, run.line);
  }

  /** The answer to Claude's question. */
  reply(text: string): void {
    const run = this.run;
    if (run?.phase !== "question" || text.trim().length === 0) return;
    run.reply = text.trim();
    run.wake?.();
  }

  /**
   * Something the person typed or said during guidance ("skip this, I don't have the board"):
   * the step ends and Claude is asked again with it; an answer Claude is still writing is dropped.
   */
  tell(text: string): void {
    const run = this.run;
    if (!run || run.phase === "ended" || text.trim().length === 0) return;
    run.message = text.trim();
    run.turn?.abort();
    run.wake?.();
  }

  /** Esc, Stop or the close button: stops the request, the box, following and speech. */
  clear(): void {
    this.end();
    this.conversation = [];
    this.deps.view.clearBox();
    this.deps.helper.stopSpeech().catch(() => {});
    this.echoCancelling(ECHO_AFTER_CLEAR_MS);
  }

  /** Stops everything without touching the view (used by measurement runs). */
  cancel(): void {
    this.end();
  }

  /** Runs one request. Resolves when it's finished, failed, stopped or replaced by a newer one. */
  async ask(goal: string, source: "typed" | "voice", focus: FocusArea | null = null): Promise<void> {
    this.end();
    const run: Run = {
      id: ++this.runs,
      goal,
      source,
      started: this.now(),
      phase: "working",
      next: false,
      wrongSpot: false,
      message: null,
      reply: null,
      line: null,
      shownLogged: false,
      focus,
    };
    this.run = run;
    this.guiding = run.id;
    const { view, log } = this.deps;
    this.echoCancelling(undefined);
    // The old box goes now; its windows are kept for this request's.
    view.hideBox();

    const history: HistoryEntry[] = [...this.conversation];
    let steps = 0;
    let aiCalls = 0;
    let outcome = "stopped";
    let retried = false;
    /** The steps shown in this request with what they pointed at, to notice a route going round in a circle. */
    const shownSteps: ShownStep[] = [];
    /** Explanations still to show from the last answer, and the screen they describe. */
    let tour: Tour | null = null;
    /**
     * The app-wide knowledge each app had when this request first saw it, held fixed for the
     * request so the cached part of the prompt stays the same on every turn.
     */
    const appKnowledge = new Map<string, AppKnowledge>();
    const useKnowledge = this.deps.useLearnedKnowledge?.() ?? true;
    try {
      for (let turn = 0; turn < MAX_TURNS; turn += 1) {
        this.check(run);
        if (run.message !== null) {
          history.push({ kind: "personSaid", text: run.message });
          run.message = null;
          tour = null;
          log.write("person message", { task: run.id });
        }

        if (tour) {
          const pending: Tour = tour;
          tour = null;
          // An on-device check: is this still the screen the tour describes?
          const check = await this.screenCheck("general");
          this.check(run);
          if (check && check.reason !== "unreadable" && !check.major) {
            const [item, ...rest] = pending.items;
            if (!item) continue;
            if (rest.length > 0) tour = { ...pending, items: rest, index: pending.index + 1 };
            const decision: Decision = { ...item, status: "step", action: "explain", consequential: false, outline: null, tour: null };
            const { target, source: placed } = this.resolve(decision, pending.capture);
            steps += 1;
            const of = { index: pending.index, total: pending.total };
            const shown = await this.present(run, decision, "explain", target, placed, steps, of, pending.capture, pending.scroll);
            if (shown.reason === "windowChanged") {
              if (!shown.shown) steps -= 1;
              tour = null;
              windowChanged(history, decision, shown.shown, pending.items);
              continue;
            }
            appendStep(history, decision, shown.reason);
            if (shown.reason === "personSaid") continue;
            if (shown.reason === "wrongSpot") {
              this.wrongSpotNote(run, history, shown.frame, pending.capture, tour?.items ?? []);
              tour = null;
              continue;
            }
            if (!tour) {
              outcome = "done";
              this.finish(run, TOUR_DONE, "", "done");
              return;
            }
            continue;
          }
          log.write("tour interrupted", { task: run.id, remaining: pending.items.length });
          history.push({ kind: "note", text: `The screen changed during the explanation. Not yet explained: ${names(pending.items)}` });
        }

        // Taken before the capture, so anything the person does from here on is seen.
        const stateBefore = await this.inputState();
        const inputBefore = stateBefore?.count ?? null;
        this.check(run);
        run.phase = "working";
        view.showStatus("looking");
        const capture = await this.capture(run, turn + 1);
        const model = this.deps.model();
        if (!model) {
          log.write("task failed", { task: run.id, stage: "key" });
          outcome = "error";
          this.stopWith(run, "Overlay needs your Claude API key. Add it in Settings → API Key.");
          return;
        }
        // A message came while reading the screen: look again with it rather than ask Claude now.
        if (run.message !== null) continue;
        view.showStatus("thinking", capture.app.name);
        const knowledge = await this.learned(capture, useKnowledge, appKnowledge);
        this.check(run);
        if (run.message !== null) continue;
        // The drawn area is what the request is about until Overlay has shown a step.
        const focusInput = run.focus && steps === 0 ? this.focusInput(run, capture, turn + 1) : null;
        aiCalls += 1;
        const output = await this.decide(run, model, history, capture, turn + 1, knowledge, focusInput);
        if (output === null) continue; // A message arrived while Claude was writing: ask again with it.

        const parsed = parseAnswer(output.text, capture.elements);
        if (!parsed.ok) {
          log.write("answer invalid", { task: run.id, turn: turn + 1, reason: parsed.reason });
          outcome = "error";
          this.stopWith(run, "Overlay couldn't read Claude's answer. Try again.");
          return;
        }
        const decision = parsed.answer;
        const action: Action = decision.action ?? "explain";
        const { target, source: placed } =
          decision.status === "step" ? this.resolve(decision, capture) : { target: { kind: "none" } as const, source: "none" as const };
        log.write("answer", {
          task: run.id,
          turn: turn + 1,
          status: decision.status,
          action: decision.status === "step" ? action : undefined,
          element: parsed.element,
          box: decision.targetBox !== null,
          target: placed,
          tour: decision.tour?.length,
          outline: decision.outline?.length,
          elements: capture.elements.length,
        });

        // A finished answer must not describe a screen the person already left; neither may a
        // step. A question isn't checked: answering it takes a new screenshot anyway.
        if (decision.status !== "ask_user" && (await this.isOutOfDate(target, inputBefore))) {
          this.check(run);
          log.write("answer discarded", { task: run.id, reason: "screen_changed" });
          history.push({ kind: "note", text: OUT_OF_DATE_NOTE });
          continue;
        }
        this.check(run);

        // A step is saved once its box is placed (`present`); every other answer is saved here.

        switch (decision.status) {
          case "done":
            outcome = "done";
            this.finish(run, decision.message, decision.say, "done");
            return;
          case "cannot_help":
            outcome = "cannot_help";
            this.finish(run, decision.message, decision.say, "cannot_help");
            return;
          case "ask_user": {
            run.phase = "question";
            view.showStatus(null);
            view.hideBox();
            view.showQuestion(decision.message);
            this.logShown(run, false);
            this.speak(run, stepLine(decision.say, decision.message, false));
            const answer = await this.waitForReply(run);
            history.push({ kind: "reply", question: decision.message, answer });
            continue;
          }
          case "step": {
            const problem = problemWith(decision, action, target) ?? repeatedRoute(shownSteps, decision, capture, steps + 1);
            if (problem && !retried) {
              retried = true;
              log.write("step invalid", { task: run.id, problem: problem.kind });
              history.push({ kind: "note", text: problem.note });
              continue;
            }
            retried = false;
            if (decision.outline && !history.some((entry) => entry.kind === "outline")) {
              history.push({ kind: "outline", items: decision.outline });
            }
            const total = action === "explain" && decision.tour ? decision.tour.length + 1 : 0;
            const scroll = stateBefore?.scroll ?? null;
            if (total > 0 && decision.tour) {
              tour = { items: decision.tour, capture, scroll, index: 2, total };
              log.write("tour started", { task: run.id, items: total });
            }
            steps += 1;
            const of = total > 0 ? { index: 1, total } : null;
            const shown = await this.present(run, decision, action, target, placed, steps, of, capture, scroll);
            if (shown.shown) shownSteps.push({ step: steps, fingerprint: capture.fingerprint ?? null, target: targetKey(decision, capture) });
            if (shown.reason === "windowChanged") {
              if (!shown.shown) steps -= 1;
              const rest: TourItem[] = [decision, ...(tour?.items ?? [])];
              tour = null;
              windowChanged(history, decision, shown.shown, rest);
              continue;
            }
            appendStep(history, decision, shown.reason);
            if (shown.reason === "wrongSpot") {
              this.wrongSpotNote(run, history, shown.frame, capture, tour?.items ?? []);
              tour = null;
            }
            continue;
          }
        }
      }
      this.check(run);
      outcome = "too_many_steps";
      this.stopWith(run, TOO_MANY_STEPS);
    } catch (error) {
      if (error instanceof Stopped || this.run !== run) return;
      outcome = "error";
      this.fail(run, error);
    } finally {
      if (this.guiding === run.id) this.guiding = null;
      const known = appKnowledge.values().next().value;
      log.write("task", {
        task: run.id,
        outcome,
        steps,
        ai_calls: aiCalls,
        ms: Math.round(this.now() - run.started),
        knowledge: this.deps.memory ? (useKnowledge ? "on" : "off") : undefined,
        menus: known ? known.menus.length : undefined,
        commands: known ? known.confirmedCommands.length : undefined,
      });
    }
  }

  // MARK: A turn

  private async capture(run: Run, turn: number): Promise<CaptureResult> {
    // The helper reads one capture at a time and answers `busy` to a second: a capture asked for
    // while an older one is still running waits for it to end.
    if (this.capturing) await this.capturing.catch(() => {});
    this.check(run);
    const started = this.now();
    const pending = this.deps.helper.capture();
    this.capturing = pending;
    let capture: CaptureResult;
    try {
      capture = validateCapture(await pending);
    } catch (error) {
      this.check(run);
      throw new StageError("capture", error);
    } finally {
      if (this.capturing === pending) this.capturing = undefined;
    }
    this.check(run);
    // Made while Claude thinks (seconds), not during the capture.
    this.deps.view.prepareBox();
    this.deps.log.write("capture", {
      task: run.id,
      turn,
      round_trip_ms: Math.round(this.now() - started),
      helper_capture_ms: ms(capture.timing.captureMs),
      tree_ms: ms(capture.timing.treeMs),
      ocr_ms: ms(capture.timing.ocrMs),
      bytes: jpegBytes(capture.image.jpegBase64),
      elements: capture.elements.length,
      bundle: capture.app.bundleId ?? undefined,
    });
    return capture;
  }

  /** Claude's answer, or null when a message from the person made it out of date. */
  private async decide(
    run: Run,
    model: GuideModel,
    history: readonly HistoryEntry[],
    capture: CaptureResult,
    turn: number,
    knowledge: LearnedKnowledge | null,
    focus: FocusInput | null = null,
  ): Promise<GuideOutput | null> {
    const abort = new AbortController();
    run.turn = abort;
    let output: GuideOutput;
    try {
      output = await model.decide({ goal: run.goal, history: [...history], capture, knowledge, focus }, abort.signal);
    } catch (error) {
      this.check(run);
      if (run.message !== null) return null;
      throw new StageError("ai", error);
    } finally {
      if (run.turn === abort) run.turn = undefined;
    }
    this.check(run);
    this.deps.log.write("ai", {
      task: run.id,
      turn,
      ms: Math.round(output.ms),
      in_tokens: output.inputTokens,
      cache_read: output.cacheReadTokens,
      out_tokens: output.outputTokens,
      stop: output.stopReason,
      model: model.model,
    });
    return run.message !== null ? null : output;
  }

  /**
   * The drawn area for Claude: where it is in the screenshot, the controls in it, and the area
   * enlarged. The log gets sizes and counts only.
   */
  private focusInput(run: Run, capture: CaptureResult, turn: number): FocusInput | null {
    const focus = run.focus;
    if (!focus) return null;
    const area = inImagePixels(focus.bounds, capture.image);
    const inside = area ? elementsIn(focus, capture.elements) : new Set<string>();
    const crop = area ? cropFor(focus, capture.image) : null;
    let cropJpegBase64: string | null = null;
    if (crop && this.deps.cropImage) {
      try {
        cropJpegBase64 = this.deps.cropImage(capture.image.jpegBase64, crop);
      } catch {
        cropJpegBase64 = null;
      }
    }
    this.deps.log.write("focus", {
      task: run.id,
      turn,
      in_shot: area !== null,
      closed: focus.closed,
      w: Math.round(focus.bounds.width),
      h: Math.round(focus.bounds.height),
      elements: inside.size,
      crop: cropJpegBase64 !== null,
    });
    return { area, cropJpegBase64, inside };
  }

  /**
   * Records the visit in the app's pack, and returns what Claude is told about the app: its
   * app-wide part as it was when this request first saw the app. Never fails the turn.
   */
  private async learned(capture: CaptureResult, use: boolean, fixed: Map<string, AppKnowledge>): Promise<LearnedKnowledge | null> {
    const memory = this.deps.memory;
    if (!memory) return null;
    try {
      await memory.observe(capture);
      if (!use) return null;
      const knowledge = await memory.knowledge(capture);
      const bundle = capture.app.bundleId;
      if (!knowledge || !bundle) return knowledge;
      const app = fixed.get(bundle);
      if (app) return { ...knowledge, app };
      fixed.set(bundle, knowledge.app);
      return knowledge;
    } catch {
      return null;
    }
  }

  /**
   * Passive learning: after a click step on a listed control, what happened. Only clicks after the
   * step appeared count, and only where they were: inside the box and the screen moved on
   * (confirmed), elsewhere (missed), or Wrong spot. A change made with the keyboard teaches nothing.
   */
  private async learn(
    run: Run,
    reason: AdvanceReason,
    action: Action,
    target: ResolvedTarget,
    capture: CaptureResult,
    clickBefore: number,
    shown: Frame | null,
  ): Promise<void> {
    const memory = this.deps.memory;
    if (!memory || target.kind !== "element" || !(action === "click" || action === "double_click" || action === "right_click")) return;
    const element = capture.elements.find((candidate) => candidate.id === target.id);
    if (!element) return;
    let outcome: ControlOutcome | null = null;
    if (reason === "wrongSpot") outcome = "wrong_spot";
    else if (reason === "screenChanged") {
      const click = (await this.inputState())?.click ?? null;
      if (click && click.number > clickBefore) outcome = contains(shown ?? target.frame, click) ? "confirmed" : "missed";
    }
    if (!outcome) return;
    this.deps.log.write("learn", { task: run.id, outcome });
    await memory.record(outcome, element, capture).catch(() => {});
  }

  private resolve(decision: Decision, capture: CaptureResult): { target: ResolvedTarget; source: TargetSource } {
    return resolveTarget(decision, { elements: capture.elements, image: capture.image, shapeAround: this.shapeReader(capture.image) });
  }

  // MARK: A step

  /**
   * Shows a step and waits until it's done: the screen moved on, Next, Wrong spot, a message, or a
   * resize that left its box nowhere to go (`shown` false when that happened before it showed).
   */
  private async present(
    run: Run,
    decision: Decision,
    action: Action,
    target: ResolvedTarget,
    placed: TargetSource,
    number: number,
    of: StepShown["of"],
    capture: CaptureResult,
    scroll: ScrollTotals | null,
  ): Promise<{ reason: AdvanceReason; frame: Frame | null; shown: boolean }> {
    const { view, log } = this.deps;
    const manualNext = action === "type" || action === "explain" || target.kind === "none";
    // Taken before the step appears, so even an instant click counts as after it.
    const before = await this.inputState();
    this.check(run);
    // Placed for the window as it is now, which may differ from the screenshot's.
    let initial: Frame | null = null;
    if (target.kind !== "none") {
      const follower = this.follower(run, target, decision, capture, action, before, scroll);
      const start = await follower.start();
      this.check(run);
      if (start.lost) {
        log.write("window changed", { task: run.id, shown: false });
        return { reason: "windowChanged", frame: null, shown: false };
      }
      initial = start.frame;
      if (!initial) log.write("step not drawn", { task: run.id, step: number });
      this.follow(run, number, follower);
    }
    run.phase = "step";
    run.next = false;
    run.wrongSpot = false;
    view.showStatus(null);
    view.showStep({
      number,
      of,
      message: decision.message,
      action,
      consequential: decision.consequential,
      manualNext,
      boxed: target.kind !== "none",
    });
    view.stepNote(null);
    if (target.kind !== "none") view.showBox(initial);
    else view.hideBox();
    log.write("step", { task: run.id, step: number, action, target: placed, from_tour: of !== null && of.index > 1, manual: manualNext });
    this.logShown(run, target.kind !== "none");
    run.line = stepLine(decision.say, decision.message, decision.consequential);
    this.speak(run, run.line);

    const shownAt = this.now();
    const reason = await this.waitForAdvance(run, capture, before, manualNext, action === "type" && target.kind !== "none");
    // The step is over: its box and its voice go.
    const frame = this.stopFollowing() ?? (target.kind !== "none" ? target.frame : null);
    run.line = null;
    view.hideBox();
    view.stepNote(null);
    this.deps.helper.stopSpeech().catch(() => {});
    await this.learn(run, reason, action, target, capture, before?.click?.number ?? 0, frame);
    log.write("advance", { task: run.id, step: number, reason, ms: Math.round(this.now() - shownAt) });
    if (reason === "windowChanged") log.write("window changed", { task: run.id, shown: true });
    return { reason, frame, shown: true };
  }

  /**
   * A typing step waits for Next, since typing changes little, but also ends by itself when the
   * screen really changes, such as a dialog closing after Return (`waitForAdvance`).
   */
  private async waitForAdvance(
    run: Run,
    capture: CaptureResult,
    before: InputState | null,
    manualOnly: boolean,
    typing: boolean,
  ): Promise<AdvanceReason> {
    /** A change seen on the last check: the same one seen again means the app has settled. */
    let pending: string | null = null;
    for (;;) {
      await this.sleep(run, this.deps.pollEveryMs ?? POLL_EVERY_MS);
      this.check(run);
      if (run.wrongSpot) return "wrongSpot";
      if (run.message !== null) return "personSaid";
      if (this.following?.follower.relocationNeeded) return "windowChanged";
      if (run.next) return "userConfirmed";
      if (manualOnly && !typing) continue;
      // Only after the person did something: live content such as an incoming chat message must
      // not cost a new answer.
      const input = await this.inputState();
      this.check(run);
      if (!input || !before || input.count === before.count) {
        pending = null;
        continue;
      }
      const change = await this.changeSince(capture, input, before, typing);
      this.check(run);
      if (change === null) {
        pending = null;
        continue;
      }
      // The screen is moving on: this step's highlight no longer applies.
      this.following?.follower.screenMovedOn();
      if (pending === change) return "screenChanged";
      pending = change;
    }
  }

  /**
   * What changed on screen since the capture, as a key to compare with the next check, or null
   * when nothing counts. Any change counts after a click on the highlight; after a click
   * elsewhere only a real change of screen does, since busy apps update small things all the
   * time; a typing step counts only something closing.
   */
  private async changeSince(capture: CaptureResult, input: InputState, before: InputState, typing: boolean): Promise<string | null> {
    const general = await this.screenCheck("general");
    if (!general || general.reason === "unreadable") return null;
    // An app that draws its own screen (a game's menu) has no structure to fingerprint: the
    // words on screen decide.
    if (general.major && general.reason === "words") return typing ? null : "words";
    const fingerprint = general.fingerprint;
    const changed = capture.fingerprint === undefined || fingerprint === null ? general.major : fingerprint !== capture.fingerprint;
    if (!changed) return null;
    const click = input.click;
    const shown = this.following?.follower.lastShown ?? null;
    const outside = click !== null && click.number > (before.click?.number ?? 0) && !(shown && contains(shown, click));
    if (outside && !general.major) return null;
    if (typing) {
      const closing = await this.screenCheck("typing");
      if (!closing?.major) return null;
    }
    return String(fingerprint ?? general.reason);
  }

  private async waitForReply(run: Run): Promise<string> {
    run.reply = null;
    for (;;) {
      await this.sleep(run, this.deps.pollEveryMs ?? POLL_EVERY_MS);
      this.check(run);
      if (run.reply !== null) {
        const reply = run.reply;
        run.reply = null;
        return reply;
      }
      if (run.message !== null) {
        const message = run.message;
        run.message = null;
        return message;
      }
    }
  }

  /**
   * True when the person acted after the screenshot was taken and the answer no longer fits: the
   * screen really changed, or the control it points at is gone. Without input nothing is
   * checked, so apps that update by themselves never cost a second answer.
   */
  private async isOutOfDate(target: ResolvedTarget, inputBefore: number | null): Promise<boolean> {
    if (inputBefore === null) return false;
    const input = await this.inputState();
    if (!input || input.count === inputBefore) return false;
    if ((await this.screenCheck("general"))?.major) return true;
    if (target.kind !== "element") return false;
    try {
      return frameOf(await this.deps.helper.elementFrame(target.id)) === null;
    } catch {
      return false;
    }
  }

  /**
   * Tells Claude where the highlight actually was (the overlay may have moved its box) and that
   * the person said it was wrong, with what the tour hadn't shown yet (`handleWrongSpot`).
   */
  private wrongSpotNote(run: Run, history: HistoryEntry[], shown: Frame | null, capture: CaptureResult, rest: readonly TourItem[]): void {
    if (rest.length > 0) history.push({ kind: "note", text: `Not yet explained: ${names(rest)}` });
    let note = "The person said the highlight for that step was in the wrong place.";
    if (shown) {
      const pixels = pixelRect(shown, capture.image);
      note +=
        ` It was drawn at x=${Math.trunc(pixels.x)}, y=${Math.trunc(pixels.y)}, width=${Math.trunc(pixels.width)}, ` +
        `height=${Math.trunc(pixels.height)} in screenshot pixels.`;
    }
    note += " Look again and point at the right thing; don't choose that spot or that element again.";
    history.push({ kind: "note", text: note });
    this.deps.log.write("wrong spot", { task: run.id });
  }

  // MARK: Ending

  private finish(run: Run, message: string, say: string, outcome: "done" | "cannot_help"): void {
    const { view } = this.deps;
    run.phase = "ended";
    view.showStatus(null);
    view.clearBox();
    view.showAnswer(message, outcome);
    this.logShown(run, false);
    this.remember(run.goal, outcome === "done" ? message : `Not completed: ${message}`);
    // A finished task is said; one that couldn't be done only when Claude wrote what to say.
    if (outcome === "done" || say.trim().length > 0) this.speak(run, stepLine(say, message, false));
    this.echoCancelling(ECHO_AFTER_ANSWER_MS);
  }

  /** Ends the request with a problem shown (not said), as the Swift app's `fail`. */
  private stopWith(run: Run, message: string): void {
    run.phase = "ended";
    this.deps.view.clearBox();
    this.deps.view.showStatus(null);
    this.deps.view.showError(message);
    this.deps.helper.stopSpeech().catch(() => {});
    this.remember(run.goal, `Not completed: ${message}`);
    this.echoCancelling(ECHO_AFTER_CLEAR_MS);
  }

  private fail(run: Run, error: unknown): void {
    const stage = error instanceof StageError ? error.stage : "unknown";
    const cause = error instanceof StageError ? error.cause : error;
    if (cause instanceof GuideModelError && cause.kind === "aborted") return;
    this.deps.log.write("task failed", { task: run.id, stage, code: errorCode(cause) });
    this.stopWith(run, messageFor(cause));
    if (cause instanceof HelperError && cause.code === "no_permission") this.deps.onNeedsPermission?.();
  }

  private remember(goal: string, outcome: string): void {
    this.conversation = [...this.conversation, { kind: "earlier" as const, request: goal, outcome }].slice(-MAX_EARLIER);
  }

  /** Stops the request in progress (its waits wake and end), its box following and its Claude call. */
  private end(): void {
    const run = this.run;
    this.run = undefined;
    if (run) {
      run.phase = "ended";
      run.turn?.abort();
      run.wake?.();
    }
    this.stopFollowing();
  }

  private check(run: Run): void {
    if (this.run !== run) throw new Stopped();
  }

  /** Waits, or less when woken (Next, a message, a reply, Stop). */
  private sleep(run: Run, delay: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (run.wake === done) run.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, delay);
      run.wake = done;
    });
  }

  private logShown(run: Run, box: boolean): void {
    if (run.shownLogged) return;
    run.shownLogged = true;
    this.deps.log.write("first", { task: run.id, source: run.source, shown_ms: Math.round(this.now() - run.started), box });
  }

  // MARK: Helper calls

  private async inputState(): Promise<InputState | null> {
    try {
      const value = (await this.deps.helper.inputState()) as Partial<InputState> | null;
      if (!value || typeof value.count !== "number") return null;
      const click = value.click;
      const usable = click && typeof click.x === "number" && typeof click.y === "number" && typeof click.number === "number";
      return { count: value.count, click: usable ? click : null, scroll: scrollTotals(value.scroll) };
    } catch {
      return null;
    }
  }

  /** The verdict, logged once per change of result (counts and the rule only). */
  private async screenCheck(use: "general" | "typing"): Promise<ScreenCheck | null> {
    let value: Partial<ScreenCheck> | null;
    try {
      value = (await this.deps.helper.screenCheck(use)) as Partial<ScreenCheck> | null;
    } catch {
      return null;
    }
    if (!value || typeof value.major !== "boolean" || typeof value.reason !== "string") return null;
    const check: ScreenCheck = {
      major: value.major,
      reason: value.reason,
      shared: typeof value.shared === "number" ? value.shared : 0,
      total: typeof value.total === "number" ? value.total : 0,
      fingerprint: typeof value.fingerprint === "number" ? value.fingerprint : null,
    };
    const line = `${use} ${check.major} ${check.reason} ${check.shared} ${check.total}`;
    if (line !== this.lastScreenCheck) {
      this.lastScreenCheck = line;
      this.deps.log.write("screen check", { use, major: check.major, reason: check.reason, shared: check.shared, total: check.total });
    }
    return check;
  }

  private speak(run: Run, line: string): void {
    if (line.length === 0 || !(this.deps.speakSteps?.() ?? true)) return;
    const before = this.now();
    this.deps.helper
      .say(line)
      .then(() => {
        if (this.run !== run) return;
        this.deps.log.write("speech", {
          task: run.id,
          start_ms: Math.round(this.now() - before),
          from_request_ms: Math.round(this.now() - run.started),
        });
      })
      .catch((error: unknown) => this.deps.log.write("speech failed", { task: run.id, code: errorCode(error) }));
  }

  /** Finds a button's drawn shape in the screenshot, decoding it only if a lookup needs it. */
  private shapeReader(image: CaptureResult["image"]): ((words: Frame) => Frame | null) | undefined {
    const decode = this.deps.decodeImage;
    if (!decode) return undefined;
    let bitmap: Bitmap | null | undefined;
    return (words) => {
      if (bitmap === undefined) {
        const decoded = decode(image.jpegBase64);
        // Pixel positions only mean something in a picture of the size the helper reported.
        bitmap = decoded && decoded.width === image.pixelWidth && decoded.height === image.pixelHeight ? decoded : null;
      }
      return bitmap ? shapeBounds(words, bitmap) : null;
    };
  }

  private follower(
    run: Run,
    target: Exclude<ResolvedTarget, { kind: "none" }>,
    decision: { targetElementId: string | null; message: string },
    capture: CaptureResult,
    action: Action,
    before: InputState | null,
    scroll: ScrollTotals | null,
  ): StepFollower {
    const { helper, view, log } = this.deps;
    return new StepFollower(
      target,
      decision,
      { elements: capture.elements, windowFrame: isUsableFrame(capture.windowFrame) ? capture.windowFrame : null },
      {
        elementFrame: (id) => helper.elementFrame(id),
        windowFrame: () => helper.windowFrame(),
        inputState: () => this.inputState(),
        readText: () => helper.readText(),
      },
      {
        action,
        clickBefore: before?.click?.number ?? 0,
        scrollAtCapture: scroll,
        showBox: (frame) => {
          if (this.run === run) view.showBox(frame);
        },
        note: (note) => {
          if (this.run === run) view.stepNote(note);
        },
        log: (event, fields) => log.write(event, { task: run.id, ...fields }),
        now: this.now,
      },
    );
  }

  /**
   * Keeps the box on its target while the step shows (`StepFollower`). A control the app is
   * rebuilding (Chromium apps do it often) keeps its box for a moment, and shows again once the
   * helper finds it again. Once the screen starts moving on, the box stays hidden.
   */
  private follow(run: Run, step: number, follower: StepFollower): void {
    this.stopFollowing();
    let inFlight = false;
    let failures = 0;
    const timer: NodeJS.Timeout = setInterval(async () => {
      const following = this.following;
      if (!following || following.timer !== timer || inFlight || follower.hasMovedOn) return;
      inFlight = true;
      try {
        await follower.tick();
        failures = 0;
        if (follower.relocationNeeded) run.wake?.();
      } catch {
        if (this.following !== following) return;
        failures += 1;
        if (failures >= MAX_FOLLOW_FAILURES) {
          this.deps.log.write("follow stopped", { task: run.id, step, failures });
          this.stopFollowing();
        }
      } finally {
        inFlight = false;
      }
    }, this.deps.followEveryMs ?? FOLLOW_EVERY_MS);
    this.following = { run: run.id, step, timer, follower };
  }

  /** Stops following; returns where the box was last shown. */
  private stopFollowing(): Frame | null {
    const following = this.following;
    if (!following) return null;
    clearInterval(following.timer);
    this.following = undefined;
    const { follower } = following;
    this.deps.log.write("follow", { task: following.run, step: following.step, plan: follower.tracker.plan.kind, ...follower.stats });
    return follower.lastShown;
  }

  /** On now; off after `offAfterMs`, or kept on (undefined) while a request is going. */
  private echoCancelling(offAfterMs: number | undefined): void {
    clearTimeout(this.echoOffTimer);
    this.echoOffTimer = undefined;
    this.deps.helper.setEchoCancelling(true).catch(() => {});
    if (offAfterMs === undefined) return;
    this.echoOffTimer = setTimeout(() => {
      this.echoOffTimer = undefined;
      this.deps.helper.setEchoCancelling(false).catch(() => {});
    }, offAfterMs);
  }
}

/** A failure in one stage of a turn, so the log says where. */
class StageError extends Error {
  constructor(
    readonly stage: "capture" | "ai",
    override readonly cause: unknown,
  ) {
    super(`${stage} failed`);
  }
}

/** A step the person can't use: blank text, or an action with nothing to point at (`problem(with:)`). */
export function problemWith(decision: Decision, action: Action, target: ResolvedTarget): { kind: string; note: string } | null {
  if (decision.message.trim().length === 0) {
    return { kind: "empty_message", note: "Your last step had an empty message. Every step needs a message for the person." };
  }
  if (target.kind === "none" && needsTarget(action)) {
    return {
      kind: "invalid_target",
      note: `The target for "${decision.message}" was not a valid element id or box. Choose a valid one.`,
    };
  }
  return null;
}

/** A step shown in this request: its number, the screen it was given on, and what it pointed at. */
export interface ShownStep {
  step: number;
  fingerprint: number | null;
  target: { key: string; label: string } | null;
}

/** The listed element a decision names, by role and label (ids change between captures). */
export function targetKey(decision: Decision, capture: CaptureResult): ShownStep["target"] {
  const element = decision.targetElementId === null ? undefined : capture.elements.find((candidate) => candidate.id === decision.targetElementId);
  const label = element?.label?.trim().toLowerCase() ?? "";
  if (!element || label.length === 0) return null;
  return { key: `${element.role}\u0000${label}`, label: element.label!.trim() };
}

/**
 * A step that points at the same thing on the same screen as an earlier step, with other steps
 * in between: the person followed that route and came back without reaching the goal, so giving
 * it again goes round in a circle (PictoBlox, 2026-12-14: Add Extension, Hardware, Back, Add
 * Extension again, while the Board menu was on screen). Claude is asked once for another route;
 * if it gives the same step again, that's shown. A wizard's Next or an Add repeated for several
 * items is on a changed screen each time, so it isn't caught.
 */
export function repeatedRoute(
  shown: readonly ShownStep[],
  decision: Decision,
  capture: CaptureResult,
  step: number,
): { kind: string; note: string } | null {
  const target = targetKey(decision, capture);
  const fingerprint = capture.fingerprint ?? null;
  if (!target || fingerprint === null) return null;
  const earlier = shown.find((entry) => entry.fingerprint === fingerprint && entry.target?.key === target.key && entry.step < step - 1);
  if (!earlier) return null;
  return {
    kind: "repeated_route",
    note:
      `You already pointed at "${clean(target.label)}" on this same screen in step ${earlier.step}, and the person came back here ` +
      "without reaching the goal, so that route didn't work. Pointing there again would go round in a circle. Look again at " +
      "everything listed and in the screenshot, including the app's own menus and toolbars, and choose a different route. Only " +
      "if that really is the only way, point at it again and say why it will work this time.",
  };
}

/** An explanation may be about the screen as a whole, and keys need no place, so they may have no target. */
function needsTarget(action: Action): boolean {
  return action !== "press_keys" && action !== "explain";
}

/** Records a step that was shown, and what Overlay said aloud with it. */
function appendStep(history: HistoryEntry[], decision: Decision, advance: AdvanceReason): void {
  history.push({ kind: "step", instruction: decision.message, advance });
  const said = decision.say.trim();
  if (said.length > 0) history.push({ kind: "said", text: said });
}

/**
 * The window was resized and the box can't be placed in the new layout, so Claude is asked again
 * for this item and any it hadn't explained yet (`handleWindowChange`).
 */
function windowChanged(history: HistoryEntry[], decision: Decision, shown: boolean, rest: readonly TourItem[]): void {
  if (shown) appendStep(history, decision, "windowChanged");
  const more = rest.length > 1 ? ` Not yet explained: ${names(rest)}` : "";
  history.push({
    kind: "note",
    text: `The window was resized, so earlier positions no longer apply. Point at "${decision.message}" again in the new layout and continue.${more}`,
  });
}

/** `input.state` → `scroll`, when it's all there. */
function scrollTotals(value: unknown): ScrollTotals | null {
  const totals = value as Partial<ScrollTotals> | null | undefined;
  if (!totals) return null;
  const numbers = [totals.events, totals.keyEvents, totals.impreciseEvents, totals.dx, totals.dy];
  if (!numbers.every((number) => typeof number === "number" && Number.isFinite(number))) return null;
  const since = totals.msSinceLast;
  return {
    events: totals.events as number,
    keyEvents: totals.keyEvents as number,
    impreciseEvents: totals.impreciseEvents as number,
    dx: totals.dx as number,
    dy: totals.dy as number,
    msSinceLast: typeof since === "number" && Number.isFinite(since) ? since : null,
  };
}

function names(items: readonly TourItem[]): string {
  return items.map((item) => item.message).join(" | ");
}

function contains(frame: Frame, point: { x: number; y: number }): boolean {
  return point.x >= frame.x && point.x <= frame.x + frame.width && point.y >= frame.y && point.y <= frame.y + frame.height;
}

function errorCode(error: unknown): string {
  if (error instanceof HelperError) return error.code;
  if (error instanceof GuideModelError) return error.status ? `${error.kind}_${error.status}` : error.kind;
  return "unknown";
}

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,154}$/;

/** What the panel says. Plain words, no screen content. */
export function messageFor(error: unknown): string {
  if (error instanceof HelperError) {
    switch (error.code) {
      case "no_permission":
        return "Overlay needs Accessibility and Screen Recording permission. Allow it in System Settings → Privacy & Security, then ask again.";
      case "no_target":
        return "There's no app to read. Click the app you want help with, then ask again.";
      case "app_blocked":
        // The helper's message is the blocked app's bundle id; anything else isn't shown.
        return `Overlay isn't allowed to read ${BUNDLE_ID.test(error.message) ? error.message : "this app"}.`;
      case "password_entry":
        return "Finish typing your password, then ask again. Overlay doesn't look at the screen until then.";
      case "busy":
        return "Overlay is still reading the screen. Try again in a moment.";
      case "timeout":
        return "Reading the screen took too long. Try again.";
      case "not_running":
      case "helper_exited":
      case "protocol_mismatch":
        return "Overlay's helper isn't running, so it can't read the screen.";
      default:
        return "Overlay couldn't read the screen. Try again.";
    }
  }
  if (error instanceof GuideModelError) {
    switch (error.kind) {
      case "auth":
        return "Claude didn't accept the API key. Check it in Settings → API Key.";
      case "rate_limited":
        return "Claude is busy right now. Try again in a moment.";
      case "network":
        return "Can't reach Claude. Check the internet connection.";
      case "refused":
        return "Claude declined this request.";
      default:
        return "Claude's answer didn't come through. Try again.";
    }
  }
  return "Something went wrong. Try again.";
}
