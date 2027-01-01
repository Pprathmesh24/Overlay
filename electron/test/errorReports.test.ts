import { describe, expect, it, vi } from "vitest";
import { ErrorReports, parseDsn, stackFrames } from "../src/main/errorReports";
import { MemoryLog } from "../src/main/timingLog";

const DSN = "https://abc123@o1.ingest.sentry.io/42";

function setup(options: { dsn?: string | null; enabled?: boolean } = {}) {
  const posts: { url: string; body: string }[] = [];
  const fake = vi.fn(async (url: string, init: { body: string }) => (posts.push({ url, body: init.body }), new Response(null, { status: 200 })));
  const reports = new ErrorReports({
    dsn: options.dsn === undefined ? DSN : options.dsn,
    enabled: () => options.enabled ?? true,
    version: "0.31.0",
    system: { name: "macOS", version: "26.1", arch: "arm64" },
    log: new MemoryLog(),
    fetch: fake as unknown as typeof fetch,
  });
  return { reports, posts, event: () => JSON.parse(posts.at(-1)!.body.split("\n")[2]!) };
}

/** An error as the app would throw it, with private things in every place they could hide. */
function privateError(): Error {
  const error = new TypeError("can't read “Salary: 90,000” in Payroll");
  error.stack = [
    "TypeError: can't read “Salary: 90,000” in Payroll",
    "    at GuideController.present (/Users/jane.doe/Applications/Overlay Electron.app/Contents/Resources/app.asar/dist/main/guide/guideController.js:12:34)",
    "    at async /Users/jane.doe/Secret Project/notes.js:1:2",
    "    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)",
  ].join("\n");
  return error;
}

describe("error reports", () => {
  it("say what broke and where, and nothing about the person or their screen", async () => {
    const { reports, posts, event } = setup();
    await reports.error("main", privateError());
    expect(posts[0]!.url).toBe("https://o1.ingest.sentry.io/api/42/envelope/");
    expect(event()).toMatchObject({
      release: "overlay-electron@0.31.0",
      tags: { area: "main" },
      sdk: { settings: { infer_ip: "never" } },
      contexts: { os: { name: "macOS", version: "26.1" }, device: { arch: "arm64" } },
    });
    const [exception] = event().exception.values;
    expect(exception.type).toBe("TypeError");
    expect(exception.stacktrace.frames.at(-1)).toEqual({
      function: "GuideController.present",
      filename: "dist/main/guide/guideController.js",
      lineno: 12,
      colno: 34,
      in_app: true,
    });
    for (const secret of ["Salary", "Payroll", "jane", "Secret", "/Users"]) expect(posts[0]!.body).not.toContain(secret);
  });

  it("aren't sent without the person's yes, or from a build with nowhere to send them", async () => {
    const off = setup({ enabled: false });
    await off.reports.error("main", privateError());
    const none = setup({ dsn: null });
    await none.reports.error("main", privateError());
    expect(off.posts).toEqual([]);
    expect(none.posts).toEqual([]);
    expect(none.reports.available).toBe(false);
  });

  it("the same problem is sent once per run, and only so many in all", async () => {
    const { reports, posts } = setup();
    await reports.stopped("helper", "SIGSEGV");
    await reports.stopped("helper", "SIGSEGV");
    expect(posts).toHaveLength(1);
    for (let code = 0; code < 50; code += 1) await reports.stopped("helper", code);
    expect(posts).toHaveLength(20);
  });

  it("reasons and codes that don't look like ours are dropped", async () => {
    const { reports, event } = setup();
    await reports.stopped("panel", "Dear Jane, your salary");
    expect(event().tags).toEqual({ area: "panel", code: "unknown" });
    await reports.error("main", "a thrown sentence about Jane");
    expect(JSON.stringify(event())).not.toContain("Jane");
  });

  it("being offline is not an error", async () => {
    const reports = new ErrorReports({
      dsn: DSN,
      enabled: () => true,
      version: "1.0.0",
      system: { name: "macOS", version: "26", arch: "arm64" },
      log: new MemoryLog(),
      fetch: (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch,
    });
    await expect(reports.error("main", new Error("x"))).resolves.toBeUndefined();
  });

  it("reads only real addresses", () => {
    expect(parseDsn(DSN)).toEqual({ url: "https://o1.ingest.sentry.io/api/42/envelope/", key: "abc123" });
    for (const bad of [null, "", "nonsense", "http://abc@host/42", "https://host/42", "https://abc@host/project"]) expect(parseDsn(bad)).toBeNull();
    expect(stackFrames(undefined)).toEqual([]);
  });
});
