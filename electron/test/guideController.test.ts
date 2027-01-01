import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuideModelError, type GuideInput, type GuideModel, type GuideOutput } from "../src/main/guide/claude";
import type { AppMemoryLike, ControlOutcome, LearnedKnowledge } from "../src/main/guide/appMemory";
import { areaFromStroke } from "../src/main/guide/focusArea";
import { GuideController, TOUR_DONE, repeatedRoute, targetKey, type GuideDeps, type GuideHelper, type GuideView, type ShownStep, type StepShown } from "../src/main/guide/guideController";
import { HelperError } from "../src/main/helper/helperClient";
import { MemoryLog } from "../src/main/timingLog";
import { NO_SCROLL } from "../src/main/guide/scrollFollow";
import type { CaptureResult, Frame, InputState, ScreenCheck } from "../src/shared/protocol";

const SAVE_FRAME = { x: 640, y: 120, width: 80, height: 28 };
const WINDOW = { x: 0, y: 0, width: 1512, height: 982 };
const REQUEST = "how do I save my vacation photos";
const LABEL = "Save Vacation Album";
const MESSAGE = "Click Save Vacation Album at the top.";
const DONE = "Your vacation album is saved.";
const FINGERPRINT = 77;

function captureResult(): CaptureResult {
  return {
    app: { name: "Vacation Album Maker", bundleId: "com.example.albums", version: "10" },
    windowTitle: "Library",
    windowFrame: { ...WINDOW },
    elements: [
      { id: "e1", role: "AXButton", label: LABEL, frame: { ...SAVE_FRAME }, enabled: true, secure: false },
      { id: "e2", role: "AXTextField", label: "Search", frame: { x: 10, y: 10, width: 200, height: 22 }, enabled: true, secure: false },
    ],
    image: { jpegBase64: "/9j/AAAA", pixelWidth: 3024, pixelHeight: 1964, frame: { x: 0, y: 0, width: 1512, height: 982 } },
    fingerprint: FINGERPRINT,
    timing: { treeMs: 40, captureMs: 150, ocrMs: 0 },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const output = (text: string): GuideOutput => ({ text, ms: 4_800, inputTokens: 8_500, outputTokens: 120, cacheReadTokens: 0, stopReason: "end_turn" });
/** A step: by default a click on Save. */
const answer = (elementId: string | null, extra: object = {}) =>
  output(
    JSON.stringify({
      status: "step",
      action: "click",
      target_element_id: elementId,
      target_box: null,
      message: MESSAGE,
      say: "Click Save, at the top.",
      consequential: false,
      outline: null,
      tour: null,
      ...extra,
    }),
  );
const explain = (elementId: string | null, extra: object = {}) => answer(elementId, { action: "explain", ...extra });
const done = (extra: object = {}) => answer(null, { status: "done", action: null, message: DONE, say: "All saved.", ...extra });

class FakeView implements GuideView {
  calls: string[] = [];
  boxes: Array<Frame | null> = [];
  steps: StepShown[] = [];
  questions: string[] = [];
  answers: string[] = [];
  outcomes: string[] = [];
  errors: string[] = [];
  apps: Array<string | undefined> = [];
  showStatus(status: string | null, appName?: string) {
    this.calls.push(`status:${status}`);
    if (status === "thinking") this.apps.push(appName);
  }
  showStep(step: StepShown) {
    this.calls.push("step");
    this.steps.push(step);
  }
  showQuestion(message: string) {
    this.calls.push("question");
    this.questions.push(message);
  }
  showAnswer(message: string, outcome: string) {
    this.calls.push("answer");
    this.answers.push(message);
    this.outcomes.push(outcome);
  }
  showError(message: string) {
    this.calls.push("error");
    this.errors.push(message);
  }
  showBox(frame: Frame | null) {
    this.calls.push(frame ? "box" : "box:hidden");
    this.boxes.push(frame);
  }
  hideBox() {
    this.calls.push("hideBox");
  }
  prepareBox() {
    this.calls.push("prepareBox");
  }
  clearBox() {
    this.calls.push("clearBox");
  }
  notes: Array<string | null> = [];
  stepNote(note: string | null) {
    this.notes.push(note);
  }
}

class FakeHelper implements GuideHelper {
  calls: string[] = [];
  frames = new Map<string, Frame | null>([["e1", { ...SAVE_FRAME }]]);
  window: Frame | null = { ...WINDOW };
  /** The person's clicks and keys (counts) and their latest click. */
  input: InputState = { count: 0, click: null, scroll: null };
  /** What `text.read` finds on screen. */
  words: Array<{ text: string; frame: Frame }> = [];
  /** The app's screen compared with the latest capture. */
  screen: ScreenCheck = { major: false, reason: "none", shared: 9, total: 9, fingerprint: FINGERPRINT };
  captureImpl: () => Promise<unknown> = async () => captureResult();
  capture() {
    this.calls.push("capture");
    return this.captureImpl();
  }
  /** Where each element can be seen (its scroll area); none: nothing clips it. */
  visible = new Map<string, Frame>();
  async elementFrame(id: string) {
    this.calls.push(`frame:${id}`);
    return { frame: this.frames.has(id) ? this.frames.get(id) : null, visible: this.visible.get(id) ?? null };
  }
  async windowFrame() {
    this.calls.push("window");
    return { frame: this.window };
  }
  async inputState() {
    return { ...this.input };
  }
  async readText() {
    this.calls.push("read");
    return { words: this.words.map((word) => ({ ...word })) };
  }
  async screenCheck(use: string) {
    this.calls.push(`check:${use}`);
    return { ...this.screen };
  }
  async say(text: string) {
    this.calls.push(`say:${text}`);
    return {};
  }
  async stopSpeech() {
    this.calls.push("stopSpeech");
    return {};
  }
  async setEchoCancelling(on: boolean) {
    this.calls.push(`echo:${on}`);
    return {};
  }
  /** The person clicks at a point and the screen changes as given. */
  act(point: { x: number; y: number }, screen: Partial<ScreenCheck> = {}) {
    const number = (this.input.click?.number ?? 0) + 1;
    this.input = { count: this.input.count + 1, click: { ...point, number }, scroll: this.input.scroll };
    this.screen = { ...this.screen, ...screen };
  }
}

function setup(
  decide: (signal?: AbortSignal, input?: GuideInput) => Promise<GuideOutput>,
  modelAvailable = true,
  speakSteps = true,
  decodeImage?: (jpegBase64: string) => { width: number; height: number; data: Uint8Array } | null,
  extra: Partial<GuideDeps> = {},
) {
  const helper = new FakeHelper();
  const view = new FakeView();
  const log = new MemoryLog();
  const inputs: GuideInput[] = [];
  const model: GuideModel = {
    model: "claude-haiku-5-5",
    decide: (input, signal) => {
      inputs.push(input);
      return decide(signal, input);
    },
  };
  const needsPermission = vi.fn();
  const guide = new GuideController({
    helper,
    view,
    log,
    model: () => (modelAvailable ? model : null),
    onNeedsPermission: needsPermission,
    speakSteps: () => speakSteps,
    decodeImage,
    ...extra,
  });
  return { helper, view, log, guide, needsPermission, inputs };
}

/** Answers in turn; the last one repeats. */
function answers(...list: GuideOutput[]) {
  let index = 0;
  return async () => list[Math.min(index++, list.length - 1)]!;
}

/** Lets the session run up to its next wait. */
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

const logged = (log: MemoryLog, pattern: RegExp) => log.lines.some((line) => pattern.test(line));
const ON_SAVE = { x: 660, y: 130 };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("GuideController: a step", () => {
  it("puts the box on the helper's frame for the element Claude named, not on anything Claude says", async () => {
    const { guide, view } = setup(async () => answer("e1", { frame: { x: 1, y: 1, width: 1, height: 1 } }));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes[0]).toEqual(SAVE_FRAME);
    expect(view.steps).toEqual([
      { number: 1, of: null, message: MESSAGE, action: "click", consequential: false, manualNext: false, boxed: true },
    ]);
    expect(guide.phase).toBe("step");
    // The old box hides at once; the overlay is made after the capture, while Claude thinks.
    expect(view.calls.slice(0, 7)).toEqual(["hideBox", "status:looking", "prepareBox", "status:thinking", "status:null", "step", "box"]);
    guide.clear();
    await task;
    expect(guide.phase).toBe("idle");
  });

  it("says which app it read while Claude thinks (the panel shows \"…in Vacation Album Maker\")", async () => {
    const { guide, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.apps).toEqual(["Vacation Album Maker"]);
    guide.clear();
    await task;
  });

  it("a click step with an unknown element is asked for again once, then shown without a box", async () => {
    const { guide, view, log, inputs } = setup(async () => answer("e999"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history).toContainEqual({
      kind: "note",
      text: `The target for "${MESSAGE}" was not a valid element id or box. Choose a valid one.`,
    });
    expect(view.boxes).toEqual([]);
    expect(view.steps[0]).toMatchObject({ boxed: false, manualNext: true });
    expect(logged(log, /answer task=1 turn=1 status=step action=click element=unknown box=false target=none/)).toBe(true);
    expect(logged(log, /step invalid task=1 problem=invalid_target/)).toBe(true);
    guide.clear();
    await task;
  });

  it("an explanation of the whole screen has no box, and the overlay is kept for the next one", async () => {
    const { guide, view } = setup(async () => explain(null));
    const task = guide.ask(REQUEST, "voice");
    await settle();
    expect(view.boxes).toEqual([]);
    expect(view.steps[0]).toMatchObject({ action: "explain", boxed: false, manualNext: true });
    expect(view.calls.slice(-3)).toEqual(["status:null", "step", "hideBox"]);
    guide.clear();
    await task;
  });

  it("says the spoken line after the box is up, and logs when speaking started", async () => {
    const { guide, helper, view, log } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(helper.calls).toContain("say:Click Save, at the top.");
    expect(view.calls.indexOf("box")).toBeGreaterThanOrEqual(0);
    expect(logged(log, / speech task=1 start_ms=\d+ from_request_ms=\d+/)).toBe(true);
    guide.clear();
    await task;
  });

  it("a step that makes a real change says so, in the same words every time", async () => {
    const { guide, helper, view } = setup(async () => answer("e1", { consequential: true, say: "Now hit Save." }));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.steps[0]).toMatchObject({ consequential: true });
    expect(helper.calls).toContain("say:Now hit Save. Just so you know, this makes a real change, so check before you go on.");
    guide.clear();
    await task;
  });

  it("with Read steps aloud off, the step shows but nothing is said", async () => {
    const { guide, helper, view, log } = setup(answers(answer("e1"), done()), true, false);
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes[0]).toEqual(SAVE_FRAME);
    guide.next();
    await task;
    expect(view.answers).toEqual([DONE]);
    expect(helper.calls.some((call) => call.startsWith("say:"))).toBe(false);
    expect(logged(log, / speech task=/)).toBe(false);
  });
});

