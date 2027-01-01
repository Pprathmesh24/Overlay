// The panel page: the capsule and the card above it. It draws the state the main process
// sends, says how tall its content is (the glass follows, panelWindow.ts), and handles typing,
// the buttons and dragging the sides.
import type { PanelState } from "../shared/ipc";
import { applyAppearance } from "./applyAppearance.js";
import { dictatedValue, wordsOf } from "./dictation.js";

/** The capsule's height (panelLayout.ts → CAPSULE_HEIGHT). */
const BAR = 56;
/** panelLayout.ts → MIN_WIDTH, MAX_WIDTH (the main process checks again). */
const MIN_WIDTH = 440;
const MAX_WIDTH = 900;
/** The card's growing and shrinking (panel.css → --grow). */
const GROW_MS = 360;
/** Claude usually answers in about 5 seconds; past this the bar says it's still on it. */
const SLOW_AFTER_MS = 9_000;

{
  const bridge = window.overlayPanel;
  const root = document.documentElement;
  const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

  const surface = byId<HTMLDivElement>("surface");
  const card = byId<HTMLElement>("card");
  const cardContent = byId<HTMLDivElement>("card-content");
  const cardScroll = byId<HTMLDivElement>("card-scroll");
  const asked = byId<HTMLParagraphElement>("asked");
  const eyebrow = byId<HTMLParagraphElement>("eyebrow");
  const answer = byId<HTMLParagraphElement>("answer");
  const realChange = byId<HTMLParagraphElement>("real-change");
  const wrongSpot = byId<HTMLButtonElement>("wrong-spot");
  const stepNote = byId<HTMLParagraphElement>("step-note");
  const stepNoteText = byId<HTMLSpanElement>("step-note-text");
  const showAgain = byId<HTMLButtonElement>("show-again");
  const nextButton = byId<HTMLButtonElement>("next");
  const nextText = byId<HTMLSpanElement>("next-text");
  const where = byId<HTMLSpanElement>("where");
  const whereText = byId<HTMLSpanElement>("where-text");
  const speaking = byId<HTMLButtonElement>("speaking");
  const error = byId<HTMLParagraphElement>("error");
  const errorAction = byId<HTMLButtonElement>("error-action");
  const form = byId<HTMLFormElement>("bar");
  const input = byId<HTMLInputElement>("ask");
  const request = byId<HTMLParagraphElement>("request");
  const stage = byId<HTMLParagraphElement>("stage");
  const heard = byId<HTMLParagraphElement>("heard");
  const hint = byId<HTMLSpanElement>("hint");
  const slot = document.querySelector(".slot") as HTMLSpanElement;
  const mic = byId<HTMLButtonElement>("mic");
  const send = byId<HTMLButtonElement>("send");
  const close = byId<HTMLButtonElement>("close");
  const meta = document.querySelector(".meta") as HTMLDivElement;
  const drawButton = byId<HTMLButtonElement>("draw");
  const drawText = byId<HTMLSpanElement>("draw-text");
  const floatNext = byId<HTMLButtonElement>("float-next");
  const floatNextText = byId<HTMLSpanElement>("float-next-text");

  let state: PanelState | null = null;
  let focusToken = -1;
  let caretToken = -1;
  /**
   * Dictation in progress: what the field held apart from the words still coming in (`base`, the
   * person's own typing and edits), and how many of the heard words are already in it (`used`).
   */
  let dictation: { base: string; used: number } | null = null;
  let heardWords: string[] = [];
  /** Sent while dictating: words still arriving must not refill the field. */
  let dictationSent = false;
  /** The field was clicked while the panel didn't have the keyboard: focus it once it does. */
  let focusPending = false;
  let shownToken = -1;
  /** What the card shows now (it keeps the last content while it shrinks away). */
  let shown = { view: "none", text: "", label: "" };
  let cardHeight = 0;
  let reportedHeight = -1;
  let collapseTimer: number | undefined;
  let slowTimer: number | undefined;
  let slow = false;
  let lastWork: string | null = null;
  let draggingSide = false;
  /** The floating buttons' widths last told to the main process (their glass follows). */
  let reportedFloats = "";

  // MARK: Actions

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!state) return;
    if (state.bar === "listening" && state.listening === "click") return bridge.act({ type: "mic" });
    if (state.bar !== "input") return;
    const text = input.value.trim();
    // Return with nothing typed is Next, as the step's default button.
    if (text.length === 0) {
      if (state.card === "step") bridge.act({ type: "next" });
      return;
    }
    if (state.dictating) {
      dictation = null;
      dictationSent = true;
    }
    bridge.act({ type: "submit", text });
    input.value = "";
    updateButtons();
  });
  input.addEventListener("input", () => {
    // An edit while dictating: it's kept, and only words heard after it are added.
    if (dictation) dictation = { base: input.value, used: heardWords.length };
    updateButtons();
  });
  // A click in the field while another app has the keyboard: ask for it, so typing works.
  input.addEventListener("pointerdown", () => {
    if (document.hasFocus() || state?.bar !== "input") return;
    focusPending = true;
    bridge.act({ type: "focus" });
  });
  window.addEventListener("focus", () => {
    if (!focusPending) return;
    focusPending = false;
    if (document.activeElement !== input) input.focus();
  });
  mic.addEventListener("click", () => {
    bridge.act({ type: "mic" });
    // The keyboard stays with the text, not the mic: typing (or Space) goes into the field.
    if (state?.bar === "input") input.focus();
  });
  close.addEventListener("click", () => bridge.act({ type: "close" }));
  speaking.addEventListener("click", () => bridge.act({ type: "stopSpeaking" }));
  nextButton.addEventListener("click", () => bridge.act({ type: "next" }));
  floatNext.addEventListener("click", () => bridge.act({ type: "next" }));
  drawButton.addEventListener("click", () => bridge.act({ type: state?.focus ? "clearFocus" : "draw" }));
  wrongSpot.addEventListener("click", () => bridge.act({ type: "wrongSpot" }));
  showAgain.addEventListener("click", () => bridge.act({ type: "showAgain" }));
  errorAction.addEventListener("click", () => bridge.act({ type: "openSettings" }));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    bridge.act({ type: "close" });
  });

  // Dragging a side widens or narrows the bar from its centre, so it stays where it was put.
  for (const edge of document.querySelectorAll<HTMLDivElement>(".edge")) {
    const sign = edge.dataset.edge === "left" ? -1 : 1;
    let startX = 0;
    let startWidth = 0;
    let width = 0;
    edge.addEventListener("pointerdown", (event) => {
      if (!state || event.button !== 0) return;
      edge.setPointerCapture(event.pointerId);
      draggingSide = true;
      startX = event.screenX;
      startWidth = state.width;
      width = startWidth;
    });
    edge.addEventListener("pointermove", (event) => {
      if (!draggingSide || !edge.hasPointerCapture(event.pointerId)) return;
      const next = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round((startWidth + 2 * sign * (event.screenX - startX)) / 2) * 2));
      if (next === width) return;
      width = next;
      root.style.setProperty("--width", `${width}px`);
      bridge.act({ type: "width", width, done: false });
    });
    const end = (event: PointerEvent) => {
      if (!draggingSide) return;
      draggingSide = false;
      if (edge.hasPointerCapture(event.pointerId)) edge.releasePointerCapture(event.pointerId);
      bridge.act({ type: "width", width, done: true });
    };
    edge.addEventListener("pointerup", end);
    edge.addEventListener("pointercancel", end);
  }

  // MARK: Drawing the state

  bridge.onState((next) => {
    state = next;
    applyAppearance(next.appearance);
    root.classList.toggle("no-glass", !next.glass);
    root.classList.toggle("tone-dark", next.tone === "dark");
    root.classList.toggle("tone-light", next.tone !== "dark");
    if (!draggingSide) root.style.setProperty("--width", `${next.width}px`);
    root.style.setProperty("--card-limit", `${next.cardLimit}px`);

    surface.dataset.bar = next.bar;
    dictate(next);
    drawBar(next);
    drawCard(next);
    drawFloats(next);
    updateButtons();
    layout();

    if (next.shownToken !== shownToken) {
      shownToken = next.shownToken;
      restart(surface, "enter");
    }
    if (next.focusToken !== focusToken) {
      focusToken = next.focusToken;
      input.focus();
      input.select();
    }
    if (next.caretToken !== caretToken) {
      caretToken = next.caretToken;
      input.focus();
      if (document.activeElement === input) input.setSelectionRange(input.value.length, input.value.length);
    }
  });

  function drawBar(next: PanelState): void {
    input.readOnly = next.bar !== "input";
    input.placeholder = placeholder(next);

    if (next.work !== lastWork) {
      lastWork = next.work;
      slow = false;
      window.clearTimeout(slowTimer);
      if (next.work === "thinking") {
        slowTimer = window.setTimeout(() => {
          slow = true;
          if (state) drawBar(state);
        }, SLOW_AFTER_MS);
      }
    }
    request.textContent = next.request ?? "";
    stage.textContent = stageText(next);

    const words = (next.heard ?? "").trim();
    heard.classList.toggle("waiting", words.length === 0);
    heard.textContent = words.length === 0 ? "Listening…" : tail(words, Math.floor((next.width - 200) / 8));

    hint.textContent = next.bar === "listening" && next.listening === "hold" ? "Release to ask" : "";
  }

  /** Puts the words heard into the field while dictating, after what the person typed or edited. */
  function dictate(next: PanelState): void {
    if (dictationSent) {
      if (!next.dictating) dictationSent = false;
      return;
    }
    if (next.dictating && !dictation) {
      dictation = { base: input.value, used: 0 };
      heardWords = [];
    }
    if (!dictation) return;
    heardWords = wordsOf(next.heard);
    const value = dictatedValue(dictation.base, heardWords, dictation.used);
    if (input.value !== value) {
      // The caret stays where the person is editing; at the end it follows the new words.
      const atEnd = input.selectionStart === null || input.selectionStart >= input.value.length;
      const caret = input.selectionStart ?? value.length;
      input.value = value;
      const at = atEnd ? value.length : Math.min(caret, value.length);
      if (document.activeElement === input) input.setSelectionRange(at, at);
      input.scrollLeft = atEnd ? input.scrollWidth : input.scrollLeft;
    }
    if (!next.dictating) dictation = null;
  }

  function placeholder(next: PanelState): string {
    if (next.focus) return "Ask about what you circled…";
    switch (next.card) {
      case "step":
        return "Message Overlay, e.g. skip this step";
      case "question":
        return "Your answer…";
      case "answer":
        return "Ask a follow-up…";
      default:
        return "Ask how to do anything…";
    }
  }

  function stageText(next: PanelState): string {
    if (next.work === "looking") return "Looking at the screen…";
    if (slow) return "Still working on it…";
    return next.appName ? `Finding the next step in ${next.appName}…` : "Finding the next step…";
  }

  function drawCard(next: PanelState): void {
    const view = next.card;
    const text = view === "error" ? (next.error ?? "") : view === "none" ? "" : (next.answer ?? "");
    const label = view === "step" ? (next.step?.label ?? "") : view === "question" ? "Overlay asks" : "";
    if (view === "none") {
      if (shown.view !== "none") {
        // Shrinks away with its last content, which goes once it's gone.
        shown = { view: "none", text: "", label: "" };
        cardContent.classList.add("leaving");
        window.clearTimeout(collapseTimer);
        collapseTimer = window.setTimeout(() => {
          if (shown.view === "none") card.dataset.view = "";
        }, GROW_MS);
      }
    } else if (view !== shown.view || text !== shown.text || label !== shown.label) {
      window.clearTimeout(collapseTimer);
      shown = { view, text, label };
      card.dataset.view = view;
      cardContent.classList.remove("leaving");
      if (view === "error") {
        error.textContent = text;
      } else {
        // The request above the answer; a step or a question says what it is instead.
        asked.textContent = view === "answer" ? (next.request ?? "") : "";
        asked.hidden = view !== "answer" || !next.request;
        eyebrow.textContent = label;
        eyebrow.hidden = label.length === 0;
        answer.textContent = text;
      }
      restart(cardContent, "enter");
    }
    const step = view === "step" ? next.step : null;
    realChange.hidden = !step?.consequential;
    const note = step ? next.stepNote : null;
    stepNote.hidden = note === null;
    showAgain.hidden = note !== "showAgain";
    stepNoteText.textContent =
      note === "showAgain"
        ? "Nothing has changed yet. If it didn't work, try again."
        : note === "scrolledAway"
          ? "The highlighted spot scrolled out of view. Scroll back to see it."
          : "";
    wrongSpot.hidden = !step?.wrongSpot;
    // Next floats above the panel now (drawFloats); the card's own stays for no one.
    nextButton.hidden = true;
    nextText.textContent = step?.nextLabel ?? "Next";
    errorAction.hidden = next.errorAction !== "settings";

    const place = next.boxWhere;
    where.hidden = place === null;
    if (place) {
      whereText.textContent = place.text;
      where.classList.toggle("no-angle", place.angle === null);
      if (place.angle !== null) where.style.setProperty("--angle", `${place.angle}deg`);
    }
    speaking.hidden = !next.speaking;
    meta.classList.toggle("empty", where.hidden && speaking.hidden && wrongSpot.hidden);
  }

  /**
   * The buttons floating above the panel. Draw shows while the bar takes a request, and stays
   * (as "Circled", to take the loop away) while a loop is drawn. Next shows with a step.
   */
  function drawFloats(next: PanelState): void {
    const drawOn = next.bar === "input" || next.focus || next.drawing;
    const nextOn = next.card === "step" && next.step !== null;
    drawButton.classList.toggle("off", !drawOn);
    drawButton.classList.toggle("focused", next.focus && !next.drawing);
    drawButton.classList.toggle("drawing", next.drawing);
    drawText.textContent = next.drawing ? "Drawing…" : next.focus ? "Circled" : "Draw";
    drawButton.title = next.focus ? "Take the drawing away" : "Draw around what you mean (or hold ⌃⌥D)";
    drawButton.setAttribute("aria-label", next.focus ? "Circled. Take the drawing away" : "Draw around what you mean");
    floatNext.classList.toggle("gone", !nextOn);
    floatNextText.textContent = next.step?.nextLabel ?? "Next";
    reportFloats();
  }

  /** Tells the main process where the floating buttons are, by width, so their glass matches. */
  function reportFloats(): void {
    const width = (button: HTMLButtonElement) =>
      button.classList.contains("off") || button.classList.contains("gone") ? null : Math.ceil(button.getBoundingClientRect().width / scaleOf(button));
    const floats = { draw: width(drawButton), next: width(floatNext) };
    const key = `${floats.draw}:${floats.next}`;
    if (key === reportedFloats) return;
    reportedFloats = key;
    bridge.act({ type: "floats", ...floats });
  }

  /** A button's width without its press or entrance scale. */
  function scaleOf(button: HTMLElement): number {
    const transform = getComputedStyle(button).transform;
    if (!transform || transform === "none") return 1;
    const match = /matrix\(([^,]+)/.exec(transform);
    const scale = match ? Number(match[1]) : 1;
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
  }
  new ResizeObserver(() => reportFloats()).observe(drawButton);
  new ResizeObserver(() => reportFloats()).observe(floatNext);

  /** Mic or send in the shared place; send when there's something to send. */
  function updateButtons(): void {
    const bar = state?.bar ?? "input";
    const typed = input.value.trim().length > 0;
    const dictating = state?.dictating === true;
    const live = dictating || bar === "listening";
    const sendOn = (bar === "input" && typed) || (bar === "listening" && state?.listening === "click");
    // The mic is always there; lit and pulsing while Overlay listens. While it works on a request
    // the field is hidden, so there's nothing to dictate into.
    mic.classList.toggle("live", live);
    mic.disabled = bar === "working";
    const label = dictating ? "Stop dictating" : bar === "listening" ? "Ask what you said" : "Talk";
    mic.setAttribute("aria-label", label);
    mic.title = dictating ? "Stop dictating (your words stay to edit)" : bar === "listening" ? "Ask what you said" : "Talk (or hold ⌃⌥Space)";
    send.classList.toggle("off", !sendOn);
    slot.classList.toggle("off", !sendOn);
    send.title = bar === "listening" ? "Ask what you said" : "Ask";
  }

  /** Sizes the card to its content (up to the limit) and tells the main process the total. */
  function layout(): void {
    if (!state) return;
    const content = Math.ceil(cardContent.getBoundingClientRect().height);
    const wanted = state.card === "none" ? 0 : Math.min(content, state.cardLimit);
    cardScroll.classList.toggle("scrolls", state.card !== "none" && content > state.cardLimit);
    if (wanted !== cardHeight) {
      cardHeight = wanted;
      card.style.height = `${wanted}px`;
      surface.classList.toggle("tall", wanted > 0);
    }
    const total = BAR + wanted;
    if (total !== reportedHeight) {
      reportedHeight = total;
      bridge.act({ type: "height", height: total });
    }
  }

  // The answer rewraps when the bar gets wider or narrower, or when a chip appears.
  new ResizeObserver(() => layout()).observe(cardContent);

  /** Replays a CSS animation. */
  function restart(element: HTMLElement, name: string): void {
    element.classList.remove(name);
    void element.offsetWidth;
    element.classList.add(name);
  }

  /** The end of what was heard, the latest words being the ones to see. */
  function tail(text: string, max: number): string {
    const limit = Math.max(20, max);
    if (text.length <= limit) return text;
    const cut = text.slice(text.length - limit + 1);
    const space = cut.indexOf(" ");
    return `…${space > 0 && space < 12 ? cut.slice(space + 1) : cut}`;
  }
}
