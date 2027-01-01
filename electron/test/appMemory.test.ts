import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  controlKey,
  controlLabel,
  emptyPack,
  isConfirmed,
  knowledge,
  landmarks,
  LocalAppMemory,
  matchScreen,
  menuCommand,
  PackStore,
  packDate,
  parsePack,
  recordControl,
  recordVisit,
  type AppPack,
} from "../src/main/guide/appMemory";
import type { CaptureElement, CaptureResult } from "../src/shared/protocol";

// A port of the Swift app's AppMemory, so these follow AppMemoryTests. Packs are shared with the
// Swift app, so the file format is checked against what Swift writes.

const NOW = new Date("2026-12-12T10:20:30.456Z");

function element(role: string, label: string | null, extra: Partial<CaptureElement> = {}): CaptureElement {
  return { id: `${role}-${label}`, role, label, frame: { x: 100, y: 50, width: 40, height: 20 }, enabled: true, secure: false, ...extra };
}

const buttons = (...labels: string[]) => labels.map((label) => element("AXButton", label));

function capture(elements: CaptureElement[], version: string | null = "1.0"): CaptureResult {
  return {
    app: { name: "Notes", bundleId: "com.example.notes", version },
    windowFrame: { x: 0, y: 0, width: 400, height: 200 },
    elements,
    image: { jpegBase64: "", pixelWidth: 800, pixelHeight: 400, frame: { x: 0, y: 0, width: 400, height: 200 } },
    timing: { treeMs: 1, captureMs: 1 },
  };
}

const HOME = buttons("New", "Share", "Delete", "Search", "Sidebar", "Format");
const SETTINGS = buttons("General", "Accounts", "Privacy", "Advanced", "Fonts", "Reset");

describe("app memory: screens", () => {
  it("uses buttons, tabs and similar controls as landmarks, lowercased, and never a password field", () => {
    const found = landmarks([
      element("AXButton", "Save"),
      element("AXTab", "Inbox"),
      element("AXStaticText", "Hello there"),
      element("AXRow", "Message from Sam"),
      element("AXSearchField", "Search", { secure: true }),
      element("AXButton", "x".repeat(61)),
      element("AXButton", "  "),
    ]);
    expect(found).toEqual(["inbox", "save"]);
  });

  it("recognizes a screen it has seen, and keeps only the landmarks seen on every visit", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    const first = recordVisit(capture([...HOME, element("AXButton", "Draft 1")]), pack, NOW);
    expect(first).not.toBeNull();
    const again = recordVisit(capture([...HOME, element("AXButton", "Draft 2")]), pack, NOW);
    expect(again).toBe(first);
    expect(pack.screens).toHaveLength(1);
    expect(pack.screens[0]!.visits).toBe(2);
    // The draft names change, so they drop out.
    expect(pack.screens[0]!.landmarks).toEqual(["delete", "format", "new", "search", "share", "sidebar"]);
  });

  it("tells a different screen apart, and skips a screen with too few landmarks to recognize", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    const home = recordVisit(capture(HOME), pack, NOW);
    const settings = recordVisit(capture(SETTINGS), pack, NOW);
    expect(settings).not.toBe(home);
    expect(pack.screens).toHaveLength(2);
    expect(recordVisit(capture(buttons("OK", "Cancel")), pack, NOW)).toBeNull();
    expect(pack.screens).toHaveLength(2);
    expect(matchScreen(landmarks(SETTINGS), pack)?.id).toBe(settings);
  });

  it("stores dates the Swift app can read: no fractions of a second", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    recordVisit(capture(HOME), pack, NOW);
    expect(pack.screens[0]!.firstSeen).toBe("2026-12-12T10:20:30Z");
    expect(packDate(NOW)).toBe("2026-12-12T10:20:30Z");
    expect(pack.app.versions).toEqual(["1.0"]);
  });
});

