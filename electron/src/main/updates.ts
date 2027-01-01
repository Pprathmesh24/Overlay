// Keeps release builds up to date through Electron's autoUpdater (Squirrel.Mac). The newest
// version is described by releases.json on the latest GitHub Release (scripts/release-electron.sh).
// It's downloaded quietly and installed when the person chooses Restart, or the next time they
// quit: never in the middle of a task.
//
// macOS only installs an update signed with the same certificate as the running app, so one
// signed by anybody else is refused. Checked 2027-01-01 with the local certificate.

import type { Logger } from "./timingLog";

export const UPDATE_FEED = "https://github.com/Pprathmesh24/Overlay/releases/latest/download/releases.json";

/** The part of Electron's `autoUpdater` this uses. */
export interface UpdaterLike {
  setFeedURL(options: { url: string; serverType: "json" }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  on(event: "update-available" | "update-not-available", listener: () => void): unknown;
  on(event: "update-downloaded", listener: (event: unknown, notes: string, name: string) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type UpdateState =
  | { kind: "idle" | "checking" | "upToDate" | "downloading" | "failed" }
  /** `version` is null when the feed didn't name one. */
  | { kind: "ready"; version: string | null };

const FIRST_CHECK_MS = 30_000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1_000;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export class Updates {
  private current: UpdateState = { kind: "idle" };
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly deps: {
      updater: UpdaterLike;
      log: Logger;
      changed(state: UpdateState): void;
      /** Stops the helper and saves what's pending, before the app is replaced. */
      shutDown(): Promise<void>;
    },
  ) {}

  get state(): UpdateState {
    return this.current;
  }

  start(): void {
    const { updater, log } = this.deps;
    updater.on("update-available", () => this.set({ kind: "downloading" }));
    updater.on("update-not-available", () => this.set({ kind: "upToDate" }));
    updater.on("update-downloaded", (_event, _notes, name) => this.set({ kind: "ready", version: VERSION.test(name) ? name : null }));
    updater.on("error", () => this.set({ kind: "failed" }));
    try {
      updater.setFeedURL({ url: UPDATE_FEED, serverType: "json" });
    } catch {
      log.write("update unavailable"); // An unsigned copy.
      return this.set({ kind: "failed" });
    }
    this.timers = [setTimeout(() => this.check(), FIRST_CHECK_MS), setInterval(() => this.check(), CHECK_EVERY_MS)];
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  check(): void {
    if (["checking", "downloading", "ready"].includes(this.current.kind)) return;
    this.set({ kind: "checking" });
    try {
      this.deps.updater.checkForUpdates();
    } catch {
      this.set({ kind: "failed" });
    }
  }

  async restart(): Promise<void> {
    if (this.current.kind !== "ready") return;
    this.stop();
    await this.deps.shutDown();
    this.deps.updater.quitAndInstall();
  }

  private set(state: UpdateState): void {
    this.current = state;
    this.deps.log.write("update state", { state: state.kind, version: state.kind === "ready" ? state.version : undefined });
    this.deps.changed(state);
  }
}

/** The menu's line about updates. */
export function updateLabel(state: UpdateState): { label: string; action: "check" | "restart" | null } {
  switch (state.kind) {
    case "ready":
      return { label: state.version ? `Restart to Update to ${state.version}` : "Restart to Update", action: "restart" };
    case "checking":
      return { label: "Checking for Updates…", action: null };
    case "downloading":
      return { label: "Downloading Update…", action: null };
    case "upToDate":
      return { label: "Up to Date. Check Again", action: "check" };
    case "failed":
      return { label: "Couldn't Update. Try Again", action: "check" };
    default:
      return { label: "Check for Updates", action: "check" };
  }
}
