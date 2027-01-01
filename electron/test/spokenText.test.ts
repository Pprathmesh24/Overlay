import { describe, expect, it } from "vitest";
import { CONSEQUENTIAL_WARNING, spokenText, stepLine } from "../src/main/guide/spokenText";

describe("spokenText (StepNarrator.spokenText in the Swift app)", () => {
  it("says keys as words", () => {
    expect(spokenText("Press ⌘S to save.")).toBe("Press Command S to save.");
    expect(spokenText("⌥-click the file")).toBe("Option click the file");
    expect(spokenText("Press ⌘⇧N")).toBe("Press Command Shift N");
  });

  it("reads a menu path as steps, but keeps an arrow key after press", () => {
    expect(spokenText("Choose File → Save As")).toBe("Choose File, then Save As");
    expect(spokenText("File > Export")).toBe("File, then Export");
    expect(spokenText("Press → twice")).toBe("Press Right Arrow twice");
  });

  it("drops markdown and quote marks, keeping apostrophes in words", () => {
    expect(spokenText('Click **"Save"** and don\'t close it.')).toBe("Click Save and don't close it.");
    expect(spokenText("## Settings\nOpen `Preferences`")).toBe("Settings Open Preferences");
    expect(spokenText("the student’s ‘record’")).toBe("the student's record");
    expect(spokenText("Use C# and item #3")).toBe("Use C# and item #3");
  });
});

describe("stepLine", () => {
  it("says the model's line, or the instruction when it wrote none, with the warning for a real change", () => {
    expect(stepLine("Now the Save button.", "Click Save.", false)).toBe("Now the Save button.");
    expect(stepLine("  ", "Click Save.", false)).toBe("Click Save.");
    expect(stepLine("Hit Send.", "Click Send.", true)).toBe(`Hit Send. ${CONSEQUENTIAL_WARNING}`);
  });
});
