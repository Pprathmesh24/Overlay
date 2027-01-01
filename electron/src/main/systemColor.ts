// Colours Electron reads from macOS, as the "#rrggbb" the pages use. Apart from appearance.ts so
// it can be tested without Electron.

/**
 * "#rrggbb" from what Electron gives: getAccentColor's "rrggbbaa", or getColor's "#rrggbbaa" or
 * "#rrggbb". The fallback when it can't be read.
 */
export function systemColorHex(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const hex = raw.startsWith("#") ? raw.slice(1) : raw;
  return /^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex) ? `#${hex.slice(0, 6).toLowerCase()}` : fallback;
}
