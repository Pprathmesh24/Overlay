// The Settings window's logic, apart from the window so it can be tested: the same panes,
// wording and behaviour as the Swift app's SettingsView (Sources/OverlayApp/SettingsView.swift).
//
// Privacy: the API key passes through once, to be saved, and is never kept, sent back or
// logged.

import type { Appearance, SettingsOption, SettingsViewState, SymbolIcon } from "../shared/ipc";
import type { HelperSettings, HelperVoice, PermissionKind, PermissionsStatus } from "../shared/protocol";
import { HelperError, type HelperClient } from "./helper/helperClient";
import {
  helperSettings,
  importHelperSettings,
  isModelId,
  isOcrMode,
  isVoiceId,
  MODELS,
  OCR_MODE_LABELS,
  OCR_MODES,
  WAKE_WORD,
  type Settings,
} from "./settings";
import {
  isSettingsSection,
  needsAttention,
  openingSection,
  SECTION_TITLES,
  SETTINGS_SECTIONS,
  type SettingsSection,
} from "./settingsSection";
import type { Logger } from "./timingLog";

export interface SettingsStore {
  get(): Settings;
  /** Changes and saves. */
  update(partial: Partial<Settings>): void;
}

export interface SettingsDeps {
  store: SettingsStore;
  request: HelperClient["request"];
  /** The app's permission path (Screen Recording is asked from the app itself, screenPermission.ts). */
  requestPermissions(kinds: PermissionKind[]): void;
  /** Sends the wake word setting to the helper (and updates the menu). */
  wakeWordChanged(): void;
  hasKey(): boolean;
  saveKey(key: string): Promise<boolean>;
  /** Where the key is kept, shown under its field. */
  keyNote: string;
  /** Shows the state in the window, when it's open. */
  push(state: SettingsViewState): void;
  log: Logger;
  version: string;
  /** Whether this build has somewhere to send error reports. */
  canReportErrors?: boolean;
  /** SF Symbols as data URLs, by pane. */
  icons?: Partial<Record<SettingsSection, SymbolIcon>>;
  /** A model fixed for this run (OVERLAY_MODEL, development), shown instead of the setting. */
  lockedModel?: string | null;
  /** Permission status refresh while the window is open (Swift: every second). */
  refreshEveryMs?: number;
  /** The system's accent colour, contrast and transparency settings, and SF Symbols. */
  appearance?: () => Appearance;
}

export const DEFAULT_APPEARANCE: Appearance = { accent: "#007aff", selection: "#0064e1", highContrast: false, reduceTransparency: false, symbols: {} };

const PREVIEW_MAX_MS = 15_000;