describe("app memory: menus and controls", () => {
  const exportPdf = element("AXMenuItem", "PDF", { menuPath: ["File", "Export"] });

  it("names a menu command by its menus, and leaves out recent files, file names and the Apple menu", () => {
    expect(menuCommand(exportPdf)).toEqual({ title: "File", item: "Export > PDF" });
    expect(menuCommand(element("AXMenuItem", "Budget", { menuPath: ["File", "Open Recent"] }))).toBeNull();
    expect(menuCommand(element("AXMenuItem", "invoice.pdf", { menuPath: ["File"] }))).toBeNull();
    expect(menuCommand(element("AXMenuItem", "About This Mac", { menuPath: ["Apple"] }))).toBeNull();
    expect(menuCommand(element("AXMenuItem", "Copy", { menuPath: null }))).toBeNull();
  });

  it("learns only controls: not rows, links, fields or password fields", () => {
    expect(controlLabel(element("AXButton", "Save"))).toBe("Save");
    expect(controlLabel(exportPdf)).toBe("File > Export > PDF");
    expect(controlLabel(element("AXRow", "Message from Sam"))).toBeNull();
    expect(controlLabel(element("AXLink", "Home"))).toBeNull();
    expect(controlLabel(element("AXButton", "Save", { secure: true }))).toBeNull();
    expect(controlLabel(element("AXMenuBarItem", "Window"))).toBeNull();
  });

  it("counts outcomes for a control on a known screen, with its position as a hint", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    const screen = capture(HOME);
    recordVisit(screen, pack, NOW);
    const share = HOME[1]!;
    expect(recordControl("confirmed", share, screen, pack, NOW)).toBe(true);
    expect(recordControl("wrong_spot", share, screen, pack, NOW)).toBe(true);
    expect(recordControl("missed", share, screen, pack, NOW)).toBe(true);
    expect(pack.controls).toEqual([
      {
        role: "AXButton",
        label: "Share",
        screenID: pack.screens[0]!.id,
        position: { x: 0.3, y: 0.3 },
        confirmed: 1,
        missed: 1,
        wrongSpot: 1,
        lastConfirmed: "2026-12-12T10:20:30Z",
        lastSeenVersion: "1.0",
      },
    ]);
  });

  it("doesn't learn a control on a screen it doesn't know, but a menu command anywhere", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    expect(recordControl("confirmed", HOME[0]!, capture(HOME), pack, NOW)).toBe(false);
    expect(recordControl("confirmed", exportPdf, capture(HOME), pack, NOW)).toBe(true);
    expect(pack.controls[0]).toMatchObject({ role: "AXMenuItem", label: "File > Export > PDF", confirmed: 1 });
    expect(pack.controls[0]).not.toHaveProperty("screenID");
  });

  it("gives Claude the menus, confirmed commands, and only trusted controls on this screen", () => {
    const pack = emptyPack("com.example.notes", "Notes");
    const home = capture([...HOME, element("AXMenuBarItem", "File"), exportPdf]);
    const settings = capture(SETTINGS);
    recordVisit(home, pack, NOW);
    recordVisit(settings, pack, NOW);
    recordControl("confirmed", HOME[0]!, home, pack, NOW); // New: trusted, on home
    recordControl("confirmed", HOME[2]!, home, pack, NOW); // Delete: once right…
    recordControl("wrong_spot", HOME[2]!, home, pack, NOW); // …once wrong: not trusted
    recordControl("missed", HOME[1]!, home, pack, NOW); // Share: never confirmed
    recordControl("confirmed", SETTINGS[0]!, settings, pack, NOW); // General: on another screen
    recordControl("confirmed", exportPdf, home, pack, NOW);

    const known = knowledge(pack, home);
    expect(known.app.menus).toEqual([{ title: "File", items: ["Export > PDF"] }]);
    expect(known.app.confirmedCommands).toEqual(["File > Export > PDF"]);
    expect([...known.confirmedHere].sort()).toEqual([controlKey("AXButton", "New"), controlKey("AXMenuItem", "File > Export > PDF")].sort());
    expect(isConfirmed(HOME[0]!, known.confirmedHere)).toBe(true);
    expect(isConfirmed(element("AXButton", "NEW"), known.confirmedHere)).toBe(true);
    expect(isConfirmed(HOME[2]!, known.confirmedHere)).toBe(false);
    expect(isConfirmed(exportPdf, known.confirmedHere)).toBe(true);
  });
});

