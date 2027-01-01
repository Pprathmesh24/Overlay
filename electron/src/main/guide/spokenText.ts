// What Overlay says aloud for a step: the model's spoken line, made fit to be read by a voice
// (StepNarrator.spokenText in the Swift app). Text is spoken only, never logged.

/** A consequential step carries the same warning the panel shows (StepNarrator.consequentialWarning). */
export const CONSEQUENTIAL_WARNING = "Just so you know, this makes a real change, so check before you go on.";

/** Key symbols a voice would skip or read by their Unicode names, and how to say them. */
const KEY_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["⌘", "Command"], ["⌥", "Option"], ["⇧", "Shift"], ["⌃", "Control"], ["↩", "Return"], ["⏎", "Return"],
  ["⎋", "Escape"], ["⌫", "Delete"], ["⇥", "Tab"], ["␣", "Space"], ["→", "Right Arrow"], ["←", "Left Arrow"],
  ["↑", "Up Arrow"], ["↓", "Down Arrow"],
];

/**
 * The text as it should sound: key symbols as words ("⌘S" → "Command S", "⌥-click" → "Option
 * click"), a menu path as "File, then Save As", and markdown and quote marks removed.
 */
export function spokenText(text: string): string {
  // An arrow is only a key next to a modifier or after "press", "use" or "hit".
  let spoken = text.replace(/(?<![Pp]ress)(?<![Uu]se)(?<![Hh]it)\s+[→>›▸]\s+(?=\w)/gu, ", then ");
  for (const [symbol, name] of KEY_NAMES) {
    spoken = spoken.replaceAll(`${symbol}-`, ` ${name} `).replaceAll(symbol, ` ${name} `);
  }
  for (const mark of ["**", "__", "`"]) spoken = spoken.replaceAll(mark, "");
  // Only a markdown heading's "#", so "#3" and "C#" are kept.
  spoken = spoken.replace(/^#+\s*/gm, "");
  spoken = spoken.replace(/[“”"]/g, "").replaceAll("’", "'").replaceAll("‘", "'");
  // Quote marks go, apostrophes inside words ("don't", "student's") stay.
  spoken = spoken.replace(/(?<![\p{L}\p{N}_])'|'(?![\p{L}\p{N}_])/gu, "");
  spoken = spoken.replace(/\s+/g, " ").replace(/ ([.,;:!?])/g, "$1");
  return spoken.trim();
}

/** The line for a step: the model's words (or the instruction), and the warning for a real change. */
export function stepLine(say: string, message: string, consequential: boolean): string {
  const line = say.trim().length > 0 ? say : message;
  return spokenText(consequential ? `${line} ${CONSEQUENTIAL_WARNING}` : line);
}