export class SettingsController {
  private open = false;
  private helperReady = false;
  private permissions: PermissionsStatus | null = null;
  private keySaveFailed = false;
  private voices: HelperVoice[] | null = null;
  private previewing = false;
  private previewTimer: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SettingsDeps) {}

  // MARK: From the app

  /** The window is about to show: pick the pane (Swift `SettingsSection.opening`), load voices. */
  opened(): void {
    this.open = true;
    const settings = this.deps.store.get();
    const section = openingSection({
      remembered: settings.settingsSection,
      needsPermissions: this.permissions !== null && (!this.permissions.accessibility || !this.permissions.screenRecording),
      needsKey: !this.deps.hasKey(),
    });
    this.deps.store.update({ settingsSection: section });
    this.keySaveFailed = false;
    this.loadVoices();
    this.refreshPermissions();
    clearInterval(this.refreshTimer);
    this.refreshTimer = setInterval(() => this.refreshPermissions(), this.deps.refreshEveryMs ?? 1_000);
    this.render();
  }

  /** The window closed: as Swift's `onDisappear`, the preview stops. */
  closed(): void {
    this.open = false;
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    if (this.previewing) this.stopPreview();
  }

  get isOpen(): boolean {
    return this.open;
  }

  setPermissions(status: PermissionsStatus): void {
    this.permissions = status;
    this.render();
  }

  /** The helper is (again) ready: start from its settings the first time, then push ours. */
  async helperStarted(): Promise<void> {
    this.helperReady = true;
    let settings = this.deps.store.get();
    if (!settings.helperSettingsOwned) {
      try {
        const read = await this.deps.request("settings.read");
        settings = importHelperSettings(settings, read);
        this.deps.store.update(settings);
        this.deps.log.write("settings imported", { ocr: settings.ocrMode, lower_sound: settings.lowerSound });
      } catch (error) {
        // An older helper: it keeps using the Swift app's settings, and nothing is pushed.
        this.deps.log.write("settings import_failed", { code: codeOf(error) });
      }
    }
    if (this.deps.store.get().helperSettingsOwned) this.applyToHelper(helperSettings(this.deps.store.get()));
    if (this.open) this.loadVoices();
    this.render();
  }

  helperStopped(): void {
    this.helperReady = false;
    this.previewing = false;
    this.render();
  }

  /** A `speech` event: a preview that finished frees the button. */
  speechEvent(type: string): void {
    if (type === "finished" && this.previewing) {
      this.previewing = false;
      clearTimeout(this.previewTimer);
      this.render();
    }
  }

  private async saveKey(key: string): Promise<void> {
    const saved = await this.deps.saveKey(key).catch(() => false);
    this.keySaveFailed = !saved;
    this.deps.log.write("settings key_saved", { ok: saved });
    this.render();
  }

  /** The wake word was changed elsewhere (the menu). */
  refresh(): void {
    this.render();
  }

  // MARK: From the window

  act(action: unknown): void {
    if (typeof action !== "object" || action === null) return;
    const data = action as Record<string, unknown>;
    switch (data.type) {
      case "select":
        if (isSettingsSection(data.section)) {
          this.deps.store.update({ settingsSection: data.section });
        }
        break;
      case "grant":
        if (data.what === "accessibility") this.deps.requestPermissions(["accessibility"]);
        else if (data.what === "screenRecording") this.deps.requestPermissions(["screenRecording"]);
        else if (data.what === "hearing") this.requestHearing();
        break;
      case "saveKey": {
        if (typeof data.key !== "string") return;
        void this.saveKey(data.key);
        return; // Shown once it's saved.
      }
      case "setModel":
        if (this.deps.lockedModel || !isModelId(data.model)) return;
        this.deps.store.update({ model: data.model });
        this.deps.log.write("settings model", { model: data.model });
        break;
      case "setWakeWord":
        if (typeof data.on !== "boolean") return;
        this.deps.store.update({ wakeWord: data.on });
        if (data.on && !this.canHear) this.requestHearing();
        this.deps.wakeWordChanged();
        break;
      case "setLowerSound":
        if (typeof data.on !== "boolean") return;
        this.changeHelperSetting({ lowerSound: data.on });
        break;
      case "setSpeakSteps":
        if (typeof data.on !== "boolean") return;
        this.deps.store.update({ speakSteps: data.on });
        break;
      case "setVoice":
        if (!isVoiceId(data.voice)) return;
        if (this.voices && !this.voices.some((voice) => voice.id === data.voice)) return;
        this.changeHelperSetting({ voice: data.voice });
        break;
      case "preview":
        this.preview();
        break;
      case "stopPreview":
        this.stopPreview();
        break;
      case "setOcrMode":
        if (!isOcrMode(data.mode)) return;
        this.changeHelperSetting({ ocrMode: data.mode });
        break;
      case "setErrorReports":
        if (typeof data.on !== "boolean" || !this.deps.canReportErrors) return;
        this.deps.store.update({ errorReports: data.on });
        this.deps.log.write("settings error_reports", { on: data.on });
        break;
      default:
        return;
    }
    this.render();
  }

  // MARK: State

  view(): SettingsViewState {
    const settings = this.deps.store.get();
    const status = this.permissions;
    const accessibility = status?.accessibility ?? false;
    const screenRecording = status?.screenRecording ?? false;
    const hasKey = this.deps.hasKey();
    const canHear = this.canHear;
    const sections = SETTINGS_SECTIONS;
    const section = isSettingsSection(settings.settingsSection) && (sections as readonly string[]).includes(settings.settingsSection) ? settings.settingsSection : "permissions";
    const model = this.deps.lockedModel || settings.model;
    const models: SettingsOption[] = MODELS.map((option) => ({ value: option.id, label: `${option.name} (${option.detail})` }));
    // As in Swift, a model id that isn't one of the three is listed as it is.
    if (!MODELS.some((option) => option.id === model)) models.push({ value: model, label: model });
    return {
      appearance: this.deps.appearance?.() ?? DEFAULT_APPEARANCE,
      section,
      sidebar: sections.map((id) => ({
        id,
        title: SECTION_TITLES[id],
        icon: this.deps.icons?.[id] ?? null,
        attention: status !== null && needsAttention(id, { accessibility, screenRecording, hasKey, wakeWord: settings.wakeWord, canHear }),
      })),
      version: this.deps.version,
      helperReady: this.helperReady && status !== null,
      accessibility,
      screenRecording,
      canHear,
      hasKey,
      keySaveFailed: this.keySaveFailed,
      keyNote: this.deps.keyNote,
      model,
      models,
      modelLockedNote: this.deps.lockedModel ? "Set by OVERLAY_MODEL for this run." : null,
      wakeWord: settings.wakeWord,
      wakeWordLabel: `Listen for "${WAKE_WORD}"`,
      lowerSound: settings.lowerSound,
      speakSteps: settings.speakSteps,
      voice: settings.voice,
      voices: this.voices
        ? {
            natural: this.voices.filter((voice) => voice.kind === "natural").map(voiceOption),
            system: this.voices.filter((voice) => voice.kind !== "natural").map(voiceOption),
          }
        : null,
      previewing: this.previewing,
      ocrMode: settings.ocrMode,
      ocrModes: OCR_MODES.map((mode) => ({ value: mode, label: OCR_MODE_LABELS[mode] })),
      errorReports: this.deps.canReportErrors ? settings.errorReports === true : null,
    };
  }

  // MARK: Helpers

  private get canHear(): boolean {
    return this.permissions?.microphone === "granted" && this.permissions.speechRecognition === "granted";
  }

  private render(): void {
    if (this.open) this.deps.push(this.view());
  }

  /** Swift `requestHearing`: the helper asks the first time and opens System Settings after a refusal. */
  private requestHearing(): void {
    this.deps.requestPermissions(["microphone", "speechRecognition"]);
  }

  private refreshPermissions(): void {
    if (!this.helperReady) return;
    this.deps
      .request("permissions.status")
      .then((status) => {
        const before = this.canHear;
        this.permissions = status;
        // As in Swift: once hearing is allowed, the wake word (if on) starts listening.
        if (this.canHear !== before) this.deps.wakeWordChanged();
        this.render();
      })
      .catch(() => {});
  }

  private changeHelperSetting(change: Partial<HelperSettings>): void {
    // From now on the helper settings are the person's: pushed at every start.
    this.deps.store.update({ ...change, helperSettingsOwned: true });
    this.applyToHelper(change);
    const fields: Record<string, string | boolean> = {};
    if (change.ocrMode !== undefined) fields.ocr = change.ocrMode;
    if (change.lowerSound !== undefined) fields.lower_sound = change.lowerSound;
    if (change.voice !== undefined) fields.voice = change.voice.startsWith("natural:") ? "natural" : "system";
    this.deps.log.write("settings changed", fields);
  }

  private applyToHelper(change: Partial<HelperSettings>): void {
    if (!this.helperReady) return;
    this.deps.request("settings.apply", change).catch((error: unknown) => this.deps.log.write("settings apply_failed", { code: codeOf(error) }));
  }

  private loadVoices(): void {
    if (!this.helperReady) return;
    this.deps
      .request("speech.voices")
      .then((result) => {
        this.voices = Array.isArray(result?.voices) ? result.voices.filter(isHelperVoice) : [];
        this.render();
      })
      .catch((error: unknown) => {
        this.deps.log.write("settings voices_failed", { code: codeOf(error) });
      });
  }

  private preview(): void {
    const { voice, speakSteps } = this.deps.store.get();
    if (!speakSteps || !this.helperReady) return;
    this.previewing = true;
    clearTimeout(this.previewTimer);
    // The helper says when the line has finished (`speech` finished); this is in case it doesn't.
    this.previewTimer = setTimeout(() => {
      this.previewing = false;
      this.render();
    }, PREVIEW_MAX_MS);
    this.deps.request("speech.preview", { voice }).catch((error: unknown) => {
      this.deps.log.write("settings preview_failed", { code: codeOf(error) });
      this.previewing = false;
      clearTimeout(this.previewTimer);
      this.render();
    });
  }

  private stopPreview(): void {
    this.previewing = false;
    clearTimeout(this.previewTimer);
    this.deps.request("speech.stopPreview").catch(() => {});
  }
}

function voiceOption(voice: HelperVoice): SettingsOption {
  return { value: voice.id, label: voice.detail ? `${voice.name} (${voice.detail})` : voice.name };
}

function isHelperVoice(value: unknown): value is HelperVoice {
  if (typeof value !== "object" || value === null) return false;
  const voice = value as Record<string, unknown>;
  return isVoiceId(voice.id) && typeof voice.name === "string" && typeof voice.detail === "string";
}

function codeOf(error: unknown): string {
  return error instanceof HelperError ? error.code : "unknown";
}
