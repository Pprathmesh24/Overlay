// Applies the system's look to a page: the accent colour, Increase Contrast, Reduce
// Transparency, and the SF Symbols (as CSS variables the stylesheets use as masks).
import type { Appearance } from "../shared/ipc";

/** SF Symbol name → the CSS variable that holds its image (tokens.css has fallbacks). */
const SYMBOL_VARIABLES: Record<string, string> = {
  "chevron.right": "--sym-chevron-right",
  "checkmark.circle.fill": "--sym-check-circle",
  "exclamationmark.circle.fill": "--sym-exclamation-circle",
  "xmark.circle": "--sym-xmark-circle",
  "mic.fill": "--sym-mic",
  scope: "--sym-scope",
  "arrow.up": "--sym-arrow-up",
  xmark: "--sym-xmark",
  "stop.fill": "--sym-stop",
  "exclamationmark.triangle.fill": "--sym-warning",
};

let applied = "";

export function applyAppearance(appearance: Appearance | undefined): void {
  if (!appearance) return;
  const key = JSON.stringify([appearance.accent, appearance.selection, appearance.highContrast, appearance.reduceTransparency, Object.keys(appearance.symbols)]);
  if (key === applied) return;
  applied = key;
  const root = document.documentElement;
  if (/^#[0-9a-f]{6}$/i.test(appearance.accent)) root.style.setProperty("--accent", appearance.accent);
  if (/^#[0-9a-f]{6}$/i.test(appearance.selection)) root.style.setProperty("--selection", appearance.selection);
  root.classList.toggle("high-contrast", appearance.highContrast);
  root.classList.toggle("reduce-transparency", appearance.reduceTransparency);
  for (const [name, variable] of Object.entries(SYMBOL_VARIABLES)) {
    const image = appearance.symbols[name];
    if (image && image.startsWith("data:image/png;base64,")) root.style.setProperty(variable, `url("${image}")`);
  }
}
