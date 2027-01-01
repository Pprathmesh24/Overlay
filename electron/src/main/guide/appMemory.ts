// What Overlay learns about each app (an app pack), ported from the Swift app's AppMemory.swift.
// Packs are the same JSON files the Swift app keeps, in the same folder, so what either app
// learned is used by both, and packs from older versions keep loading.
//
// Knowledge is stored by meaning, with position only as a hint:
// - screens, recognized by their landmarks (the stable labels of controls that name parts of the
//   app, never rows, cells, links, text or window titles, which often hold the person's data);
// - the menu bar's menus and the commands seen in them (never recent-item lists or file names);
// - controls Overlay pointed at, with what happened: clicked inside the box and the screen moved
//   on (confirmed), clicked elsewhere (missed), or Wrong spot.
// Only confirmed knowledge is given to Claude as fact (`knowledge`).

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CaptureElement, CaptureResult, Frame } from "../../shared/protocol";
import type { LogFields } from "../timingLog";

export const PACK_FORMAT = 1;

export interface MenuRecord {
  title: string;
  /** Items seen while the menu was open; inside submenus written "Export > PDF". */
  items: string[];
}

export interface ScreenRecord {
  id: string;
  landmarks: string[];
  visits: number;
  firstSeen: string;
  lastSeen: string;
  lastSeenVersion?: string;
}

export interface ControlRecord {
  role: string;
  /** Its visible name; a menu command includes its menus, as "File > Export > PDF". */
  label: string;
  /** The screen it's on; absent for menu commands, which are the same on every screen. */
  screenID?: string;
  /** Its centre relative to the window, 0 to 1 on each axis. A hint only. */
  position?: { x: number; y: number };
  confirmed: number;
  missed: number;
  wrongSpot: number;
  lastConfirmed?: string;
  lastSeenVersion?: string;
}

export interface AppPack {
  format: number;
  app: { bundleID: string; name: string; versions: string[] };
  screens: ScreenRecord[];
  menus: MenuRecord[];
  controls: ControlRecord[];
}

export type ControlOutcome = "confirmed" | "missed" | "wrong_spot";

/** The app-wide part, which changes rarely: the prompt keeps it in the cached part of the request. */
export interface AppKnowledge {
  menus: MenuRecord[];
  /** Menu commands that did the job before, as "File > Export > PDF". */
  confirmedCommands: string[];
}

export interface LearnedKnowledge {
  app: AppKnowledge;
  /** Trusted controls that can be on this screen, as `controlKey`s, to mark them in the element list. */
  confirmedHere: Set<string>;
}

const MAX_LANDMARKS = 60;
const SAME_SCREEN_SIMILARITY = 0.6;
/** Narrowing landmarks to those seen on every visit stops at this few, so a screen keeps what identifies it. */
const MINIMUM_STABLE_LANDMARKS = 5;
/** Two screens that each have this many landmarks the other lacks are different screens. */
const DISTINCT_LANDMARKS_FOR_NEW_SCREEN = 3;
const MAX_CONTROLS = 2_000;
/** Limits on what Claude is given, so a large app can't crowd out the screen. */
const MAX_KNOWLEDGE_MENU_ITEMS = 400;
const MAX_KNOWLEDGE_COMMANDS = 60;
const MAX_LABEL = 60;

/** Controls that name parts of the app rather than data in it (`AppMemory.landmarkRoles`). */
export const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  "AXButton", "AXMenuButton", "AXPopUpButton", "AXTab", "AXTabButton",
  "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle", "AXSearchField", "AXComboBox", "AXSwitch",
]);
/** Roles learned as controls: the landmarks and menus. Rows, cells, links, fields and words are left out. */
const CONTROL_ROLES: ReadonlySet<string> = new Set([...LANDMARK_ROLES, "AXMenuItem", "AXMenuBarItem"]);
/** The system's Apple menu, and the Window menu, whose items are the person's windows. */
const IGNORED_MENUS: ReadonlySet<string> = new Set(["apple", "window"]);

export const isTrusted = (control: ControlRecord): boolean => control.confirmed > 0 && control.wrongSpot < control.confirmed;

