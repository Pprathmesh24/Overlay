import { describe, expect, it } from "vitest";
import { typedAction, voiceAction, voiceIntent } from "../src/main/voiceCommand";

describe("voiceIntent (VoiceCommand in the Swift app)", () => {
  it("short phrases are commands, with filler words and punctuation ignored", () => {
    expect(voiceIntent("Next")).toEqual({ kind: "next" });
    expect(voiceIntent("okay, next step please.")).toEqual({ kind: "next" });
    expect(voiceIntent("I'm done")).toEqual({ kind: "next" });
    expect(voiceIntent("What's next?")).toEqual({ kind: "next" });
    expect(voiceIntent("show me again")).toEqual({ kind: "showAgain" });
    expect(voiceIntent("Where is it?")).toEqual({ kind: "showAgain" });
    expect(voiceIntent("never mind")).toEqual({ kind: "stop" });
    expect(voiceIntent("that's wrong")).toEqual({ kind: "wrongSpot" });
  });

  it("a longer sentence is words, kept as said", () => {
    expect(voiceIntent(" next I want to open the settings ")).toEqual({ kind: "say", text: "next I want to open the settings" });
    expect(voiceIntent("explain how to use this interface")).toEqual({ kind: "say", text: "explain how to use this interface" });
  });
});

describe("voiceAction (VoiceRouting in the Swift app)", () => {
  it("commands work only where their button is; stop works everywhere", () => {
    expect(voiceAction({ kind: "next" }, "step")).toEqual({ kind: "next" });
    expect(voiceAction({ kind: "wrongSpot" }, "step")).toEqual({ kind: "wrongSpot" });
    expect(voiceAction({ kind: "showAgain" }, "step")).toEqual({ kind: "showAgain" });
    for (const phase of ["idle", "working", "question", "ended"] as const) {
      expect(voiceAction({ kind: "next" }, phase)).toEqual({ kind: "ignore" });
      expect(voiceAction({ kind: "stop" }, phase)).toEqual({ kind: "stop" });
    }
  });

  it("words are a message during guidance, the answer to a question, or a new request", () => {
    const words = { kind: "say", text: "skip this" } as const;
    expect(voiceAction(words, "step")).toEqual({ kind: "tell", text: "skip this" });
    expect(voiceAction(words, "working")).toEqual({ kind: "tell", text: "skip this" });
    expect(voiceAction(words, "question")).toEqual({ kind: "reply", text: "skip this" });
    expect(voiceAction(words, "idle")).toEqual({ kind: "ask", text: "skip this" });
    expect(voiceAction(words, "ended")).toEqual({ kind: "ask", text: "skip this" });
    expect(voiceAction({ kind: "say", text: "" }, "step")).toEqual({ kind: "ignore" });
  });

  it("typing is never a command: next typed during a step is a message", () => {
    expect(typedAction("next", "step")).toEqual({ kind: "tell", text: "next" });
    expect(typedAction(" the beach album ", "question")).toEqual({ kind: "reply", text: "the beach album" });
    expect(typedAction("how do I share", "ended")).toEqual({ kind: "ask", text: "how do I share" });
  });
});
