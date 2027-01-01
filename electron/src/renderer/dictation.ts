// Dictation into the panel's text field (the mic button): the words heard so far go after what
// the person typed or edited, so they can fix a misheard word while still talking. Pure, so it
// can be tested.

/** The words in what the recognizer heard so far (it may revise the last few as it goes). */
export function wordsOf(heard: string | null): string[] {
  return (heard ?? "").trim().split(/\s+/).filter((word) => word.length > 0);
}

/**
 * The field's text: `base` (typed or edited by the person) then the heard words not already in
 * it (`used` of them are), with one space between.
 */
export function dictatedValue(base: string, heard: readonly string[], used: number): string {
  const added = heard.slice(used).join(" ");
  if (added.length === 0) return base;
  if (base.trim().length === 0) return added;
  return `${base.replace(/\s+$/, "")} ${added}`;
}
