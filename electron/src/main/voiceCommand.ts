// What the person meant by what they said or typed, and where it goes (VoiceCommand and
// VoiceRouting in the Swift app's Voice.swift). Short phrases only are commands: "next" is a
// command, "next I want to open the settings" is words. Nothing heard is logged; the log gets the
// kind only.

import type { GuidePhase } from "./guide/guideController";

export type VoiceIntent = { kind: "next" | "showAgain" | "stop" | "wrongSpot" } | { kind: "say"; text: string };

const PHRASES: Record<"next" | "showAgain" | "stop" | "wrongSpot", ReadonlySet<string>> = {
  next: new Set([
    "next", "next step", "go next", "done", "im done", "i am done", "did it", "i did it", "go on", "continue",
    "carry on", "move on", "got it", "done next", "whats next",
  ]),
  showAgain: new Set(["show again", "show me again", "show it again", "show me", "again", "where", "where is it", "repeat"]),
  stop: new Set(["stop", "cancel", "never mind", "nevermind", "stop guiding", "quit", "exit", "thats all", "close"]),
  wrongSpot: new Set(["wrong spot", "wrong place", "thats wrong", "wrong", "not there", "wrong button", "thats not it"]),
};
const FILLERS = new Set(["please", "ok", "okay", "now", "um", "uh", "hmm", "so", "the", "and", "yeah", "overlay"]);

export function voiceIntent(text: string): VoiceIntent {
  const trimmed = text.trim();
  const phrase = trimmed
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}]/gu, ""))
    .filter((word) => word.length > 0 && !FILLERS.has(word))
    .join(" ");
  for (const kind of ["next", "showAgain", "stop", "wrongSpot"] as const) {
    if (PHRASES[kind].has(phrase)) return { kind };
  }
  return { kind: "say", text: trimmed };
}

export type VoiceAction =
  | { kind: "next" | "showAgain" | "stop" | "wrongSpot" | "ignore" }
  /** A message during guidance ("skip this, I don't have the board"). */
  | { kind: "tell"; text: string }
  /** The answer to Overlay's question. */
  | { kind: "reply"; text: string }
  /** A new request, or a follow-up once one ended. */
  | { kind: "ask"; text: string };

/** Commands do what the panel's buttons do, only where that button exists; words go where typing would. */
export function voiceAction(intent: VoiceIntent, phase: GuidePhase): VoiceAction {
  if (intent.kind === "stop") return { kind: "stop" };
  if (intent.kind !== "say") return phase === "step" ? { kind: intent.kind } : { kind: "ignore" };
  if (intent.text.length === 0) return { kind: "ignore" };
  switch (phase) {
    case "step":
    case "working":
      return { kind: "tell", text: intent.text };
    case "question":
      return { kind: "reply", text: intent.text };
    case "idle":
    case "ended":
      return { kind: "ask", text: intent.text };
  }
}

/** Typing goes where it would in the Swift panel: a message during a step, an answer to a question, else a request. */
export function typedAction(text: string, phase: GuidePhase): VoiceAction {
  return voiceAction({ kind: "say", text: text.trim() }, phase);
}