/** A learned control's identity, compared without regard to case. */
export const controlKey = (role: string, label: string): string => `${role}\u0000${label.toLowerCase()}`;

export function emptyPack(bundleID: string, name: string): AppPack {
  return { format: PACK_FORMAT, app: { bundleID, name, versions: [] }, screens: [], menus: [], controls: [] };
}

/** Swift's date format: ISO 8601 without fractions of a second, which its reader rejects. */
export const packDate = (date: Date): string => date.toISOString().replace(/\.\d+Z$/, "Z");

export function landmarks(elements: readonly CaptureElement[]): string[] {
  const labels = new Set<string>();
  for (const element of elements) {
    if (!LANDMARK_ROLES.has(element.role) || element.secure) continue;
    const label = (element.label ?? "").trim().toLowerCase();
    if (label.length > 0 && label.length <= MAX_LABEL) labels.add(label);
  }
  return [...labels].sort(compareStrings).slice(0, MAX_LANDMARKS);
}

/** Weighted Jaccard similarity: shared weight divided by total weight. */
function similarity(a: ReadonlySet<string>, b: ReadonlySet<string>, weight: (label: string) => number): number {
  let union = 0;
  let shared = 0;
  for (const label of new Set([...a, ...b])) {
    const w = weight(label);
    union += w;
    if (a.has(label) && b.has(label)) shared += w;
  }
  return union === 0 ? 0 : shared / union;
}

/**
 * Rarer labels say more about which screen this is (smoothed inverse document frequency): a
 * toolbar button on every screen weighs 1, a button on one screen of ten about 2.7.
 */
function rarityWeights(pack: AppPack): (label: string) => number {
  const screensWithLabel = new Map<string, number>();
  for (const screen of pack.screens) {
    for (const label of new Set(screen.landmarks)) screensWithLabel.set(label, (screensWithLabel.get(label) ?? 0) + 1);
  }
  const total = pack.screens.length;
  return (label) => Math.log((1 + total) / (1 + (screensWithLabel.get(label) ?? 0))) + 1;
}

/** The known screen that best matches these landmarks, if any matches well enough. */
export function matchScreen(current: readonly string[], pack: AppPack): ScreenRecord | null {
  const now = new Set(current);
  const weight = rarityWeights(pack);
  let best: { screen: ScreenRecord; score: number } | null = null;
  for (const screen of pack.screens) {
    const known = new Set(screen.landmarks);
    const onlyKnown = [...known].filter((label) => !now.has(label)).length;
    const onlyNow = [...now].filter((label) => !known.has(label)).length;
    if (Math.min(onlyKnown, onlyNow) >= DISTINCT_LANDMARKS_FOR_NEW_SCREEN) continue;
    const score = similarity(now, known, weight);
    if (!best || score > best.score) best = { screen, score };
  }
  return best && best.score >= SAME_SCREEN_SIMILARITY ? best.screen : null;
}

/** A path, or a name ending in a short extension such as "invoice.pdf". */
export const looksLikeFile = (label: string): boolean => label.includes("/") || /\.[A-Za-z0-9]{1,5}$/.test(label);

function menuPathOf(element: CaptureElement): string[] | null {
  const path = element.menuPath;
  return Array.isArray(path) && path.every((part) => typeof part === "string") ? (path as string[]) : null;
}

/** A menu command worth remembering, as "Export > PDF" below its menu title; null for data-like items. */
export function menuCommand(element: CaptureElement): { title: string; item: string } | null {
  const path = menuPathOf(element);
  const title = path?.[0];
  const label = element.label;
  if (!path || !title || !label || IGNORED_MENUS.has(title.toLowerCase())) return null;
  if (path.some((part) => part.toLowerCase().includes("recent")) || looksLikeFile(label)) return null;
  return { title, item: [...path.slice(1), label].join(" > ") };
}