describe("app memory: packs on disk", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "overlay-packs-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  // As the Swift app writes it (JSONEncoder: sorted keys, pretty printed, escaped slashes).
  const SWIFT_PACK = `{
  "app" : {
    "bundleID" : "com.example.notes",
    "name" : "Notes",
    "versions" : [
      "1.0"
    ]
  },
  "controls" : [
    {
      "confirmed" : 2,
      "label" : "New",
      "lastConfirmed" : "2026-11-11T03:55:25Z",
      "lastSeenVersion" : "1.0",
      "missed" : 0,
      "position" : {
        "x" : 0.25,
        "y" : 0.1
      },
      "role" : "AXButton",
      "screenID" : "D16CB22A-890A-489B-9745-32D89AD63DDC",
      "wrongSpot" : 0
    }
  ],
  "format" : 1,
  "futureField" : {
    "kept" : true
  },
  "menus" : [
    {
      "items" : [
        "Export > PDF"
      ],
      "title" : "File"
    }
  ],
  "screens" : [
    {
      "firstSeen" : "2026-11-11T03:50:00Z",
      "id" : "D16CB22A-890A-489B-9745-32D89AD63DDC",
      "landmarks" : [
        "delete", "format", "new", "search", "share", "sidebar"
      ],
      "lastSeen" : "2026-11-11T03:55:25Z",
      "lastSeenVersion" : "1.0",
      "visits" : 4
    }
  ]
}
`;

  it("reads a pack the Swift app wrote, and writes it back with the same keys plus ones it doesn't know", async () => {
    await writeFile(join(folder, "com.example.notes.json"), SWIFT_PACK);
    const store = new PackStore(folder);
    const pack = (await store.load("com.example.notes"))!;
    expect(pack.controls[0]).toMatchObject({ label: "New", confirmed: 2, position: { x: 0.25, y: 0.1 } });
    expect(matchScreen(landmarks(HOME), pack)?.id).toBe("D16CB22A-890A-489B-9745-32D89AD63DDC");
    await store.save(pack);
    const written = JSON.parse(await readFile(join(folder, "com.example.notes.json"), "utf8")) as Record<string, unknown>;
    expect(written).toEqual(JSON.parse(SWIFT_PACK));
    expect(Object.keys(written)).toEqual(["app", "controls", "format", "futureField", "menus", "screens"]);
    expect(await readdir(folder)).toEqual(["com.example.notes.json"]);
  });

  it("keeps loading an old pack with missing lists and drops broken entries", () => {
    const pack = parsePack({ format: 1, app: { bundleID: "a.b", name: "B" }, screens: [{ id: "x" }], controls: "no" })!;
    expect(pack).toMatchObject({ app: { bundleID: "a.b", name: "B", versions: [] }, screens: [], menus: [], controls: [] });
    expect(parsePack({ app: {} })).toBeNull();
    expect(parsePack([1, 2])).toBeNull();
  });

  it("keeps a file name inside the folder whatever the bundle id", () => {
    const store = new PackStore(folder);
    expect(store.fileFor("../../etc/passwd")).toBe(join(folder, ".._.._etc_passwd.json"));
    expect(store.fileFor("..")).toBe(join(folder, "_.json"));
    expect(store.fileFor("")).toBe(join(folder, "_.json"));
  });

  it("learns across a session and saves it, logging counts and ids only", async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const memory = new LocalAppMemory(new PackStore(folder), (event, fields) => events.push([event, fields]), () => NOW);
    const screen = capture(HOME);
    await memory.observe(screen);
    await memory.record("confirmed", HOME[0]!, screen);
    await memory.flush();
    const saved = (await new PackStore(folder).load("com.example.notes"))!;
    expect(saved.screens).toHaveLength(1);
    expect(saved.controls[0]).toMatchObject({ label: "New", confirmed: 1 });
    expect(events).toEqual([
      ["memory", { app: "com.example.notes", screens: 1, recognized: true, new_pack: true }],
      ["control", { app: "com.example.notes", outcome: "confirmed", role: "AXButton", controls: 1, trusted: 1 }],
    ]);
    expect((await memory.knowledge(screen))?.confirmedHere.has(controlKey("AXButton", "New"))).toBe(true);
  });

  it("never saves over a pack it couldn't read", async () => {
    const file = join(folder, "com.example.notes.json");
    await writeFile(file, "{ not json");
    const events: string[] = [];
    const memory = new LocalAppMemory(new PackStore(folder), (event, fields) => events.push(`${event} ${String(fields.code)}`), () => NOW);
    await memory.observe(capture(HOME));
    await memory.record("confirmed", HOME[0]!, capture(HOME));
    await memory.flush();
    expect(await readFile(file, "utf8")).toBe("{ not json");
    expect(events).toEqual(["memory load failed bad_json"]);
    expect(await memory.knowledge(capture(HOME))).toBeNull();
  });

  it("learns nothing for an app without a bundle id", async () => {
    const memory = new LocalAppMemory(new PackStore(folder), () => {}, () => NOW);
    const screen: CaptureResult = { ...capture(HOME), app: { name: "Unknown", bundleId: null } };
    await memory.observe(screen);
    await memory.flush();
    expect(await readdir(folder)).toEqual([]);
    expect(await memory.knowledge(screen)).toBeNull();
  });
});

// Keeps the fixture honest: a pack this test writes is one `parsePack` accepts.
it("an empty pack round-trips", () => {
  const pack: AppPack = emptyPack("a.b", "B");
  expect(parsePack(JSON.parse(JSON.stringify(pack)))).toEqual(pack);
});
