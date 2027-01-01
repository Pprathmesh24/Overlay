import { describe, expect, it } from "vitest";
import { glassAddonPath, loadGlass } from "../src/main/glass";
import { CAPSULE_HEIGHT, MAX_CARD_HEIGHT, MAX_WIDTH } from "../src/main/panelLayout";
import {
  answered,
  cleanAppName,
  cleared,
  dictationStarted,
  dictationStopped,
  failed,
  INITIAL_PANEL,
  listening,
  MAX_REQUEST_LENGTH,
  parseAction,
  questionAsked,
  stepShown,
  stoppedListening,
  workStage,
  working,
} from "../src/main/panelModel";
import type { PanelState } from "../src/shared/ipc";

const apply = (state: PanelState, ...patches: Array<Partial<PanelState> | ((s: PanelState) => Partial<PanelState>)>) =>
  patches.reduce<PanelState>((current, patch) => ({ ...current, ...(typeof patch === "function" ? patch(current) : patch) }), state);

const STEP = { number: 2, of: null, message: "Click Save.", action: "click", consequential: false, manualNext: false, boxed: true } as const;

describe("panel states during guidance", () => {
  it("a step shows its number, its instruction, and Next; the bar takes a message", () => {
    const state = apply(INITIAL_PANEL, working("save this"), stepShown(STEP));
    expect(state).toMatchObject({
      bar: "input",
      work: null,
      card: "step",
      answer: "Click Save.",
      step: { label: "Step 2", consequential: false, nextLabel: "Next", wrongSpot: true },
      request: "save this",
    });
  });

  it("a tour item says where it is in the tour; typing and real changes are marked", () => {
    expect(stepShown({ ...STEP, action: "explain", manualNext: true, of: { index: 3, total: 7 } }).step).toMatchObject({ label: "3 of 7", nextLabel: "Next" });
    // Typing can't be seen moving on, so the person says when it's done.
    expect(stepShown({ ...STEP, action: "type", manualNext: true }).step).toMatchObject({ nextLabel: "Done, next" });
    expect(stepShown({ ...STEP, consequential: true, boxed: false }).step).toMatchObject({ consequential: true, wrongSpot: false });
  });

  it("after a step or a question the bar shows Overlay working again, and the card goes", () => {
    for (const shown of [stepShown(STEP), questionAsked("Which album?")]) {
      const state = apply(INITIAL_PANEL, working("save this"), shown, (s) => workStage(s, "looking"));
      expect(state).toMatchObject({ bar: "working", work: "looking", card: "none", request: "save this", step: null, answer: null });
    }
  });

  it("while the person talks over a step, the step stays and the bar is theirs", () => {
    const state = apply(INITIAL_PANEL, working("save this"), stepShown(STEP), (s) => listening(s, "hold"));
    expect(state).toMatchObject({ bar: "listening", card: "step", step: { label: "Step 2" } });
    expect(workStage(state, "looking")).toEqual({});
    expect(apply(state, (s) => stoppedListening(s))).toMatchObject({ bar: "input", card: "step" });
  });

  it("a question takes the answer in the bar; the answer card ends it", () => {
    const state = apply(INITIAL_PANEL, working("save this"), stepShown(STEP), questionAsked("Which album?"));
    expect(state).toMatchObject({ card: "question", answer: "Which album?", step: null, bar: "input" });
    expect(apply(state, answered("Saved."))).toMatchObject({ card: "answer", step: null });
    expect(apply(state, failed("Can't reach Claude."))).toMatchObject({ card: "error", step: null });
  });

  it("the page may send Next, Wrong spot and Show again", () => {
    expect(parseAction({ type: "next" })).toEqual({ type: "next" });
    expect(parseAction({ type: "wrongSpot", extra: 1 })).toEqual({ type: "wrongSpot" });
    expect(parseAction({ type: "showAgain" })).toEqual({ type: "showAgain" });
  });

  it("the page may ask to draw, take the drawing away, and say how wide its floating buttons are", () => {
    expect(parseAction({ type: "draw" })).toEqual({ type: "draw" });
    expect(parseAction({ type: "clearFocus" })).toEqual({ type: "clearFocus" });
    expect(parseAction({ type: "floats", draw: 82.4, next: null })).toEqual({ type: "floats", draw: 82, next: null });
    // Nonsense widths are taken as not shown; huge ones are capped.
    expect(parseAction({ type: "floats", draw: -5, next: "wide" })).toEqual({ type: "floats", draw: null, next: null });
    expect(parseAction({ type: "floats", draw: 10_000, next: 90 })).toEqual({ type: "floats", draw: 240, next: 90 });
  });

  it("Esc, close or asking takes a drawing away (asking uses the loop for that question)", () => {
    const circled = apply(INITIAL_PANEL, { focus: true, drawing: false });
    expect(apply(circled, cleared())).toMatchObject({ focus: false, drawing: false });
    expect(apply(circled, working("what's this?"))).toMatchObject({ focus: false, bar: "working" });
  });

  it("a note about the box belongs to its step: the next step, a question, an answer or Esc clears it", () => {
    const noted = apply(INITIAL_PANEL, working("save this"), stepShown(STEP), { stepNote: "showAgain" });
    expect(noted.stepNote).toBe("showAgain");
    expect(apply(noted, stepShown({ ...STEP, number: 3 })).stepNote).toBeNull();
    expect(apply(noted, questionAsked("Which album?")).stepNote).toBeNull();
    expect(apply(noted, answered("Saved.")).stepNote).toBeNull();
    expect(apply(noted, failed("Can't reach Claude.")).stepNote).toBeNull();
    expect(apply(noted, cleared()).stepNote).toBeNull();
  });
});

