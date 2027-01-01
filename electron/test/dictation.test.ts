import { describe, expect, it } from "vitest";
import { dictatedValue, wordsOf } from "../src/renderer/dictation";

describe("dictation into the text field", () => {
  it("puts the words heard after what was typed, with one space", () => {
    expect(dictatedValue("", wordsOf("help me choose"), 0)).toBe("help me choose");
    expect(dictatedValue("In PictoBlox,  ", wordsOf(" help me choose the board "), 0)).toBe("In PictoBlox, help me choose the board");
    expect(dictatedValue("typed", [], 0)).toBe("typed");
  });

  it("keeps an edit made while talking, and adds only the words heard after it", () => {
    // Heard "turn on the lid", fixed to "turn on the LED", then kept talking.
    const heard = wordsOf("turn on the lid using a push button");
    expect(dictatedValue("turn on the LED", heard, 4)).toBe("turn on the LED using a push button");
    expect(dictatedValue("turn on the LED", wordsOf("turn on the lid"), 4)).toBe("turn on the LED");
  });

  it("follows the recognizer revising its last words", () => {
    expect(dictatedValue("", wordsOf("chose the you know"), 0)).toBe("chose the you know");
    expect(dictatedValue("", wordsOf("choose the Uno board"), 0)).toBe("choose the Uno board");
  });
});