/** Adds the menu bar's titles and the items seen while a menu is open. */
function recordMenus(elements: readonly CaptureElement[], pack: AppPack): void {
  for (const element of elements) {
    if (element.role !== "AXMenuBarItem") continue;
    const title = element.label;
    if (!title || IGNORED_MENUS.has(title.toLowerCase()) || pack.menus.some((menu) => menu.title === title)) continue;
    pack.menus.push({ title, items: [] });
  }
  for (const element of elements) {
    if (element.role !== "AXMenuItem") continue;
    const command = menuCommand(element);
    if (!command) continue;
    const menu = pack.menus.find((candidate) => candidate.title === command.title);
    if (!menu) pack.menus.push({ title: command.title, items: [command.item] });
    else if (!menu.items.includes(command.item)) menu.items.push(command.item);
  }
}

/** The name a control is learned under; null for anything that isn't a learnable control. */
export function controlLabel(element: CaptureElement): string | null {
  if (!CONTROL_ROLES.has(element.role) || element.secure) return null;
  const label = (element.label ?? "").trim();
  if (label.length === 0 || label.length > MAX_LABEL) return null;
  if (element.role === "AXMenuItem") {
    const command = menuCommand(element);
    return command ? `${command.title} > ${command.item}` : null;
  }
  if (element.role === "AXMenuBarItem") return IGNORED_MENUS.has(label.toLowerCase()) ? null : label;
  return label;
}

const isMenuRole = (role: string) => role === "AXMenuItem" || role === "AXMenuBarItem";

/**
 * Records one visit to the screen. A revisit keeps only the landmarks seen every time, so labels
 * that change (often data) drop out. Returns the screen's id, or null when it has too few
 * landmarks to recognize.
 */
export function recordVisit(capture: CaptureResult, pack: AppPack, now: Date): string | null {
  const version = capture.app.version ?? null;
  if (version && pack.app.versions.at(-1) !== version && !pack.app.versions.includes(version)) pack.app.versions.push(version);
  recordMenus(capture.elements, pack);
  const current = landmarks(capture.elements);
  if (current.length < MINIMUM_STABLE_LANDMARKS) return null;
  const when = packDate(now);
  const match = matchScreen(current, pack);
  if (match) {
    const stable = match.landmarks.filter((label) => current.includes(label));
    if (stable.length >= MINIMUM_STABLE_LANDMARKS) match.landmarks = [...stable].sort(compareStrings);
    match.visits += 1;
    match.lastSeen = when;
    if (version) match.lastSeenVersion = version;
    else delete match.lastSeenVersion;
    return match.id;
  }
  const screen: ScreenRecord = { id: randomUUID().toUpperCase(), landmarks: current, visits: 1, firstSeen: when, lastSeen: when };
  if (version) screen.lastSeenVersion = version;
  pack.screens.push(screen);
  return screen.id;
}

/**
 * Counts one outcome for the control that was highlighted. False when it isn't a learnable control
 * or its screen isn't known.
 */
export function recordControl(outcome: ControlOutcome, element: CaptureElement, capture: CaptureResult, pack: AppPack, now: Date): boolean {
  const label = controlLabel(element);
  if (!label) return false;
  let screenID: string | undefined;
  if (!isMenuRole(element.role)) {
    const screen = matchScreen(landmarks(capture.elements), pack);
    if (!screen) return false;
    screenID = screen.id;
  }
  const window: Frame | null | undefined = capture.windowFrame;
  const position =
    window && window.width > 0 && window.height > 0
      ? {
          x: (element.frame.x + element.frame.width / 2 - window.x) / window.width,
          y: (element.frame.y + element.frame.height / 2 - window.y) / window.height,
        }
      : undefined;
  const index = pack.controls.findIndex(
    (control) => control.role === element.role && control.screenID === screenID && control.label.toLowerCase() === label.toLowerCase(),
  );
  if (index < 0 && pack.controls.length >= MAX_CONTROLS) return false;
  const control: ControlRecord = index >= 0 ? pack.controls[index]! : { role: element.role, label, confirmed: 0, missed: 0, wrongSpot: 0 };
  if (index < 0) {
    if (screenID) control.screenID = screenID;
    if (position) control.position = position;
  }
  switch (outcome) {
    case "confirmed":
      control.confirmed += 1;
      control.lastConfirmed = packDate(now);
      if (position) control.position = position;
      break;
    case "missed":
      control.missed += 1;
      break;
    case "wrong_spot":
      control.wrongSpot += 1;
      break;
  }
  if (capture.app.version) control.lastSeenVersion = capture.app.version;
  if (index < 0) pack.controls.push(control);
  return true;
}