describe("GuideController: moving on", () => {
  it("a click on the highlight that changes the screen moves the step on by itself", async () => {
    const { guide, helper, view, log, inputs } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.act(ON_SAVE, { fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(500);
    // The screen started changing: the box goes at once…
    expect(view.boxes.at(-1)).toBeNull();
    expect(inputs).toHaveLength(1);
    // …and the same change seen again means the app has settled: Claude is asked for the next step.
    await vi.advanceTimersByTimeAsync(500);
    await task;
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history).toEqual([
      { kind: "step", instruction: MESSAGE, advance: "screenChanged" },
      { kind: "said", text: "Click Save, at the top." },
    ]);
    expect(view.answers).toEqual([DONE]);
    expect(view.outcomes).toEqual(["done"]);
    expect(logged(log, /advance task=1 step=1 reason=screenChanged ms=1000/)).toBe(true);
    expect(logged(log, /task task=1 outcome=done steps=1 ai_calls=2/)).toBe(true);
  });

  it("without the person doing anything, a screen that changes by itself never moves a step on", async () => {
    const { guide, helper, inputs } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.screen = { ...helper.screen, major: true, reason: "similarity", fingerprint: 91 }; // a chat message arrived
    await vi.advanceTimersByTimeAsync(5_000);
    expect(inputs).toHaveLength(1);
    expect(guide.phase).toBe("step");
    expect(helper.calls).not.toContain("check:general"); // not even checked: no input, no work
    guide.clear();
    await task;
  });

  it("after a click elsewhere, only a real change of screen counts", async () => {
    const { guide, helper, view, inputs } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.act({ x: 50, y: 900 }, { fingerprint: 88 }); // a small update somewhere else
    await vi.advanceTimersByTimeAsync(2_000);
    expect(inputs).toHaveLength(1);
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    helper.screen = { ...helper.screen, major: true, reason: "similarity", fingerprint: 89 }; // a new page
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(inputs).toHaveLength(2);
  });

  it("an explanation waits for Next however much the screen changes, and Next is instant", async () => {
    const { guide, helper, inputs } = setup(answers(explain("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.act(ON_SAVE, { major: true, reason: "similarity", fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(inputs).toHaveLength(1);
    guide.next();
    await settle();
    await task;
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history[0]).toEqual({ kind: "step", instruction: MESSAGE, advance: "userConfirmed" });
  });

  it("a typing step moves on by itself only when something closes", async () => {
    const field = { x: 20, y: 20 };
    const { guide, helper, view, inputs } = setup(answers(answer("e2", { action: "type" }), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.steps[0]).toMatchObject({ action: "type", manualNext: true });
    helper.act(field, { fingerprint: 88 }); // typed letters change the fingerprint
    await vi.advanceTimersByTimeAsync(2_000);
    expect(inputs).toHaveLength(1);
    helper.act(field, { major: true, reason: "popup", fingerprint: 90 }); // Return closed the dialog
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(inputs).toHaveLength(2);
    expect(helper.calls).toContain("check:typing");
  });

  it("an answer for a screen the person already left is never shown; Claude looks again", async () => {
    let helperRef: FakeHelper | undefined;
    let calls = 0;
    const { guide, helper, view, log, inputs } = setup(async () => {
      calls += 1;
      if (calls === 1) helperRef?.act({ x: 50, y: 900 }, { major: true, reason: "title", fingerprint: 5 });
      return answer("e1");
    });
    helperRef = helper;
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history[0]).toMatchObject({ kind: "note" });
    expect(view.steps).toHaveLength(1);
    expect(logged(log, /answer discarded task=1 reason=screen_changed/)).toBe(true);
    guide.clear();
    await task;
  });
});

describe("GuideController: explanation tours", () => {
  const tourAnswer = explain("e1", {
    message: "Save keeps your album.",
    tour: [
      { message: "Search finds a photo.", say: "Search is up top.", target_element_id: "e2", target_box: null },
      { message: "The whole screen.", say: "", target_element_id: null, target_box: null },
    ],
  });

  it("shows every item one by one on Next, without asking Claude or reading the screen again", async () => {
    const { guide, helper, view, log, inputs } = setup(answers(tourAnswer));
    const task = guide.ask("explain this screen", "voice");
    await settle();
    expect(view.steps[0]).toMatchObject({ number: 1, of: { index: 1, total: 3 }, message: "Save keeps your album.", boxed: true });
    guide.next();
    await settle();
    expect(view.steps[1]).toMatchObject({ number: 2, of: { index: 2, total: 3 }, message: "Search finds a photo.", action: "explain" });
    expect(view.boxes.at(-1)).toEqual({ x: 10, y: 10, width: 200, height: 22 });
    expect(helper.calls).toContain("say:Search is up top.");
    guide.next();
    await settle();
    expect(view.steps[2]).toMatchObject({ of: { index: 3, total: 3 }, boxed: false });
    guide.next();
    await task;
    expect(view.answers).toEqual([TOUR_DONE]);
    expect(inputs).toHaveLength(1);
    expect(helper.calls.filter((call) => call === "capture")).toHaveLength(1);
    expect(logged(log, /tour started task=1 items=3/)).toBe(true);
    expect(logged(log, /step task=1 step=2 action=explain target=tree from_tour=true manual=true/)).toBe(true);
  });

  it("when the screen changed, Claude is asked again with what's left to explain", async () => {
    const { guide, helper, inputs } = setup(answers(tourAnswer, done()));
    const task = guide.ask("explain this screen", "voice");
    await settle();
    helper.screen = { ...helper.screen, major: true, reason: "popup" };
    guide.next();
    await settle();
    await task;
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history.at(-1)).toEqual({
      kind: "note",
      text: "The screen changed during the explanation. Not yet explained: Search finds a photo. | The whole screen.",
    });
  });
});

describe("GuideController: talking to it", () => {
  it("asks the person when it needs a decision, and goes on with their answer", async () => {
    const question = answer(null, { status: "ask_user", action: null, message: "Which album?", say: "Which album do you mean?" });
    const { guide, helper, view, inputs } = setup(answers(question, done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(guide.phase).toBe("question");
    expect(view.questions).toEqual(["Which album?"]);
    expect(helper.calls).toContain("say:Which album do you mean?");
    guide.reply("the beach one");
    await settle();
    await task;
    expect(inputs[1]!.history).toEqual([{ kind: "reply", question: "Which album?", answer: "the beach one" }]);
  });

  it("a message during a step ends it, and Claude goes on with it", async () => {
    const { guide, log, inputs } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.tell("skip saving, I'll do it later");
    await settle();
    await task;
    expect(inputs[1]!.history).toEqual([
      { kind: "step", instruction: MESSAGE, advance: "personSaid" },
      { kind: "said", text: "Click Save, at the top." },
      { kind: "personSaid", text: "skip saving, I'll do it later" },
    ]);
    expect(logged(log, /person message task=1/)).toBe(true);
  });

  it("a message while Claude is writing cancels that answer; it's never shown", async () => {
    const first = deferred<GuideOutput>();
    const signals: Array<AbortSignal | undefined> = [];
    const { guide, view, inputs } = setup((signal) => {
      signals.push(signal);
      return signals.length === 1 ? first.promise : Promise.resolve(done());
    });
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.tell("actually, the other album");
    expect(signals[0]?.aborted).toBe(true);
    first.reject(new GuideModelError("aborted"));
    await task;
    expect(view.steps).toEqual([]);
    expect(inputs[1]!.history).toEqual([{ kind: "personSaid", text: "actually, the other album" }]);
  });

  it("Wrong spot tells Claude where the highlight really was", async () => {
    const { guide, inputs, log } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.wrongSpot();
    await settle();
    await task;
    expect(inputs[1]!.history.at(-1)).toEqual({
      kind: "note",
      text:
        "The person said the highlight for that step was in the wrong place. It was drawn at x=1280, y=240, width=160, " +
        "height=56 in screenshot pixels. Look again and point at the right thing; don't choose that spot or that element again.",
    });
    expect(logged(log, /wrong spot task=1/)).toBe(true);
  });

  it("Show me again says the step again", async () => {
    const { guide, helper } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.repeat();
    await settle();
    expect(helper.calls.filter((call) => call === "say:Click Save, at the top.")).toHaveLength(2);
    guide.clear();
    await task;
  });

  it("Claude saying it can't help ends the request with its reason, said aloud", async () => {
    const cannot = answer(null, { status: "cannot_help", action: null, message: "There's no Export here.", say: "I looked in File and Share." });
    const { guide, helper, view } = setup(answers(cannot));
    await guide.ask(REQUEST, "typed");
    expect(view.answers).toEqual(["There's no Export here."]);
    expect(view.outcomes).toEqual(["cannot_help"]);
    expect(helper.calls).toContain("say:I looked in File and Share.");
    expect(guide.phase).toBe("ended");
  });

  it("a follow-up knows the earlier requests; closing the panel forgets them", async () => {
    const { guide, inputs } = setup(async () => done());
    await guide.ask(REQUEST, "typed");
    await guide.ask("and share it", "voice");
    expect(inputs[1]!.history).toEqual([{ kind: "earlier", request: REQUEST, outcome: DONE }]);
    guide.clear();
    await guide.ask("something else", "typed");
    expect(inputs[2]!.history).toEqual([]);
  });

  it("an outline is kept once, so later steps follow it", async () => {
    const { guide, inputs } = setup(answers(explain(null, { outline: ["Toolbar", "Sidebar"] }), explain(null, { outline: ["Other"] }), done()));
    const task = guide.ask("explain the toolbar and the sidebar", "typed");
    await settle();
    guide.next();
    await settle();
    guide.next();
    await task;
    const outlines = inputs[2]!.history.filter((entry) => entry.kind === "outline");
    expect(outlines).toEqual([{ kind: "outline", items: ["Toolbar", "Sidebar"] }]);
  });
});

describe("GuideController: following the box", () => {
  it("places the box where the element is now, then follows it every 100 ms while shown", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    const reads = () => helper.calls.filter((call) => call === "frame:e1").length;
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes).toHaveLength(1);
    expect(reads()).toBe(1); // read once before the step showed

    await vi.advanceTimersByTimeAsync(100);
    expect(reads()).toBe(2);
    expect(view.boxes).toHaveLength(1); // didn't move: nothing redrawn

    helper.frames.set("e1", { x: 700, y: 130, width: 80, height: 28 });
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toEqual({ x: 700, y: 130, width: 80, height: 28 });

    // Unreadable (a Chromium app rebuilding its tree): the box stays where it was last seen…
    helper.frames.set("e1", null);
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes).toHaveLength(2);
    // …for about a second, then hides: a control that stays unreadable has usually moved.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(view.boxes.at(-1)).toBeNull();

    helper.frames.set("e1", { x: 10, y: 10, width: 0, height: 0 }); // unusable: still hidden, no redraw
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes).toHaveLength(3);

    helper.frames.set("e1", { ...SAVE_FRAME }); // found again by the helper: shown again
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    guide.clear();
    await task;
  });

  it("a control's box hides at once when its window can't be read (another app came forward)", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.frames.set("e1", null);
    helper.window = null;
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toBeNull();
    guide.clear();
    await task;
  });

  it("an estimated box with no listed control is shown in points and follows the window", async () => {
    // Antigravity and Comet, 2026-12-11: Claude could only name listed ids, so 8 of 9 answers had no box.
    const box = { x: 400, y: 600, width: 300, height: 100 }; // screenshot pixels, 2 per point
    const { guide, helper, view, log } = setup(async () => explain(null, { target_box: box, message: "The chat box is at the bottom." }));
    const task = guide.ask(REQUEST, "voice");
    await settle();
    expect(view.boxes[0]).toEqual({ x: 200, y: 300, width: 150, height: 50 });
    expect(logged(log, / answer task=1 turn=1 status=step action=explain element=none box=true target=screenshot elements=2/)).toBe(true);
    expect(logged(log, / first task=1 source=voice shown_ms=\d+ box=true/)).toBe(true);

    helper.window = { ...WINDOW, x: 30, y: 20 }; // the person moved the window
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toEqual({ x: 230, y: 320, width: 150, height: 50 });
    expect(helper.calls.filter((call) => call.startsWith("frame:"))).toEqual([]); // nothing live to read

    helper.window = { ...WINDOW, width: 1200 }; // resized: the app may have moved things
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toBeNull();
    guide.clear();
    await task;
  });

  it("an estimated area around a listed control is placed on that control and follows it", async () => {
    // Claude's area is a little off; the Save button inside it corrects it.
    const box = { x: 1270, y: 230, width: 200, height: 80 };
    const { guide, helper, view, log } = setup(async () => explain("e1", { target_box: box }));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes[0]).toEqual({ x: 635, y: 115, width: 100, height: 40 });
    expect(logged(log, /target=anchored/)).toBe(true);
    helper.frames.set("e1", { ...SAVE_FRAME, x: SAVE_FRAME.x + 50 });
    await vi.advanceTimersByTimeAsync(250);
    expect(view.boxes.at(-1)).toEqual({ x: 685, y: 115, width: 100, height: 40 });
    guide.clear();
    await task;
    expect(logged(log, /follow task=1 step=1 plan=anchored/)).toBe(true);
  });

  it("the screenshot is decoded only when words need their button's shape", async () => {
    const decode = vi.fn(() => null);
    const { guide } = setup(async () => answer("e1"), true, true, decode);
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.clear();
    await task;
    expect(decode).not.toHaveBeenCalled(); // a listed button needs no picture
  });

  it("Esc clears the box, stops speech and stops following", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.clear();
    await task;
    expect(view.calls.at(-1)).toBe("clearBox");
    expect(helper.calls).toContain("stopSpeech");
    const polls = helper.calls.filter((call) => call.startsWith("frame:")).length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(helper.calls.filter((call) => call.startsWith("frame:")).length).toBe(polls);
  });
});

