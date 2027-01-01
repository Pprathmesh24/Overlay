// Overlay Electron: a menu-bar app that reads the screen through the native helper,
// asks Claude for the next step, and puts a glow around that control.
//
// For now Overlay guides, it never clicks or types.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, autoUpdater, BrowserWindow, desktopCapturer, dialog, Menu, nativeImage, nativeTheme, safeStorage, screen, shell, systemPreferences } from "electron";
import { DRAW_HOTKEY, HOTKEY, type PermissionKind, type PermissionsStatus, type VoiceEvent } from "../shared/protocol";
import { currentAppearance, onAppearanceChange } from "./appearance";
import { ErrorReports } from "./errorReports";
import { LocalAppMemory, PackStore } from "./guide/appMemory";
import { ClaudeGuideModel, createClaudeClient, type GuideModel } from "./guide/claude";
import { glassAddonPath, loadGlass } from "./glass";
import type { FocusArea } from "./guide/focusArea";
import { GuideController, type GuideHelper, type GuideView } from "./guide/guideController";
import { HelperClient, HelperError, type HelperState } from "./helper/helperClient";
import { helperCommand, resolveHelperPath } from "./helper/helperPath";
import { PressInterpreter } from "./holdToTalk";
import { FileKeyStore, SystemKeyStore, type KeyStore } from "./keyStore";
import { boxWhere } from "./panelLayout";
import {
  answered,
  cleared,
  dictationStarted,
  dictationStopped,
  failed,
  listening,
  questionAsked,
  stepShown,
  stoppedListening,
  workStage,
  working,
} from "./panelModel";
import { typedAction, voiceAction, voiceIntent } from "./voiceCommand";
import { PATHS } from "./paths";
import { askForScreenRecording } from "./screenPermission";
import { loadSettings, saveSettings, validateSettings, WAKE_WORD, type Settings } from "./settings";
import { SettingsController } from "./settingsController";
import { FileLog } from "./timingLog";
import { OverlayTray } from "./tray";
import { Updates } from "./updates";
import { DrawWindows, type DrawMode } from "./windows/drawWindows";
import { OverlayWindows } from "./windows/overlayWindows";
import { PanelWindow } from "./windows/panelWindow";
import { sectionIcons, SettingsWindow } from "./windows/settingsWindow";

interface BuildInfo {
  /** A published release, which updates itself. */
  updates?: boolean;
  version?: string;
  commit?: string;
  /** Signed with an Apple Developer ID. */
  appleSigned?: boolean;
  /** Where error reports go (errorReports.ts). */
  reportsDsn?: string;
}

function readBuildInfo(): BuildInfo {
  try {
    return JSON.parse(readFileSync(PATHS.buildInfo, "utf8")) as BuildInfo;
  } catch {
    return {};
  }
}

// Development only: a separate data folder (settings, single-instance lock) and log, so a copy
// run from the source can be tried while the installed app keeps running.
const devDataFolder = !app.isPackaged ? process.env.OVERLAY_USER_DATA?.trim() : undefined;
if (devDataFolder) app.setPath("userData", devDataFolder);

const logPath = devDataFolder
  ? join(devDataFolder, "overlay.log")
  : process.platform === "darwin"
    ? join(homedir(), "Library", "Logs", "Overlay Electron", "overlay.log")
    : join(app.getPath("logs"), "overlay.log");
const log = new FileLog(logPath, undefined, process.env.OVERLAY_LOG_ECHO === "1");

