// Asking macOS for Screen Recording from the app itself (0.20.1).
//
// The helper takes the screenshots, and macOS checks Screen Recording against the app that
// started it (Overlay Electron). But macOS won't show its prompt when a helper process asks:
// on 2026-12-10 tccd logged "Service kTCCServiceScreenCapture does not allow prompting;
// returning denied" for the helper's request, and Overlay Electron never appeared in System
// Settings, so the person had nothing to turn on. Asking from the app's own process makes macOS
// add it to the list and show its prompt; the helper's captures are then allowed.
//
// Listing screens is what triggers the request. No thumbnails are made (size 0), so nothing
// is captured or kept here: screenshots still come only from the helper, with password fields
// blacked out.

export const SCREEN_RECORDING_SETTINGS =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

export interface ScreenPermissionDeps {
  platform: NodeJS.Platform;
  /** Electron's `systemPreferences.getMediaAccessStatus("screen")`. */
  status(): string;
  /** Electron's `desktopCapturer.getSources`, called with thumbnails off. */
  listScreens(): Promise<unknown>;
  /** Electron's `shell.openExternal`. */
  open(url: string): Promise<void>;
}

/** What was done, for the log. */
export type ScreenPermissionResult = "not_mac" | "granted" | "asked";

export async function askForScreenRecording(deps: ScreenPermissionDeps): Promise<ScreenPermissionResult> {
  if (deps.platform !== "darwin") return "not_mac";
  if (deps.status() === "granted") return "granted";
  // Registers Overlay Electron with macOS and shows its prompt the first time.
  await deps.listScreens().catch(() => {});
  // macOS 15 and later only offer "Open System Settings" from that prompt, and nothing at all
  // after the first time, so open the pane directly where the switch is.
  await deps.open(SCREEN_RECORDING_SETTINGS).catch(() => {});
  return "asked";
}