/**
 * What Claude is told about the app: the menus seen so far, and the controls that worked when
 * people clicked them. Only trusted controls, and only those on the screen showing now, apart from
 * menu commands, which are the same on every screen.
 */
export function knowledge(pack: AppPack, capture: CaptureResult): LearnedKnowledge {
  let budget = MAX_KNOWLEDGE_MENU_ITEMS;
  const menus: MenuRecord[] = [];
  for (const menu of pack.menus) {
    if (menu.items.length === 0 || budget <= 0) continue;
    const items = menu.items.slice(0, budget);
    budget -= items.length;
    menus.push({ title: menu.title, items });
  }
  const trusted = pack.controls.filter(isTrusted);
  const confirmedCommands = trusted
    .filter((control) => control.role === "AXMenuItem")
    .sort((a, b) => b.confirmed - a.confirmed)
    .slice(0, MAX_KNOWLEDGE_COMMANDS)
    .map((control) => control.label);
  const screenID = matchScreen(landmarks(capture.elements), pack)?.id;
  const confirmedHere = new Set(
    trusted.filter((control) => control.screenID === undefined || control.screenID === screenID).map((control) => controlKey(control.role, control.label)),
  );
  return { app: { menus, confirmedCommands }, confirmedHere };
}

/** True for a listed element that's a trusted control here. */
export function isConfirmed(element: CaptureElement, confirmed: ReadonlySet<string>): boolean {
  if (confirmed.size === 0) return false;
  const label = controlLabel(element);
  return label !== null && confirmed.has(controlKey(element.role, label));
}

// MARK: Reading packs

/**
 * A pack read from disk, or null when it isn't one. Missing lists are empty, broken entries are
 * dropped, and fields this version doesn't know are kept, so a newer pack isn't damaged on save.
 */
