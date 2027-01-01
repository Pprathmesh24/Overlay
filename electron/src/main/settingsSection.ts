// The panes of the Settings window, listed in its sidebar: a port of
// Sources/OverlayCore/SettingsSection.swift (0.12.1). Same ids, titles, symbols and rules.

export const SETTINGS_SECTIONS = [
  "permissions",
  "apiKey",
  "model",
  "talk",
  "voice",
  "textRecognition",
  "privacy",
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export const SECTION_TITLES: Record<SettingsSection, string> = {
  permissions: "Permissions",
  apiKey: "API Key",
  model: "AI Model",
  talk: "Talk to Overlay",
  voice: "Voice",
  textRecognition: "Text Recognition",
  privacy: "Privacy",
};

/** SF Symbol shown beside the title. */
export const SECTION_SYMBOLS: Record<SettingsSection, string> = {
  permissions: "lock.shield",
  apiKey: "key",
  model: "sparkles",
  talk: "mic",
  voice: "speaker.wave.2",
  textRecognition: "text.viewfinder",
  privacy: "hand.raised",
};

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === "string" && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/**
 * Where Settings opens: on what still has to be set up before Overlay can guide, otherwise on
 * the pane the person last used.
 */
export function openingSection(options: {
  remembered: string | null;
  needsPermissions: boolean;
  needsKey: boolean;
}): SettingsSection {
  if (options.needsPermissions) return "permissions";
  if (options.needsKey) return "apiKey";
  const { remembered } = options;
  if (isSettingsSection(remembered)) return remembered;
  return "permissions";
}

/** The orange mark beside a pane that needs setting up (SettingsView.needsAttention). */
export function needsAttention(
  section: SettingsSection,
  state: { accessibility: boolean; screenRecording: boolean; hasKey: boolean; wakeWord: boolean; canHear: boolean },
): boolean {
  switch (section) {
    case "permissions":
      return !state.accessibility || !state.screenRecording;
    case "apiKey":
      return !state.hasKey;
    case "talk":
      return state.wakeWord && !state.canHear;
    default:
      return false;
  }
}