describe("panel states", () => {
  it("goes from the request to what Overlay is doing to the answer", () => {
    let state = apply(INITIAL_PANEL, working("How do I share this?"));
    expect(state).toMatchObject({ bar: "working", work: "looking", request: "How do I share this?", card: "none" });
    state = apply(state, (s) => workStage(s, "thinking", "Pages"));
    expect(state).toMatchObject({ work: "thinking", appName: "Pages" });
    state = apply(state, answered("Click Share at the top right."));
    expect(state).toMatchObject({ bar: "input", work: null, card: "answer", answer: "Click Share at the top right." });
    // The request stays, shown above the answer.
    expect(state.request).toBe("How do I share this?");
  });

  it("ignores a late stage once the round has ended", () => {
    const state = apply(INITIAL_PANEL, working("x"), answered("done"));
    expect(workStage(state, "thinking", "Pages")).toEqual({});
  });

  it("keeps an answer above while the person asks a follow-up by voice, and drops an error", () => {
    const withAnswer = apply(INITIAL_PANEL, working("x"), answered("Click Share."));
    expect(apply(withAnswer, (s) => listening(s, "hold"))).toMatchObject({ bar: "listening", listening: "hold", heard: "", card: "answer" });
    const withError = apply(INITIAL_PANEL, failed("Can't reach Claude."));
    expect(apply(withError, (s) => listening(s, "click"))).toMatchObject({ bar: "listening", card: "none", error: null });
  });

  it("goes back to the bar when nothing was heard, keeping the answer", () => {
    const state = apply(INITIAL_PANEL, working("x"), answered("Click Share."), (s) => listening(s, "auto"));
    expect(apply(state, stoppedListening)).toMatchObject({ bar: "input", listening: null, heard: null, card: "answer" });
  });

  it("a new round clears the old answer, highlight and error", () => {
    const state = apply(INITIAL_PANEL, working("a"), answered("A"), { boxWhere: { text: "Highlighted on screen", angle: 10 }, speaking: true });
    expect(apply(state, working("b"))).toMatchObject({ card: "none", answer: null, boxWhere: null, speaking: false, request: "b" });
  });

  it("an error offers Settings when asked to, and clears what was showing", () => {
    const state = apply(INITIAL_PANEL, working("a"), failed("Overlay needs permission.", "settings"));
    expect(state).toMatchObject({ bar: "input", card: "error", error: "Overlay needs permission.", errorAction: "settings", answer: null });
  });

  it("closing clears the round but keeps the look, width and tokens", () => {
    const state = apply(INITIAL_PANEL, { glass: true, width: 720, focusToken: 3, shownToken: 2 }, working("a"), answered("A"));
    expect(apply(state, cleared())).toEqual({ ...INITIAL_PANEL, glass: true, width: 720, focusToken: 3, shownToken: 2 });
  });

  it("shows an app name on one line, not too long", () => {
    expect(cleanAppName("  Microsoft\nWord ")).toBe("Microsoft Word");
    expect(cleanAppName("")).toBeNull();
    expect(cleanAppName(null)).toBeNull();
    expect(cleanAppName("x".repeat(60))).toHaveLength(40);
  });
});

