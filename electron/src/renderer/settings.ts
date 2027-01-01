// The Settings page: shows the state the app sends and sends back what the person does. All
// logic is in the main process (settingsController.ts); this only draws. The API key is sent
// once, on Save, and the field is cleared; it never comes back. Pickers ask the main process
// to open a real macOS menu over them (shared/pickers.ts).
import type { SettingsViewState } from "../shared/ipc";
import { isPickerId, keyOpensPicker, pickerValueLabel, type PickerId } from "../shared/pickers.js";
import { applyAppearance } from "./applyAppearance.js";

const bridge = window.overlaySettings;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const sections = $("sections");
const title = $("title");
const version = $("version");
const keyForm = $<HTMLFormElement>("key-form");
const key = $<HTMLInputElement>("key");
const keySave = $<HTMLButtonElement>("key-save");
const preview = $<HTMLButtonElement>("preview");
const pickers = [...document.querySelectorAll<HTMLButtonElement>("button.picker")];
let state: SettingsViewState | null = null;
let sidebarKey = "";

// MARK: Actions

$("accessibility-grant").addEventListener("click", () => bridge.act({ type: "grant", what: "accessibility" }));
$("screen-grant").addEventListener("click", () => bridge.act({ type: "grant", what: "screenRecording" }));
$("hearing-grant").addEventListener("click", () => bridge.act({ type: "grant", what: "hearing" }));
key.addEventListener("input", () => (keySave.disabled = key.value.trim().length === 0));
keyForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const typed = key.value.trim();
  if (typed.length === 0) return;
  bridge.act({ type: "saveKey", key: typed });
  key.value = "";
  keySave.disabled = true;
});
onSwitch("wake-word", (on) => bridge.act({ type: "setWakeWord", on }));
onSwitch("lower-sound", (on) => bridge.act({ type: "setLowerSound", on }));
onSwitch("speak-steps", (on) => bridge.act({ type: "setSpeakSteps", on }));
onSwitch("error-reports", (on) => bridge.act({ type: "setErrorReports", on }));
preview.addEventListener("click", () => bridge.act({ type: state?.previewing ? "stopPreview" : "preview" }));

for (const button of pickers) {
  // Opens on press, as a pop-up button does, and from the keyboard (Space, Return, arrows).
  button.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    button.focus();
    openPicker(button);
  });
  button.addEventListener("keydown", (event) => {
    if (!keyOpensPicker(event.key)) return;
    event.preventDefault();
    openPicker(button);
  });
  // A click from assistive technology (no mouse down before it).
  button.addEventListener("click", (event) => {
    if (event.detail === 0) openPicker(button);
  });
}

function openPicker(button: HTMLButtonElement): void {
  const picker = button.dataset.picker;
  if (button.disabled || !isPickerId(picker)) return;
  const control = button.getBoundingClientRect();
  const value = (button.querySelector(".value") as HTMLElement).getBoundingClientRect();
  button.classList.add("open");
  // The press look stays while the menu is open; the menu takes the mouse until it closes.
  setTimeout(() => button.classList.remove("open"), 150);
  bridge.act({ type: "openPicker", picker, x: value.left, y: control.top, width: control.width, height: control.height });
}

