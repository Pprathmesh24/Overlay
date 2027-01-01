import { describe, expect, it } from "vitest";
import { parseAnswer, tidy } from "../src/main/guide/answer";
import type { CaptureElement } from "../src/shared/protocol";

const element = (id: string, frame = { x: 10, y: 20, width: 30, height: 40 }): CaptureElement => ({
  id,
  role: "AXButton",
  label: "Save",
  frame,
  enabled: true,
  secure: false,
});
const elements = [element("e1"), element("e22", { x: -500, y: 100, width: 80, height: 24 }), element("e9", { x: 0, y: 0, width: 0, height: 0 })];
const json = (fields: object) => JSON.stringify({ target_element_id: null, target_box: null, message: "m", say: "s", ...fields });

describe("parseAnswer", () => {
  it("reads the element Claude named and its estimated box", () => {
    const result = parseAnswer(
      json({ target_element_id: "e22", target_box: { x: 1, y: 2, width: 30, height: 40 }, message: "Click Save.", say: "Click Save, top right." }),
      elements,
    );
    expect(result).toEqual({
      ok: true,
      answer: {
        status: "step",
        action: null,
        consequential: false,
        outline: null,
        tour: null,
        targetElementId: "e22",
        targetBox: { x: 1, y: 2, width: 30, height: 40 },
        message: "Click Save.",
        say: "Click Save, top right.",
      },
      element: "found",
    });
  });

  it("an unknown element id is reported, never trusted", () => {
    expect(parseAnswer(json({ target_element_id: "e404" }), elements)).toMatchObject({ ok: true, element: "unknown", answer: { targetElementId: "e404" } });
  });

  it("no element id: none, with or without a box", () => {
    expect(parseAnswer(json({}), elements)).toMatchObject({ ok: true, element: "none", answer: { targetBox: null } });
    expect(parseAnswer(json({ target_box: { x: 5, y: 5, width: 10, height: 10 } }), elements)).toMatchObject({
      ok: true,
      element: "none",
      answer: { targetBox: { x: 5, y: 5, width: 10, height: 10 } },
    });
  });

  it("an element whose frame can't be drawn is reported", () => {
    expect(parseAnswer(json({ target_element_id: "e9" }), elements)).toMatchObject({ ok: true, element: "unusable_frame" });
  });

  it("a box that can't be a box is dropped, not an error", () => {
    for (const box of [{ x: 1, y: 2, width: 0, height: 4 }, { x: 1, y: 2, width: -5, height: 4 }, { x: "1", y: 2, width: 3, height: 4 }, { x: 1 }]) {
      expect(parseAnswer(json({ target_box: box }), elements)).toMatchObject({ ok: true, answer: { targetBox: null } });
    }
  });

  it("missing fields: no message is an error; no say speaks the message; no ids mean none", () => {
    expect(parseAnswer('{"target_element_id":"e1","say":"s"}', elements)).toEqual({ ok: false, reason: "missing_message" });
    expect(parseAnswer('{"target_element_id":"e1","message":"   ","say":"s"}', elements)).toEqual({ ok: false, reason: "missing_message" });
    expect(parseAnswer('{"target_element_id":"e1","message":"Click Save."}', elements)).toMatchObject({
      ok: true,
      answer: { say: "Click Save." },
    });
    expect(parseAnswer('{"message":"Click Save.","say":""}', elements)).toMatchObject({
      ok: true,
      element: "none",
      answer: { say: "", targetBox: null },
    });
  });

  it("wrong types are errors", () => {
    expect(parseAnswer(json({ target_element_id: 22 }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    expect(parseAnswer(json({ target_box: [1, 2, 3, 4] }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    expect(parseAnswer(json({ target_box: "1,2,3,4" }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    expect(parseAnswer(json({ message: ["m"] }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    expect(parseAnswer(json({ say: 5 }), elements)).toEqual({ ok: false, reason: "wrong_types" });
  });

  it("not JSON, or not an object, is an error", () => {
    expect(parseAnswer("Click the Save button.", elements)).toEqual({ ok: false, reason: "not_json" });
    expect(parseAnswer('["e1"]', elements)).toEqual({ ok: false, reason: "not_object" });
    expect(parseAnswer("null", elements)).toEqual({ ok: false, reason: "not_object" });
  });

  it("tolerates a code fence around the JSON", () => {
    const fenced = "```json\n" + json({ target_element_id: "e1" }) + "\n```";
    expect(parseAnswer(fenced, elements)).toMatchObject({ ok: true, element: "found" });
  });

  it("reads the whole decision: status, action, real change and outline", () => {
    const result = parseAnswer(
      json({ status: "step", action: "click", consequential: true, outline: ["Make the channel", "", 3, "Invite people"], tour: null }),
      elements,
    );
    expect(result).toMatchObject({
      ok: true,
      answer: { status: "step", action: "click", consequential: true, outline: ["Make the channel", "Invite people"], tour: null },
    });
    for (const status of ["done", "ask_user", "cannot_help"]) {
      expect(parseAnswer(json({ status }), elements)).toMatchObject({ ok: true, answer: { status } });
    }
    expect(parseAnswer(json({ status: "finished" }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    expect(parseAnswer(json({ consequential: "yes" }), elements)).toEqual({ ok: false, reason: "wrong_types" });
    // An action it doesn't know is no action (explained, not acted on).
    expect(parseAnswer(json({ action: "drag" }), elements)).toMatchObject({ ok: true, answer: { action: null } });
    expect(parseAnswer(json({ outline: [] }), elements)).toMatchObject({ ok: true, answer: { outline: null } });
  });

  it("reads a tour's items in order, leaving out one that can't be read", () => {
    const result = parseAnswer(
      json({
        status: "step",
        action: "explain",
        tour: [
          { message: "The sidebar lists your channels.", say: "On the left, your channels.", target_element_id: "e22", target_box: null },
          { message: "", say: "x", target_element_id: null, target_box: null },
          { message: 5 },
          "nonsense",
          { message: "The composer is where you write.\"", say: "", target_element_id: null, target_box: { x: 1, y: 2, width: 3, height: 4 } },
        ],
      }),
      elements,
    );
    expect(result).toMatchObject({
      ok: true,
      answer: {
        tour: [
          { message: "The sidebar lists your channels.", say: "On the left, your channels.", targetElementId: "e22", targetBox: null },
          { message: "The composer is where you write.", say: "", targetElementId: null, targetBox: { x: 1, y: 2, width: 3, height: 4 } },
        ],
      },
    });
    expect(parseAnswer(json({ tour: [{ message: "" }] }), elements)).toMatchObject({ ok: true, answer: { tour: null } });
  });

  it("tidies a stray closing quote, as the Swift app does", () => {
    expect(tidy('Click Save."')).toBe("Click Save.");
    expect(tidy('Click "Save"')).toBe('Click "Save"');
    expect(tidy("  Click Save.  ")).toBe("Click Save.");
  });

  it("an empty element id counts as none, and ids are trimmed", () => {
    expect(parseAnswer(json({ target_element_id: "" }), elements)).toMatchObject({ ok: true, element: "none" });
    expect(parseAnswer(json({ target_element_id: " e1 " }), elements)).toMatchObject({ ok: true, element: "found" });
  });
});