export function parsePack(value: unknown): AppPack | null {
  if (!isObject(value) || typeof value.format !== "number" || !isObject(value.app)) return null;
  const app = value.app;
  if (typeof app.bundleID !== "string" || typeof app.name !== "string") return null;
  const versions = Array.isArray(app.versions) ? app.versions.filter((version): version is string => typeof version === "string") : [];
  return {
    ...value,
    format: value.format,
    app: { ...app, bundleID: app.bundleID, name: app.name, versions },
    screens: list(value.screens).filter(isScreen),
    menus: list(value.menus).filter(isMenu),
    controls: list(value.controls).filter(isControl),
  } as AppPack;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function isScreen(value: unknown): value is ScreenRecord {
  return (
    isObject(value) &&
    typeof value.id === "string" &&
    strings(value.landmarks) &&
    typeof value.visits === "number" &&
    typeof value.firstSeen === "string" &&
    typeof value.lastSeen === "string"
  );
}

function isMenu(value: unknown): value is MenuRecord {
  return isObject(value) && typeof value.title === "string" && strings(value.items);
}

function isControl(value: unknown): value is ControlRecord {
  return (
    isObject(value) &&
    typeof value.role === "string" &&
    typeof value.label === "string" &&
    typeof value.confirmed === "number" &&
    typeof value.missed === "number" &&
    typeof value.wrongSpot === "number"
  );
}

/** Code-point order, as Swift's `sorted()` on strings. */
function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// MARK: Storage

/** Reads and writes one JSON file per app, as the Swift app's PackStore. */
export class PackStore {
  constructor(readonly directory: string) {}

  async load(bundleID: string): Promise<AppPack | null> {
    let text: string;
    try {
      text = await readFile(this.fileFor(bundleID), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const pack = parsePack(JSON.parse(text));
    if (!pack) throw new Error("not a pack");
    return pack;
  }

  /** Written whole to a temporary file first, then moved into place. */
  async save(pack: AppPack): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const file = this.fileFor(pack.app.bundleID);
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(sortedKeys(pack), null, 2)}\n`, "utf8");
    await rename(temporary, file);
  }

  /** Anything outside letters, digits, ".", "-" and "_" is replaced, so an id can't leave the folder. */
  fileFor(bundleID: string): string {
    const safe = [...bundleID].map((character) => (/[\p{L}\p{N}._-]/u.test(character) ? character : "_")).join("");
    return join(this.directory, `${safe.length === 0 || /^\.+$/.test(safe) ? "_" : safe}.json`);
  }
}

/** Keys in order, as the Swift app writes them, so the files stay easy to compare. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort(compareStrings)
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, sortedKeys(value[key])]),
  );
}

// MARK: Memory

/** What a guide session needs from app memory. */
export interface AppMemoryLike {
  /** Records a visit to the captured screen; its pack is loaded on first use. */
  observe(capture: CaptureResult): Promise<void>;
  /** What happened after a control of `capture` was highlighted for an action. */
  record(outcome: ControlOutcome, element: CaptureElement, capture: CaptureResult): Promise<void>;
  /** What's known about the captured app, for Claude; null when nothing is. */
  knowledge(capture: CaptureResult): Promise<LearnedKnowledge | null>;
}

/**
 * Keeps packs in memory and on disk. Storage problems are logged (codes only) and never
 * interrupt guidance; a pack that can't be read is left alone rather than replaced.
 */
export class LocalAppMemory implements AppMemoryLike {
  private readonly packs = new Map<string, AppPack>();
  /** Packs that couldn't be read: never saved over. */
  private readonly unreadable = new Set<string>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: PackStore,
    private readonly log: (event: string, fields: LogFields) => void,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async observe(capture: CaptureResult): Promise<void> {
    const bundle = capture.app.bundleId;
    if (!bundle) return;
    const pack = await this.pack(bundle, capture.app.name);
    if (!pack) return;
    const isNew = pack.screens.length === 0;
    const screen = recordVisit(capture, pack, this.now());
    this.save(pack);
    this.log("memory", { app: bundle, screens: pack.screens.length, recognized: screen !== null, new_pack: isNew });
  }

  async record(outcome: ControlOutcome, element: CaptureElement, capture: CaptureResult): Promise<void> {
    const bundle = capture.app.bundleId;
    if (!bundle) return;
    const pack = await this.pack(bundle, capture.app.name);
    if (!pack) return;
    if (!recordControl(outcome, element, capture, pack, this.now())) {
      this.log("control not learnable", { outcome, role: element.role });
      return;
    }
    this.save(pack);
    this.log("control", { app: bundle, outcome, role: element.role, controls: pack.controls.length, trusted: pack.controls.filter(isTrusted).length });
  }

  async knowledge(capture: CaptureResult): Promise<LearnedKnowledge | null> {
    const bundle = capture.app.bundleId;
    if (!bundle) return null;
    const pack = this.packs.get(bundle) ?? (await this.pack(bundle, capture.app.name));
    return pack ? knowledge(pack, capture) : null;
  }

  /** Finishes the saves started so far (tests, and quitting). */
  flush(): Promise<void> {
    return this.saving;
  }

  private async pack(bundle: string, name: string): Promise<AppPack | null> {
    const cached = this.packs.get(bundle);
    if (cached) return cached;
    if (this.unreadable.has(bundle)) return null;
    try {
      const pack = (await this.store.load(bundle)) ?? emptyPack(bundle, name);
      // Another call may have loaded it meanwhile.
      const winner = this.packs.get(bundle) ?? pack;
      this.packs.set(bundle, winner);
      return winner;
    } catch (error) {
      this.unreadable.add(bundle);
      this.log("memory load failed", { app: bundle, code: errorCode(error) });
      return null;
    }
  }

  /** Saves in order, one at a time; a failed save is logged and the next one tries again. */
  private save(pack: AppPack): void {
    const snapshot = structuredClone(pack);
    this.saving = this.saving
      .then(() => this.store.save(snapshot))
      .catch((error: unknown) => this.log("memory save failed", { app: pack.app.bundleID, code: errorCode(error) }));
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof SyntaxError ? "bad_json" : "unknown";
}