describe("what the panel's page may send", () => {
  it("takes a trimmed request, cut to the longest allowed", () => {
    expect(parseAction({ type: "submit", text: "  share this  " })).toEqual({ type: "submit", text: "share this" });
    expect(parseAction({ type: "submit", text: "   " })).toBeNull();
    expect(parseAction({ type: "submit", text: "x".repeat(5_000) })).toEqual({ type: "submit", text: "x".repeat(MAX_REQUEST_LENGTH) });
  });

  it("keeps heights and widths within the panel's limits", () => {
    expect(parseAction({ type: "height", height: 10 })).toEqual({ type: "height", height: CAPSULE_HEIGHT });
    expect(parseAction({ type: "height", height: 99_999 })).toEqual({ type: "height", height: CAPSULE_HEIGHT + MAX_CARD_HEIGHT });
    expect(parseAction({ type: "height", height: Number.NaN })).toBeNull();
    expect(parseAction({ type: "width", width: 5_000, done: true })).toEqual({ type: "width", width: MAX_WIDTH, done: true });
    expect(parseAction({ type: "width", width: 700 })).toEqual({ type: "width", width: 700, done: false });
  });

  it("drops anything else", () => {
    for (const value of [null, "close", 3, {}, { type: "quit" }, { type: "submit" }, { type: "width", width: "wide" }]) {
      expect(parseAction(value)).toBeNull();
    }
    expect(parseAction({ type: "close", extra: true })).toEqual({ type: "close" });
  });
});

describe("Liquid Glass add-on", () => {
  const complete = { attach() {}, setGlassFrame() {}, setClickThrough() {}, onTone() {}, forget() {}, setFrame() {}, setAlpha() {} };

  it("is found next to the helper when packaged, in build/ from the source", () => {
    expect(glassAddonPath({ isPackaged: true, resourcesPath: "/A/Resources", appPath: "/x" })).toBe("/A/Resources/glass.node");
    expect(glassAddonPath({ isPackaged: false, resourcesPath: "/r", appPath: "/repo/electron" })).toBe("/repo/electron/build/glass.node");
  });

  it("loads on macOS, and the panel draws its own surface without it", () => {
    const base = { platform: "darwin", path: "/g.node", env: {} };
    expect(loadGlass({ ...base, load: () => complete }).addon).toBe(complete);
    expect(loadGlass({ ...base, platform: "win32", load: () => complete })).toEqual({ addon: null, problem: "platform" });
    expect(loadGlass({ ...base, env: { OVERLAY_NO_GLASS: "1" }, load: () => complete })).toEqual({ addon: null, problem: "turned_off" });
    expect(
      loadGlass({
        ...base,
        load: () => {
          throw new Error("dlopen failed");
        },
      }),
    ).toEqual({ addon: null, problem: "missing" });
    expect(loadGlass({ ...base, load: () => ({ attach() {} }) })).toEqual({ addon: null, problem: "incomplete" });
  });
});

describe("dictation (the mic button)", () => {
  it("keeps the bar a text field and the card as it is, with the words heard in the field to edit", () => {
    const step = { ...INITIAL_PANEL, card: "step" as const, bar: "input" as const };
    const patch = dictationStarted();
    expect(patch).toEqual({ dictating: true, heard: "", listening: null });
    expect({ ...step, ...patch }).toMatchObject({ bar: "input", card: "step", dictating: true });
  });

  it("stopping keeps the words (the last ones arriving fill the field) and sends nothing", () => {
    expect(dictationStopped("choose the Uno board")).toEqual({ dictating: false, heard: "choose the Uno board" });
    expect(dictationStopped(null)).toEqual({ dictating: false });
  });

  it("starts off, ends when the panel clears, and a click in the field asks for the keyboard", () => {
    expect(INITIAL_PANEL.dictating).toBe(false);
    expect(cleared().dictating).toBe(false);
    expect(working("open the board menu").dictating).toBe(false);
    expect(parseAction({ type: "focus" })).toEqual({ type: "focus" });
  });
});