let reports: ErrorReports | undefined;
process.on("uncaughtException", (error) => {
  log.write("main uncaught", { name: error.name });
  void reports?.error("main", error);
});
process.on("unhandledRejection", (reason) => {
  log.write("main unhandled_rejection", { name: reason instanceof Error ? reason.name : "unknown" });
  void reports?.error("main", reason);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void app.whenReady().then(start);
}

async function start(): Promise<void> {
  const buildInfo = readBuildInfo();
  const development =
    !app.isPackaged;
  const version = app.getVersion();
  // A model fixed for this run, instead of Settings → AI Model.
  const lockedModel = process.env.OVERLAY_MODEL?.trim() || null;
  log.write("launch", {
    version,
    electron: process.versions.electron,
    packaged: app.isPackaged,
    development,
    commit: buildInfo.commit,
  });
  app.dock?.hide();
  // A menu-bar app: closing or destroying windows never quits it.
  app.on("window-all-closed", () => {});

  const settingsPath = join(app.getPath("userData"), "settings.json");
  let settings: Settings = loadSettings(settingsPath);
  const settingsStore = {
    get: () => settings,
    update: (partial: Partial<Settings>) => {
      settings = validateSettings({ ...settings, ...partial });
      if (!saveSettings(settingsPath, settings)) log.write("settings save_failed");
    },
  };

  const errorReports = new ErrorReports({
    dsn: (development ? process.env.OVERLAY_REPORTS_DSN : undefined) ?? buildInfo.reportsDsn ?? null,
    enabled: () => settings.errorReports === true,
    version,
    system: { name: process.platform === "darwin" ? "macOS" : process.platform, version: process.getSystemVersion(), arch: process.arch },
    log,
  });
  reports = errorReports;
  app.on("render-process-gone", (_event, _contents, details) => {
    if (details.reason !== "clean-exit" && details.reason !== "killed") void errorReports.stopped("window", details.reason);
  });

  const systemKeys = !development && (process.platform !== "darwin" || buildInfo.appleSigned === true);
  const keyStore: KeyStore = systemKeys ? new SystemKeyStore(join(app.getPath("userData"), "api-key"), safeStorage) : new FileKeyStore();
  await keyStore.open();

  // MARK: Helper

  const helperPath = resolveHelperPath({
    env: process.env,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    cwd: process.cwd(),
  });
  const client = new HelperClient({
    log,
    spawn: () => {
      const command = helperCommand(helperPath, process.execPath, process.env, process.pid);
      return spawn(command.command, command.args, { env: command.env, stdio: ["pipe", "pipe", "pipe"] });
    },
  });

  // MARK: Windows

  const overlays = new OverlayWindows(log);
  const glass = loadGlass({
    platform: process.platform,
    path: glassAddonPath({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath() }),
    env: process.env,
    load: (path) => require(path),
  });
  log.write("glass", { available: glass.addon !== null, problem: glass.problem ?? undefined });
  /** How the person started talking, for the panel's hint: set before the helper says it's listening. */
  let listenSource: "hold" | "click" | null = null;
  const panel = new PanelWindow(
    {
      act: (action) => {
        switch (action.type) {
          case "submit":
            // Sending while dictating: what's in the field is the request; the rest is dropped.
            if (panel.current.dictating) endDictation(false);
            return route(action.text, "typed");
          case "focus":
            // A click in the field: the caret goes where they clicked.
            return panel.focusForTyping(false);
          case "next":
            return guide.next();
          case "wrongSpot":
            return guide.wrongSpot();
          case "showAgain":
            return guide.showAgain();
          case "close":
            return closePanel();
          case "mic":
            return micPressed();
          case "stopSpeaking":
            client.request("speech.stop").catch(() => {});
            return panel.update({ speaking: false });
          case "openSettings":
            return settingsWindow.show();
          case "draw":
            return startDrawing("click");
          case "clearFocus":
            log.write("draw clear", { reason: "button" });
            return clearFocus();
        }
      },
      rendererGone: (reason, code) => log.write("panel renderer_gone", { reason, code }),
      shownForTyping: (key) => log.write("panel shown", { key }),
      placed: (displayId, place) => {
        const places = { ...settings.panelPlaces };
        // The newest last: the oldest are dropped first when there are too many.
        delete places[displayId];
        settingsStore.update({ panelPlaces: { ...places, [displayId]: place } });
        log.write("panel placed", { dx: place.dx, dy: place.dy });
      },
      resized: (width) => {
        settingsStore.update({ panelWidth: width });
        log.write("panel width", { width });
      },
    },
    {
      glass: glass.addon,
      width: settings.panelWidth,
      places: () => settings.panelPlaces,
      reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
      systemTone: () => (nativeTheme.shouldUseDarkColors ? "dark" : "light"),
      log,
    },
  );

  /** Esc or the close button: stops everything and hides the panel. */
  function closePanel(): void {
    log.write("panel close");
    // Closing the panel while listening throws away what was heard (Swift 0.12.6).
    if (panel.current.bar === "listening" || panel.current.dictating) client.request("voice.drop").catch(() => {});
    listenSource = null;
    guide.clear();
    draws.clear();
    focusArea = null;
    panel.update(cleared());
    panel.hide();
  }

  // MARK: Drawing around what the person means

  /** The loop drawn last: the next question is about what's inside it (asking uses it up). */
  let focusArea: FocusArea | null = null;
  const draws = new DrawWindows(
    {
      drawn: (area) => {
        focusArea = area;
        panel.update({ drawing: false, focus: true });
        // Now ask about it: type, or hold ⌃⌥Space and say it.
        panel.showForTyping();
      },
      cancelled: () => panel.update({ drawing: false }),
    },
    log,
  );

  function startDrawing(mode: DrawMode): void {
    if (!isReady()) return settingsWindow.show();
    panel.update({ drawing: true });
    draws.start(mode);
  }

  function clearFocus(): void {
    focusArea = null;
    draws.clear();
    panel.update({ drawing: false, focus: false });
  }

  /**
   * The mic button: dictation into the text field until it's pressed again. The words can be
   * edited while they come in and afterwards; Return or the arrow sends. While holding ⌃⌥Space
   * (or after the wake word) the mic sends what was heard, as before.
   */
  function micPressed(): void {
    if (panel.current.dictating) return endDictation(true);
    if (panel.current.bar === "listening") {
      log.write("mic send");
      client.request("voice.endHold").catch(() => {});
      return;
    }
    if (!isReady()) return settingsWindow.show();
    log.write("mic start");
    listenSource = "click";
    startListening();
  }

  /** Stops dictation. `keep`: the last words still arriving go into the field; else they're dropped. */
  function endDictation(keep: boolean): void {
    log.write("mic stop", { keep });
    listenSource = null;
    if (keep) {
      // The helper sends the last words as `heard`, which fill the field and end dictation.
      dictationEnding = true;
      client.request("voice.endHold").catch(() => {
        dictationEnding = false;
        panel.update(dictationStopped(null));
      });
      return;
    }
    dictationEnding = false;
    client.request("voice.drop").catch(() => {});
    panel.update(dictationStopped(null));
  }
  /** The mic stopped dictation and the last words are on their way. */
  let dictationEnding = false;

  function startListening(): void {
    client.request("voice.beginHold").catch((error: unknown) => {
      listenSource = null;
      log.write("hold failed", { code: error instanceof HelperError ? error.code : "unknown" });
      if (error instanceof HelperError && error.code === "no_permission") {
        panel.showWithoutFocus();
        panel.update(failed("Overlay needs microphone and speech recognition permission to listen.", "settings"));
        void requestPermissions(["microphone", "speechRecognition"]);
      }
    });
  }

  /** Where the highlight is, said from the panel ("On your left display"). */
  function whereIs(frame: { x: number; y: number; width: number; height: number } | null) {
    const surface = panel.surface;
    if (!frame || !surface) return null;
    const displays = screen.getAllDisplays().map((display) => ({ id: display.id, bounds: display.bounds, scaleFactor: display.scaleFactor }));
    return boxWhere(frame, surface, displays);
  }

  const view: GuideView = {
    showStatus: (status, appName) => {
      if (status) panel.update(workStage(panel.current, status, appName));
    },
    showStep: (step) => panel.update(stepShown(step)),
    showQuestion: (message) => panel.update(questionAsked(message)),
    showAnswer: (message) => panel.update(answered(message)),
    // No key: the error offers Settings (permissions add it in onNeedsPermission).
    showError: (message) => panel.update(failed(message, hasKey() ? null : "settings")),
    hideBox: () => {
      overlays.show(null);
      panel.update({ boxWhere: null });
    },
    prepareBox: () => overlays.prepare(),
    showBox: (frame) => {
      overlays.show(frame);
      panel.update({ boxWhere: whereIs(frame) });
    },
    clearBox: () => {
      overlays.clear();
      panel.update({ boxWhere: null });
    },
    stepNote: (note) => panel.update({ stepNote: note }),
  };

  const helper: GuideHelper = {
    capture: () => client.request("capture"),
    elementFrame: (id) => client.request("element.frame", { id }),
    windowFrame: () => client.request("window.frame"),
    inputState: () => client.request("input.state"),
    screenCheck: (use) => client.request("screen.check", { use }),
    readText: () => client.request("text.read"),
    say: (text) => client.request("speech.say", { text }),
    stopSpeech: () => client.request("speech.stop"),
    setEchoCancelling: (on) => client.request("voice.setEchoCancelling", { on }),
  };

  // The key and the model setting are read each round, so a new key or model needs no
  // restart ("Used from the next task").
  let cachedModel: { key: string; id: string; model: GuideModel } | undefined;
  const model = (): GuideModel | null => {
    const result = keyStore.load();
    if (!result.ok) {
      log.write("key unavailable", { problem: result.problem });
      return null;
    }
    const id = lockedModel ?? settings.model;
    if (cachedModel?.key !== result.key || cachedModel.id !== id) {
      cachedModel = { key: result.key, id, model: new ClaudeGuideModel(createClaudeClient(result.key), id) };
    }
    return cachedModel.model;
  };
  const hasKey = () => keyStore.load().ok;

  // Learned app knowledge lives with the Swift app's packs, so both apps learn together. A
  // development copy run with its own data folder keeps its own packs.
  const packFolder = devDataFolder ? join(devDataFolder, "Packs") : join(app.getPath("appData"), "Overlay", "Packs");
  const memory = new LocalAppMemory(new PackStore(packFolder), (event, fields) => log.write(event, fields));
  const decodeBitmap = (jpegBase64: string) => {
    const picture = nativeImage.createFromBuffer(Buffer.from(jpegBase64, "base64"));
    if (picture.isEmpty()) return null;
    const { width, height } = picture.getSize();
    return { width, height, data: picture.toBitmap() };
  };
  const guide = new GuideController({
    helper,
    memory,
    // Off with OVERLAY_USE_LEARNED_KNOWLEDGE=0 (the Swift app's UseLearnedKnowledge): packs still
    // learn, but nothing learned is sent to Claude.
    useLearnedKnowledge: () => process.env.OVERLAY_USE_LEARNED_KNOWLEDGE !== "0",
    model,
    view,
    log,
    onNeedsPermission: () => {
      panel.update({ errorAction: "settings" });
      void requestPermissions(["accessibility", "screenRecording"]);
    },
    speakSteps: () => settings.speakSteps,
    // In memory only, for this round: the screenshot is never written or logged.
    // The drawn area, enlarged for Claude. In memory only, like the screenshot it's cut from.
    cropImage: (jpegBase64, rect) => {
      const picture = nativeImage.createFromBuffer(Buffer.from(jpegBase64, "base64"));
      if (picture.isEmpty()) return null;
      const cut = picture.crop({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
      if (cut.isEmpty()) return null;
      const { width, height } = cut.getSize();
      const longer = Math.max(width, height);
      // Small areas are enlarged so their details are clear; large ones kept to a usual size.
      const scale = longer < 640 ? 640 / longer : longer > 1280 ? 1280 / longer : 1;
      const sized = scale === 1 ? cut : cut.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: "best" });
      return sized.toJPEG(85).toString("base64");
    },
    decodeImage: decodeBitmap,
  });

  function ask(text: string, source: "typed" | "voice"): void {
    // The loop is for this question: it goes now, and the highlight takes over.
    const focus = focusArea;
    if (focus) {
      focusArea = null;
      draws.clear();
    }
    panel.update(working(text));
    guide.ask(text, source, focus).catch((error: unknown) => log.write("task crashed", { name: error instanceof Error ? error.name : "unknown" }));
  }

  /**
   * What the person typed or said goes where the panel shows it should (the Swift app's
   * VoiceRouting): during a step, "next", "show me again" and "wrong spot" work as the buttons and
   * anything else is a message to Overlay; during a question it's the answer; otherwise it's a
   * new request, or a follow-up. "Stop" ends it. The log gets the kind only, never the words.
   */
  function route(text: string, source: "typed" | "voice"): void {
    const phase = guide.phase;
    const action = source === "voice" ? voiceAction(voiceIntent(text), phase) : typedAction(text, phase);
    log.write("route", { source, phase, kind: action.kind, focus: focusArea !== null });
    if (action.kind === "ask") return ask(action.text, source);
    // With a loop drawn, what they say is a new question about it, not a message for the step.
    if (focusArea && (action.kind === "tell" || action.kind === "reply")) return ask(action.text, source);
    if (action.kind === "stop") return closePanel();
    if (panel.current.bar === "listening") panel.update(stoppedListening(panel.current));
    switch (action.kind) {
      case "next":
        return guide.next();
      case "showAgain":
        return guide.repeat();
      case "wrongSpot":
        return guide.wrongSpot();
      case "tell":
        return guide.tell(action.text);
      case "reply":
        return guide.reply(action.text);
      case "ignore":
        return;
    }
  }

  /** The menu or a second launch. (On a hotkey press the helper loads the voice by itself.) */
  function openForTyping(): void {
    if (!isReady()) return settingsWindow.show();
    panel.showForTyping();
    client.request("speech.prepare").catch(() => {});
  }

  // MARK: Settings

  let permissionStatus: PermissionsStatus | null = null;
  /**
   * As the Swift app's `isReady`: Accessibility, Screen Recording and a key. Asking while not
   * ready opens Settings instead. Unknown permissions (no helper yet) don't block: the round
   * then says what's wrong.
   */
  const isReady = () => hasKey() && (permissionStatus === null || (permissionStatus.accessibility && permissionStatus.screenRecording));

  const settingsController: SettingsController = new SettingsController({
    store: settingsStore,
    request: client.request.bind(client) as HelperClient["request"],
    requestPermissions: (kinds) => void requestPermissions(kinds),
    wakeWordChanged: () => {
      tray.update({ wakeWord: settings.wakeWord });
      applyWakeWord();
    },
    hasKey,
    saveKey: (key) => keyStore.save(key),
    keyNote: keyStore.note,
    push: (state) => settingsWindow.push(state),
    log,
    version: `${version}${buildInfo.commit ? ` (${buildInfo.commit})` : ""}`,
    canReportErrors: errorReports.available,
    icons: sectionIcons(),
    lockedModel,
    appearance: currentAppearance,
  });
  const settingsWindow = new SettingsWindow(() => settingsController, log);
  // Light or dark, the accent colour, contrast and transparency: both windows follow at once.
  panel.update({ appearance: currentAppearance() });
  onAppearanceChange(() => {
    panel.update({ appearance: currentAppearance() });
    panel.systemToneChanged();
    settingsController.refresh();
  });

  // MARK: Hold to talk

  const press = new PressInterpreter({
    quickPress: () => (isReady() ? panel.showForTyping() : settingsWindow.show()),
    holdStarted: () => {
      if (!isReady()) return settingsWindow.show();
      log.write("hold start");
      listenSource = "hold";
      startListening();
    },
    holdEnded: () => {
      log.write("hold end");
      client.request("voice.endHold").catch(() => {});
    },
  });

  client.on("hotkey", ({ key, state }) => {
    if (key === DRAW_HOTKEY) {
      if (state === "down") startDrawing("hold");
      else if (state === "up") draws.release();
      return;
    }
    if (key !== HOTKEY) return;
    if (state === "down") press.down();
    else if (state === "up") press.up();
  });

  client.on("voice", (event: VoiceEvent) => {
    // Text stays in memory: shown in the panel or sent as the request, never logged.
    if (event.type !== "partial") log.write("voice", { type: event.type });
    switch (event.type) {
      case "listening":
        // Talking over Overlay stops it.
        client.request("speech.stop").catch(() => {});
        if (listenSource === "click") {
          // Dictation: the words go into the text field, which keeps the keyboard for editing.
          panel.update({ ...dictationStarted(), speaking: false });
          panel.focusForTyping();
          return;
        }
        panel.showWithoutFocus();
        panel.update({ ...listening(panel.current, listenSource ?? "auto"), speaking: false });
        return;
      case "partial":
        panel.update({ heard: event.text });
        return;
      case "heard":
        listenSource = null;
        if (panel.current.dictating || dictationEnding) {
          dictationEnding = false;
          panel.update(dictationStopped(event.text));
          return;
        }
        if (event.text.trim().length > 0) route(event.text.trim(), "voice");
        else panel.update(stoppedListening(panel.current));
        return;
      case "nothing":
        listenSource = null;
        if (panel.current.dictating || dictationEnding) {
          dictationEnding = false;
          panel.update(dictationStopped(null));
          return;
        }
        panel.update(stoppedListening(panel.current));
        return;
    }
  });

  client.on("speech", ({ type }) => {
    log.write("speech event", { type });
    settingsController.speechEvent(type);
    // The answer shows small bars (and a stop button) while it's read aloud.
    if (type === "started" && ["answer", "step", "question"].includes(panel.current.card)) panel.update({ speaking: true });
    if (type === "finished") panel.update({ speaking: false });
  });
  client.on("permissions", (status) => showPermissions(status));

  // MARK: Permissions

  const permissionNames: Record<PermissionKind, string> = {
    accessibility: "Accessibility",
    screenRecording: "Screen Recording",
    microphone: "Microphone",
    speechRecognition: "Speech Recognition",
  };
  let missing: PermissionKind[] = [];

  function showPermissions(status: PermissionsStatus): void {
    permissionStatus = status;
    settingsController.setPermissions(status);
    log.write("permissions", {
      accessibility: status.accessibility,
      screen_recording: status.screenRecording,
      microphone: status.microphone,
      speech_recognition: status.speechRecognition,
    });
    missing = [];
    if (!status.accessibility) missing.push("accessibility");
    if (!status.screenRecording) missing.push("screenRecording");
    if (status.microphone !== "granted") missing.push("microphone");
    if (status.speechRecognition !== "granted") missing.push("speechRecognition");
    tray.update({ missingPermissions: missing.map((kind) => permissionNames[kind]) });
  }

  let permissionPoll: NodeJS.Timeout | undefined;
  async function requestPermissions(kinds: PermissionKind[]): Promise<void> {
    for (const kind of kinds) {
      if (kind === "screenRecording" && process.platform === "darwin") {
        // macOS won't prompt for the helper: ask from the app itself (screenPermission.ts).
        const result = await askForScreenRecording({
          platform: process.platform,
          status: () => systemPreferences.getMediaAccessStatus("screen"),
          listScreens: () => desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }),
          open: (url) => shell.openExternal(url),
        });
        log.write("permissions asked", { kind: "screen_recording", result });
        continue;
      }
      await client.request("permissions.request", { kind }).catch(() => {});
    }
    // The answer comes later (System Settings): poll for a minute.
    clearInterval(permissionPoll);
    let polls = 0;
    permissionPoll = setInterval(() => {
      if (++polls > 30) return clearInterval(permissionPoll);
      client
        .request("permissions.status")
        .then((status) => {
          showPermissions(status);
          if (missing.length === 0) clearInterval(permissionPoll);
        })
        .catch(() => {});
    }, 2_000);
  }

  // MARK: Menu bar

  let updates: Updates | undefined;
  const tray = new OverlayTray(
    {
      version,
      development,
      helper: "starting",
      wakeWord: settings.wakeWord,
      missingPermissions: [],
      update: null,
    },
    {
      checkForUpdates: () => updates?.check(),
      restartToUpdate: () => void updates?.restart(),
      ask: () => openForTyping(),
      settings: () => settingsWindow.show(),
      setWakeWord: (on) => {
        settingsStore.update({ wakeWord: on });
        tray.update({ wakeWord: on });
        applyWakeWord();
        settingsController.refresh();
      },
      requestPermissions: () => void requestPermissions(missing),
      quit: () => app.quit(),
    },
  );

  function applyWakeWord(): void {
    client
      .request("voice.setWakeWord", { enabled: settings.wakeWord, word: WAKE_WORD })
      .catch((error: unknown) => log.write("wake_word failed", { code: error instanceof HelperError ? error.code : "unknown" }));
  }

  // MARK: Helper lifecycle

  let shownSetupAtLaunch = false;

  const helperLabels: Record<HelperState, string> = {
    idle: "not started",
    starting: "starting",
    ready: "ready",
    restarting: "restarting",
    failed: "stopped (see log)",
    stopping: "stopping",
    stopped: "stopped",
  };
  client.onState((state, detail) => {
    log.write("helper state", { state, detail });
    tray.update({ helper: detail === "protocol_mismatch" ? "wrong protocol version" : helperLabels[state] });
    if (state !== "ready") {
      press.reset();
      settingsController.helperStopped();
    }
    if (state === "ready") {
      applyWakeWord();
      void settingsController.helperStarted();
      client
        .request("permissions.status")
        .then((status) => {
          showPermissions(status);
          // As the Swift app at launch: Settings opens when Overlay isn't ready to guide.
          if (!shownSetupAtLaunch) {
            shownSetupAtLaunch = true;
            if (!isReady()) settingsWindow.show();
          }
        })
        .catch(() => {});
    }
    if (state === "failed") {
      void errorReports.stopped("helper", detail ?? null);
      panel.update(
        failed(
          detail === "protocol_mismatch"
            ? "Overlay's helper speaks another protocol version. Rebuild the app and the helper together."
            : "Overlay's helper keeps stopping, so Overlay can't read the screen. Quit and open Overlay again.",
        ),
      );
    }
  });

  if (existsSync(helperPath)) {
    client.start().catch((error: unknown) => log.write("helper start_failed", { code: error instanceof HelperError ? error.code : "unknown" }));
  } else {
    log.write("helper missing", { packaged: app.isPackaged });
    tray.update({ helper: "not found" });
    panel.update(
      failed(
        app.isPackaged
          ? "Overlay's helper is missing from the app. Rebuild it with electron/scripts/build-app.sh."
          : "No helper yet: build it (swift build -c release --product OverlayHelper) or set OVERLAY_HELPER_PATH, e.g. to fake-helper/fake-helper.mjs.",
      ),
    );
  }

  app.on("second-instance", () => openForTyping());
  // The panel's page loads once Overlay has started, so the first press shows it at once.
  setTimeout(() => panel.prepare(), 1_500);

  // The app menu isn't shown (a menu-bar app), but its keys work while an Overlay window is in
  // front: ⌘, for Settings, ⌘W, and copy and paste in text fields (the API key).
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { label: "Settings…", accelerator: "Command+,", click: () => settingsWindow.show() },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      { role: "editMenu" },
      { role: "windowMenu" },
    ]),
  );

  // MARK: Quit

  let helperStopped = false;
  let quitting = false;
  const shutDown = async () => {
    guide.cancel();
    overlays.clear();
    clearInterval(permissionPoll);
    await Promise.allSettled([client.stop(), memory.flush()]);
    helperStopped = true;
  };
  app.on("before-quit", (event) => {
    if (helperStopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    log.write("quit");
    void shutDown().then(() => app.quit());
  });

  // MARK: Updates and error reports

  // Only published releases update themselves: a copy you built yourself is signed differently,
  // so it couldn't install one.
  if (buildInfo.updates === true && process.platform === "darwin") {
    updates = new Updates({
      updater: autoUpdater,
      log,
      changed: (state) => tray.update({ update: state }),
      shutDown: async () => {
        quitting = true;
        log.write("quit", { update: true });
        await shutDown();
        // A window that refuses to close would keep the old version running.
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
      },
    });
    tray.update({ update: updates.state });
    updates.start();
  }

  // Asked once, a while after launch, and never while a task is on screen.
  if (errorReports.available && settings.errorReports === null) {
    const ask = setInterval(() => {
      if (guide.isBusy || !isReady()) return;
      clearInterval(ask);
      void askAboutReports().then((on) => {
        settingsStore.update({ errorReports: on });
        log.write("settings error_reports", { on });
        settingsController.refresh();
      });
    }, 60_000);
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.quit());
}

async function askAboutReports(): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: "question",
    message: "Help fix Overlay when it breaks?",
    detail:
      "Overlay can send the kind of error, where in its code it happened, and the app and macOS versions. " +
      "Never your screen, your requests or your API key. You can change this in Settings → Privacy.",
    buttons: ["Send Error Reports", "Don't Send"],
    defaultId: 0,
    cancelId: 1,
  });
  return response === 0;
}