describe("GuideController: requests and failures", () => {
  it("a new request replaces one still thinking: the old answer never shows", async () => {
    const first = deferred<GuideOutput>();
    const signals: Array<AbortSignal | undefined> = [];
    const { guide, view } = setup((signal) => {
      signals.push(signal);
      return signals.length === 1 ? first.promise : Promise.resolve(done());
    });
    const firstTask = guide.ask("first request", "typed");
    await settle();
    await guide.ask("second request", "typed");
    expect(signals[0]?.aborted).toBe(true);
    first.resolve(answer("e1"));
    await firstTask;
    expect(view.answers).toEqual([DONE]); // only the second request's
    expect(view.boxes).toEqual([]); // the first request's box never appeared
  });

  it("a capture without permission explains it and asks for the permission", async () => {
    const decide = vi.fn(async () => answer("e1"));
    const { guide, helper, view, needsPermission } = setup(decide);
    helper.captureImpl = async () => {
      throw new HelperError("no_permission", "Screen Recording is off", "capture");
    };
    await guide.ask(REQUEST, "typed");
    expect(view.errors[0]).toContain("Screen Recording");
    expect(view.calls).not.toContain("prepareBox"); // no overlay windows for a failed capture
    expect(view.calls).toContain("clearBox");
    expect(needsPermission).toHaveBeenCalledOnce();
    expect(decide).not.toHaveBeenCalled();
    expect(guide.phase).toBe("ended");
  });

  it("a request made during another request's capture waits for it instead of getting busy", async () => {
    const firstCapture = deferred<unknown>();
    const { guide, helper, view } = setup(async () => done());
    let captures = 0;
    let running = 0;
    helper.captureImpl = async () => {
      captures += 1;
      running += 1;
      if (running > 1) throw new HelperError("busy", "A capture is already running.", "capture");
      try {
        return captures === 1 ? await firstCapture.promise : captureResult();
      } finally {
        running -= 1;
      }
    };
    const firstTask = guide.ask("first request", "typed");
    await settle();
    const secondTask = guide.ask("second request", "typed");
    await settle();
    expect(captures).toBe(1); // the second capture hasn't been sent yet
    firstCapture.resolve(captureResult());
    await Promise.all([firstTask, secondTask]);
    expect(captures).toBe(2);
    expect(view.errors).toEqual([]);
    expect(view.answers).toEqual([DONE]); // only the second request's
  });

  it("a blocked app is named by its bundle id; a message that isn't one is never shown", async () => {
    const { guide, helper, view, log } = setup(async () => answer("e1"));
    helper.captureImpl = async () => {
      throw new HelperError("app_blocked", "com.apple.keychainaccess", "capture");
    };
    await guide.ask(REQUEST, "typed");
    expect(view.errors).toEqual(["Overlay isn't allowed to read com.apple.keychainaccess."]);
    expect(logged(log, /task failed task=1 stage=capture code=app_blocked/)).toBe(true);
    helper.captureImpl = async () => {
      throw new HelperError("app_blocked", "secret text <b>here</b>", "capture");
    };
    await guide.ask(REQUEST, "typed");
    expect(view.errors[1]).toBe("Overlay isn't allowed to read this app.");
  });

  it("is busy only while a request is being guided", async () => {
    let during: boolean | undefined;
    const { guide } = setup(async () => ((during = guide.isBusy), answer(null, { status: "done", action: null, message: DONE })));
    expect(guide.isBusy).toBe(false);
    await guide.ask(REQUEST, "typed");
    expect(during).toBe(true);
    expect(guide.isBusy).toBe(false);
  });

  it("while a password is being typed, it says to finish and asks Claude nothing", async () => {
    let asked = 0;
    const { guide, helper, view } = setup(async () => ((asked += 1), answer("e1")));
    helper.captureImpl = async () => {
      throw new HelperError("password_entry", "A password is being typed.", "capture");
    };
    await guide.ask(REQUEST, "typed");
    expect(view.errors).toEqual(["Finish typing your password, then ask again. Overlay doesn't look at the screen until then."]);
    expect(asked).toBe(0);
  });

  it("an invalid capture result is an error, not a crash", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    helper.captureImpl = async () => ({ app: { name: "x" }, elements: "nope" });
    await guide.ask(REQUEST, "typed");
    expect(view.errors).toEqual(["Overlay couldn't read the screen. Try again."]);
  });

  it("no API key: says so and doesn't call Claude", async () => {
    const decide = vi.fn(async () => answer("e1"));
    const { guide, view, log } = setup(decide, false);
    await guide.ask(REQUEST, "typed");
    expect(view.errors[0]).toContain("needs your Claude API key");
    expect(decide).not.toHaveBeenCalled();
    expect(logged(log, /task failed task=1 stage=key/)).toBe(true);
  });

  it("Claude errors become plain messages", async () => {
    const { guide, view } = setup(async () => {
      throw new GuideModelError("auth", 401);
    });
    await guide.ask(REQUEST, "typed");
    expect(view.errors).toEqual(["Claude didn't accept the API key. Check it in Settings → API Key."]);
  });

  it("an answer that isn't the expected JSON is an error", async () => {
    const { guide, view, log } = setup(async () => output("Click the Save button."));
    await guide.ask(REQUEST, "typed");
    expect(view.errors).toEqual(["Overlay couldn't read Claude's answer. Try again."]);
    expect(logged(log, /answer invalid task=1 turn=1 reason=not_json/)).toBe(true);
  });

  it("echo cancelling is on during a request and off 45 s after Overlay spoke", async () => {
    const { guide, helper } = setup(async () => done());
    await guide.ask(REQUEST, "typed");
    expect(helper.calls.filter((call) => call.startsWith("echo:"))).toEqual(["echo:true", "echo:true"]);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(helper.calls).not.toContain("echo:false");
    await vi.advanceTimersByTimeAsync(1);
    expect(helper.calls.at(-1)).toBe("echo:false");
  });

  it("logs timings and counts only: no request, label, answer or spoken text", async () => {
    const { guide, helper, log } = setup(answers(answer("e1"), done()));
    const task = guide.ask(REQUEST, "voice");
    await settle();
    await vi.advanceTimersByTimeAsync(600);
    helper.act(ON_SAVE, { fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    const text = log.lines.join("\n");
    expect(text).toMatch(/capture task=1 turn=1 round_trip_ms=\d+ helper_capture_ms=150 tree_ms=40 ocr_ms=0 bytes=6 elements=2 bundle=com.example.albums/);
    expect(text).toMatch(/ai task=1 turn=1 ms=4800 in_tokens=8500 cache_read=0 out_tokens=120 stop=end_turn model=claude-haiku-5-5/);
    expect(text).toMatch(/answer task=1 turn=1 status=step action=click element=found box=false target=tree elements=2/);
    expect(text).toMatch(/follow task=1 step=1 plan=element polls=\d+ moves=0 gone=1 retired=1 scrolls=0 reads=0/);
    expect(text).toMatch(/screen check use=general major=false reason=none shared=9 total=9/);
    expect(text).toMatch(/answer task=1 turn=2 status=done element=none box=false target=none/);
    for (const secret of ["vacation", "Vacation", "Search", "Click", "Library", "saved", "Save"]) {
      expect(text).not.toMatch(new RegExp(secret));
    }
  });
});

describe("GuideController: the box during a step", () => {
  it("a click inside the box hides it for the rest of the step; Show again brings it back", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes).toEqual([SAVE_FRAME]);
    helper.act(ON_SAVE); // clicked, but nothing changed on screen yet
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    expect(guide.phase).toBe("step");
    expect(view.notes).not.toContain("showAgain");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(view.notes.at(-1)).toBe("showAgain");

    guide.showAgain();
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    expect(view.notes.at(-1)).toBeNull();
    await vi.advanceTimersByTimeAsync(300); // the earlier click doesn't hide it again
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    helper.act(ON_SAVE);
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    guide.clear();
    await task;
  });

  it("a click elsewhere, or inside an explanation's box, leaves the box", async () => {
    const cases: Array<[() => GuideOutput, { x: number; y: number }]> = [
      [() => answer("e1"), { x: 10, y: 900 }],
      [() => explain("e1"), ON_SAVE],
    ];
    for (const [make, point] of cases) {
      const { guide, helper, view } = setup(async () => make());
      const task = guide.ask(REQUEST, "typed");
      await settle();
      helper.act(point);
      await vi.advanceTimersByTimeAsync(300);
      expect(view.boxes).toEqual([SAVE_FRAME]);
      guide.clear();
      await task;
    }
  });

  it("a resize that leaves an estimated area nowhere to go asks Claude again for the new layout", async () => {
    const box = { x: 400, y: 600, width: 300, height: 100 };
    const { guide, helper, view, log, inputs } = setup(answers(explain(null, { target_box: box, message: "The chat box is at the bottom." }), done()));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes[0]).toEqual({ x: 200, y: 300, width: 150, height: 50 });
    helper.window = { ...WINDOW, width: 1200 };
    await vi.advanceTimersByTimeAsync(200);
    expect(view.boxes.at(-1)).toBeNull(); // hidden at once…
    expect(inputs).toHaveLength(1); // …and Claude is asked only once the window holds still
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(inputs).toHaveLength(2);
    expect(inputs[1]!.history).toContainEqual({ kind: "step", instruction: "The chat box is at the bottom.", advance: "windowChanged" });
    const note = inputs[1]!.history.find((entry) => entry.kind === "note");
    expect(note).toMatchObject({ kind: "note", text: expect.stringContaining("The window was resized") });
    expect(logged(log, /window changed task=1 shown=true/)).toBe(true);
  });

  it("a window resized before the step shows: the step never shows and Claude looks again", async () => {
    const box = { x: 400, y: 600, width: 300, height: 100 };
    const { guide, helper, view, inputs } = setup(answers(explain(null, { target_box: box }), done()));
    helper.window = { ...WINDOW, width: 1200 }; // resized while Claude was thinking
    await guide.ask(REQUEST, "typed");
    expect(view.steps).toEqual([]);
    expect(view.answers).toEqual([DONE]);
    expect(inputs[1]!.history.some((entry) => entry.kind === "step")).toBe(false);
    expect(inputs[1]!.history.some((entry) => entry.kind === "note" && entry.text.includes("The window was resized"))).toBe(true);
  });

  it("an area named by words on screen is found again once a resize settles", async () => {
    const { guide, helper, view } = setup(async () => explain(null, { target_box: { x: 1000, y: 400, width: 400, height: 200 }, message: "Albums lists your albums." }));
    helper.captureImpl = async () => {
      const capture = captureResult();
      capture.elements.push({ id: "o1", role: "OCRText", label: "Albums", frame: { x: 520, y: 210, width: 60, height: 16 }, enabled: true, secure: false });
      return capture;
    };
    const task = guide.ask(REQUEST, "typed");
    await settle();
    expect(view.boxes[0]).toEqual({ x: 500, y: 200, width: 200, height: 100 });
    helper.window = { ...WINDOW, width: 1300 };
    helper.words = [{ text: "Albums", frame: { x: 420, y: 210, width: 60, height: 16 } }];
    await vi.advanceTimersByTimeAsync(600);
    expect(helper.calls).toContain("read");
    expect(view.boxes.at(-1)).toEqual({ x: 400, y: 200, width: 200, height: 100 });
    expect(guide.phase).toBe("step");
    guide.clear();
    await task;
  });

  it("the box hides while the person scrolls and comes back on the control once they stop", async () => {
    const { guide, helper, view, log } = setup(async () => answer("e1"));
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL } };
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 3, dy: -60, msSinceLast: 20 } };
    helper.frames.set("e1", { ...SAVE_FRAME, y: SAVE_FRAME.y - 60 });
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 3, dy: -60, msSinceLast: 400 } };
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toEqual({ ...SAVE_FRAME, y: SAVE_FRAME.y - 60 });
    expect(helper.calls).not.toContain("read"); // scrolled before any words could be read to check it against
    guide.clear();
    await task;
    expect(logged(log, /scroll settled task=1 events=3 ms=\d+ plan=element result=live shift=none/)).toBe(true);
  });

  it("a box whose control says it didn't move while the words around it scrolled stays hidden until the scroll returns", async () => {
    // PictoBlox in Comet, 2026-12-14: after each scroll the box came back where the block no longer was.
    const { guide, helper, view, log } = setup(async () => answer("e1"));
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL } };
    const around = (dy: number) =>
      ["Albums", "Photos", "Shared", "Recent"].map((text, index) => ({ text, frame: { x: 600, y: 60 + index * 30 + dy, width: 50, height: 14 } }));
    helper.words = around(0);
    const task = guide.ask(REQUEST, "typed");
    await settle();
    await vi.advanceTimersByTimeAsync(100); // the words around the box are read once
    expect(helper.calls.filter((call) => call === "read")).toHaveLength(1);
    // The content scrolls up 80 points; the helper still reports the control where it was.
    helper.words = around(-80);
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 4, dy: -80, msSinceLast: 20 } };
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 4, dy: -80, msSinceLast: 400 } };
    await vi.advanceTimersByTimeAsync(300);
    expect(view.boxes.at(-1)).toBeNull();
    expect(view.notes.at(-1)).toBe("scrolledAway");
    // Scrolled back to where it was: the box is right again.
    helper.words = around(0);
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 8, dy: 0, msSinceLast: 400 } };
    await vi.advanceTimersByTimeAsync(300);
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    expect(view.notes.at(-1)).toBeNull();
    guide.clear();
    await task;
    expect(logged(log, /scroll settled task=1 events=4 ms=\d+ plan=element result=stale shift=measured scroll_dy=-80 control_dy=0/)).toBe(true);
  });

  it("a control that moved with the words around it after a scroll is shown where it went", async () => {
    const { guide, helper, view, log } = setup(async () => answer("e1"));
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL } };
    const around = (dy: number) =>
      ["Albums", "Photos", "Shared", "Recent"].map((text, index) => ({ text, frame: { x: 600, y: 60 + index * 30 + dy, width: 50, height: 14 } }));
    helper.words = around(0);
    const task = guide.ask(REQUEST, "typed");
    await settle();
    await vi.advanceTimersByTimeAsync(100);
    helper.words = around(-80);
    helper.frames.set("e1", { ...SAVE_FRAME, y: SAVE_FRAME.y - 80 });
    helper.input = { ...helper.input, scroll: { ...NO_SCROLL, events: 4, dy: -80, msSinceLast: 400 } };
    await vi.advanceTimersByTimeAsync(300);
    expect(view.boxes.at(-1)).toEqual({ ...SAVE_FRAME, y: SAVE_FRAME.y - 80 });
    guide.clear();
    await task;
    expect(logged(log, /scroll settled task=1 events=4 ms=\d+ plan=element result=live shift=measured scroll_dy=-80 control_dy=-80/)).toBe(true);
  });

  it("a control Chromium reports as only its sliver still showing at the list's edge counts as scrolled away", async () => {
    // Comet, Wikipedia, 2026-12-12: a link scrolled above the page's top edge was drawn as a thin line there.
    const { guide, helper, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.visible.set("e1", { x: 0, y: 124, width: 1512, height: 600 });
    helper.frames.set("e1", { ...SAVE_FRAME, y: 124, height: 4 }); // 4 of its 28 points, against the top edge
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    expect(view.notes.at(-1)).toBe("scrolledAway");
    // Smaller but in the middle of the list (the app made it smaller): still shown.
    helper.frames.set("e1", { ...SAVE_FRAME, y: 300, height: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toEqual({ ...SAVE_FRAME, y: 300, height: 10 });
    expect(view.notes.at(-1)).toBeNull();
    guide.clear();
    await task;
  });

  it("a control scrolled out of its list hides, and the panel says so until it's back", async () => {
    const { guide, helper, view } = setup(async () => answer("e1"));
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.visible.set("e1", { x: 0, y: 200, width: 1512, height: 600 }); // the list now starts below it
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toBeNull();
    expect(view.notes.at(-1)).toBe("scrolledAway");
    helper.visible.set("e1", { x: 0, y: 100, width: 1512, height: 600 });
    await vi.advanceTimersByTimeAsync(100);
    expect(view.boxes.at(-1)).toEqual(SAVE_FRAME);
    expect(view.notes.at(-1)).toBeNull();
    guide.clear();
    await task;
  });
});

/** App memory that remembers what it was told; its knowledge changes on every call. */
class FakeMemory implements AppMemoryLike {
  observed = 0;
  recorded: Array<{ outcome: ControlOutcome; element: string }> = [];
  calls = 0;
  async observe() {
    this.observed += 1;
  }
  async record(outcome: ControlOutcome, element: { id: string }) {
    this.recorded.push({ outcome, element: element.id });
  }
  async knowledge(): Promise<LearnedKnowledge> {
    this.calls += 1;
    return {
      app: { menus: [{ title: "File", items: [`Export ${this.calls}`] }], confirmedCommands: [] },
      confirmedHere: new Set([`AXButton\u0000${LABEL.toLowerCase()}`]),
    };
  }
}

describe("GuideController: learning the app", () => {
  it("records each screen it reads and gives Claude what was learned, the app part fixed for the request", async () => {
    const memory = new FakeMemory();
    const { guide, helper, inputs, log } = setup(answers(answer("e1"), done()), true, true, undefined, { memory });
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.act(ON_SAVE, { fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(memory.observed).toBe(2);
    expect(inputs[0]!.knowledge?.app.menus[0]!.items).toEqual(["Export 1"]);
    // Kept the same, so the instructions and knowledge are read from the prompt cache.
    expect(inputs[1]!.knowledge?.app).toEqual(inputs[0]!.knowledge?.app);
    expect(inputs[1]!.knowledge?.confirmedHere.size).toBe(1);
    expect(logged(log, /task task=1 outcome=done .*knowledge=on menus=1 commands=0/)).toBe(true);
  });

  it("a click inside the box that moves the screen on confirms the control", async () => {
    const memory = new FakeMemory();
    const { guide, helper, log } = setup(answers(answer("e1"), done()), true, true, undefined, { memory });
    const task = guide.ask(REQUEST, "typed");
    await settle();
    helper.act(ON_SAVE, { fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(memory.recorded).toEqual([{ outcome: "confirmed", element: "e1" }]);
    expect(logged(log, /learn task=1 outcome=confirmed/)).toBe(true);
  });

  it("a click elsewhere that moves the screen on is a miss, and Wrong spot is counted as such", async () => {
    const memory = new FakeMemory();
    const first = setup(answers(answer("e1"), done()), true, true, undefined, { memory });
    let task = first.guide.ask(REQUEST, "typed");
    await settle();
    first.helper.act({ x: 50, y: 900 }, { major: true, reason: "similarity", fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(2_000);
    first.guide.clear();
    await task;
    expect(memory.recorded[0]).toEqual({ outcome: "missed", element: "e1" });

    const second = setup(answers(answer("e1"), done()), true, true, undefined, { memory });
    task = second.guide.ask(REQUEST, "typed");
    await settle();
    second.guide.wrongSpot();
    await settle();
    await task;
    expect(memory.recorded.at(-1)).toEqual({ outcome: "wrong_spot", element: "e1" });
  });

  it("learns nothing from Next, or from a step that only explains", async () => {
    const memory = new FakeMemory();
    const { guide } = setup(answers(answer("e1"), explain("e1"), done()), true, true, undefined, { memory });
    const task = guide.ask(REQUEST, "typed");
    await settle();
    guide.next();
    await settle();
    guide.next();
    await task;
    expect(memory.recorded).toEqual([]);
  });

  it("with learned knowledge turned off, still learns but tells Claude nothing", async () => {
    const memory = new FakeMemory();
    const { guide, inputs, log } = setup(answers(done()), true, true, undefined, { memory, useLearnedKnowledge: () => false });
    await guide.ask(REQUEST, "typed");
    expect(memory.observed).toBe(1);
    expect(inputs[0]!.knowledge ?? null).toBeNull();
    expect(logged(log, /knowledge=off/)).toBe(true);
  });

  it("a memory that fails never stops guidance", async () => {
    const memory = new FakeMemory();
    memory.observe = async () => {
      throw new Error("disk full");
    };
    const { guide, view, inputs } = setup(answers(done()), true, true, undefined, { memory });
    await guide.ask(REQUEST, "typed");
    expect(view.answers).toEqual([DONE]);
    expect(inputs[0]!.knowledge ?? null).toBeNull();
  });
});

describe("GuideController: a question about what the person drew around", () => {
  /** A loop around the Save button (SAVE_FRAME: 640,120 80×28). */
  const aroundSave = () =>
    areaFromStroke(
      Array.from({ length: 40 }, (_, i) => {
        const angle = (i / 39) * 1.9 * Math.PI;
        return { x: 680 + 70 * Math.cos(angle), y: 134 + 40 * Math.sin(angle) };
      }),
    )!;

  it("gives Claude the area, the controls in it and the area enlarged, until a step is shown", async () => {
    const crops: Frame[] = [];
    const cropImage = (_jpeg: string, rect: Frame) => {
      crops.push(rect);
      return "/9j/CROP";
    };
    const { guide, helper, inputs, log } = setup(answers(answer("e1"), done()), true, true, undefined, { cropImage });
    const task = guide.ask("what's this?", "typed", aroundSave());
    await settle();
    helper.act(ON_SAVE, { fingerprint: 88 });
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    const first = inputs[0]!.focus!;
    expect([...first.inside]).toEqual(["e1"]);
    expect(first.cropJpegBase64).toBe("/9j/CROP");
    // The screenshot is 2× (1512 points, 3024 pixels): the area in pixels, the crop a bit bigger.
    expect(first.area).toEqual({ x: 1220, y: 188, width: 280, height: 160 });
    expect(crops[0]!.x).toBeLessThan(1220);
    // After the step, the screen has moved on: the next turn is about the screen as it is.
    expect(inputs[1]!.focus ?? null).toBeNull();
    expect(logged(log, /focus task=1 turn=1 in_shot=true closed=true w=140 h=80 elements=1 crop=true/)).toBe(true);
  });

  it("without a way to crop, sends the area's place alone", async () => {
    const { guide, inputs } = setup(answers(done()));
    await guide.ask("what's this?", "typed", aroundSave());
    expect(inputs[0]!.focus).toMatchObject({ cropJpegBase64: null, area: { x: 1220, y: 188 } });
  });

  it("an area outside the window read is still said, with nothing inside it", async () => {
    const { guide, inputs, log } = setup(answers(done()), true, true, undefined, { cropImage: () => "/9j/CROP" });
    const far = areaFromStroke([{ x: 5_000, y: 100 }, { x: 5_100, y: 100 }, { x: 5_100, y: 160 }, { x: 5_000, y: 160 }, { x: 5_002, y: 102 }])!;
    await guide.ask("what's this?", "typed", far);
    expect(inputs[0]!.focus).toEqual({ area: null, cropJpegBase64: null, inside: new Set() });
    expect(logged(log, /focus task=1 turn=1 in_shot=false/)).toBe(true);
  });

  it("a question without a drawing sends no area", async () => {
    const { guide, inputs } = setup(answers(done()));
    await guide.ask(REQUEST, "typed");
    expect(inputs[0]!.focus ?? null).toBeNull();
  });
});

describe("GuideController: a route that goes round in a circle", () => {
  const extension = (fingerprint: number) => () => {
    const capture = captureResult();
    capture.fingerprint = fingerprint;
    capture.elements.push({ id: "e9", role: "AXStaticText", label: "Board", frame: { x: 300, y: 16, width: 35, height: 16 }, enabled: true, secure: false });
    return Promise.resolve(capture);
  };

  it("asks Claude once for another route when a step points at the same thing on the same screen as an earlier one", async () => {
    // PictoBlox in Comet: Add Extension, Hardware, Back, then Add Extension again, with Board on screen.
    const screens = [100, 200, 300, 100, 100];
    const { guide, helper, inputs, log, view } = setup(
      answers(answer("e1"), answer("e2"), answer("e2"), answer("e1"), answer("e9", { message: "Click Board at the top." })),
    );
    let index = 0;
    helper.captureImpl = () => extension(screens[Math.min(index++, screens.length - 1)]!)();
    const task = guide.ask(REQUEST, "typed");
    await settle();
    for (let step = 0; step < 3; step += 1) {
      guide.next();
      await vi.advanceTimersByTimeAsync(600);
    }
    expect(view.steps.map((step) => step.message)).toEqual([MESSAGE, MESSAGE, MESSAGE, "Click Board at the top."]);
    const note = inputs[4]!.history.find((entry) => entry.kind === "note");
    expect(note).toMatchObject({ kind: "note" });
    expect(note && "text" in note ? note.text : "").toContain(`You already pointed at "${LABEL}" on this same screen in step 1`);
    expect(logged(log, /step invalid task=1 problem=repeated_route/)).toBe(true);
    guide.clear();
    await task;
  });

  it("shows the same step again if Claude still gives it, and never catches a repeat on a changed screen", () => {
    const capture = captureResult();
    const decision = { status: "step", action: "click", message: MESSAGE, say: "", targetElementId: "e1", targetBox: null, consequential: false, outline: null, tour: null } as const;
    const earlier: ShownStep[] = [{ step: 1, fingerprint: FINGERPRINT, target: targetKey(decision, capture) }];
    expect(repeatedRoute(earlier, decision, capture, 3)?.kind).toBe("repeated_route");
    // Straight after it (clicked and nothing changed yet) or on another screen (a wizard's Next): not a circle.
    expect(repeatedRoute(earlier, decision, capture, 2)).toBeNull();
    expect(repeatedRoute(earlier, decision, { ...capture, fingerprint: 5 }, 3)).toBeNull();
    expect(repeatedRoute(earlier, { ...decision, targetElementId: "e2" }, capture, 3)).toBeNull();
  });
});