// Up and down move through the sidebar, as in a source list.
sections.addEventListener("keydown", (event) => {
  if (!state || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  event.preventDefault();
  const ids = state.sidebar.map((item) => item.id);
  const next = ids[ids.indexOf(state.section) + (event.key === "ArrowDown" ? 1 : -1)];
  if (next) select(next, true);
});

function select(id: string, focus = false): void {
  bridge.act({ type: "select", section: id });
  if (focus) (sections.querySelector(`[data-id="${id}"]`) as HTMLButtonElement | null)?.focus();
}

// MARK: Drawing

bridge.onState((next) => {
  state = next;
  draw(next);
});

function draw(s: SettingsViewState): void {
  applyAppearance(s.appearance);
  drawSidebar(s);
  for (const pane of document.querySelectorAll<HTMLElement>(".pane")) pane.hidden = pane.dataset.pane !== s.section;
  const current = s.sidebar.find((item) => item.id === s.section);
  setText(title, current?.title ?? "Settings");
  if (document.title !== title.textContent) document.title = title.textContent ?? "Settings";
  setText(version, `Version ${s.version}`);

  // Permissions
  granted("accessibility", s.accessibility);
  granted("screen", s.screenRecording);
  $("screen-note").hidden = s.screenRecording;
  $("helper-note").hidden = s.helperReady;

  // API Key
  const placeholder = s.hasKey ? "Saved. Enter a new key to replace it." : "sk-ant-…";
  if (key.placeholder !== placeholder) key.placeholder = placeholder;
  $("key-error").hidden = !s.keySaveFailed;
  setText($("key-note"), s.keyNote);

  // AI Model
  setText(
    $("model-note"),
    s.modelLockedNote ??
      "Used from the next task. Sonnet is the best mix of speed and accuracy. Haiku costs far less but points at the wrong thing more often. Opus costs the most.",
  );

  // Talk to Overlay
  granted("hearing", s.canHear);
  setText($("wake-word-label"), s.wakeWordLabel);
  setChecked("wake-word", s.wakeWord);
  setChecked("lower-sound", s.lowerSound);

  // Voice
  setChecked("speak-steps", s.speakSteps);
  $("error-reports-group").hidden = s.errorReports === null;
  setChecked("error-reports", s.errorReports === true);
  preview.disabled = !s.speakSteps || !s.helperReady;
  setText(preview, s.previewing ? "Stop" : "Preview");

  // Pickers (AI Model, Voice, Text Recognition)
  for (const button of pickers) {
    const picker = button.dataset.picker as PickerId;
    setText(button.querySelector(".value") as HTMLElement, pickerValueLabel(picker, s));
    button.disabled = picker === "model" ? s.modelLockedNote !== null : picker === "voice" ? !s.speakSteps || s.voices === null : false;
  }
  // As SwiftUI's .disabled greys a picker's label with it.
  $("model-label").classList.toggle("disabled", s.modelLockedNote !== null);
  $("voice-label").classList.toggle("disabled", !s.speakSteps);
}

function drawSidebar(s: SettingsViewState): void {
  const keyNow = JSON.stringify([s.section, s.sidebar.map((item) => [item.id, item.attention, item.icon !== null])]);
  if (keyNow === sidebarKey) return;
  sidebarKey = keyNow;
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
  sections.replaceChildren(
    ...s.sidebar.map((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "item";
      button.dataset.id = item.id;
      if (item.id === s.section) button.setAttribute("aria-current", "page");
      const icon = document.createElement("span");
      icon.className = "symbol icon";
      icon.setAttribute("aria-hidden", "true");
      if (item.icon) {
        icon.style.webkitMaskImage = `url("${item.icon.url}")`;
        icon.style.webkitMaskSize = `${item.icon.width}px ${item.icon.height}px`;
      } else {
        icon.style.visibility = "hidden";
      }
      const label = document.createElement("span");
      label.className = "title";
      label.textContent = item.title;
      button.append(icon, label);
      if (item.attention) {
        const mark = document.createElement("span");
        mark.className = "symbol attention";
        mark.setAttribute("role", "img");
        mark.setAttribute("aria-label", "Needs setting up");
        button.append(mark);
      }
      button.addEventListener("click", () => select(item.id));
      return button;
    }),
  );
  if (focused) (sections.querySelector(`[data-id="${focused}"]`) as HTMLButtonElement | null)?.focus();
}

// MARK: Small helpers

function onSwitch(id: string, change: (on: boolean) => void): void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener("change", () => change(input.checked));
}

function setChecked(id: string, on: boolean): void {
  const input = $<HTMLInputElement>(id);
  if (input.checked !== on) input.checked = on;
}

function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function granted(prefix: string, isGranted: boolean): void {
  $(`${prefix}-granted`).hidden = !isGranted;
  $(`${prefix}-grant`).hidden = isGranted;
}
