import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HelperClient, HelperError, type HelperProcess } from "../src/main/helper/helperClient";
import { LineDecoder } from "../src/main/helper/jsonLines";
import { MemoryLog } from "../src/main/timingLog";

interface Request {
  id: number;
  method: string;
  params?: unknown;
}

/** A helper process in memory: records requests, answers through `auto`, exits when stdin closes. */
class FakeProcess extends EventEmitter implements HelperProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  readonly requests: Request[] = [];
  readonly signals: string[] = [];
  private exited = false;
  exitsWhenStdinCloses = true;

  constructor(private readonly auto: (request: Request) => object | undefined = hello()) {
    super();
    const decoder = new LineDecoder();
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        const request = JSON.parse(line) as Request;
        this.requests.push(request);
        const reply = this.auto(request);
        if (reply) this.send(reply);
      }
    });
    this.stdin.on("finish", () => {
      if (this.exitsWhenStdinCloses) this.exit(0);
    });
  }

  send(message: object): void {
    this.stdout.write(JSON.stringify(message) + "\n");
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.emit("exit", code, signal);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    this.exit(null, signal);
    return true;
  }
}

function hello(protocol = 1, more: (request: Request) => object | undefined = () => undefined) {
  return (request: Request) =>
    request.method === "hello" ? { id: request.id, result: { protocol, platform: "test", helperVersion: "0.20.0" } } : more(request);
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function client(processes: FakeProcess[], options: Partial<ConstructorParameters<typeof HelperClient>[0]> = {}) {
  const log = new MemoryLog();
  let index = 0;
  const helper = new HelperClient({
    log,
    restartDelayMs: 10,
    spawn: () => {
      const process = processes[index++];
      if (!process) throw new Error("no more fake processes");
      return process;
    },
    ...options,
  });
  return { helper, log };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("HelperClient", () => {
  it("sends hello first and becomes ready when the protocol matches", async () => {
    const process = new FakeProcess();
    const { helper, log } = client([process]);
    const result = await helper.start();
    expect(result).toEqual({ protocol: 1, platform: "test", helperVersion: "0.20.0" });
    expect(process.requests[0]).toEqual({ id: 1, method: "hello" });
    expect(helper.state).toBe("ready");
    expect(log.lines.some((line) => line.includes("helper ready") && line.includes("protocol=1"))).toBe(true);
  });

  it("matches responses to requests by id, in any order", async () => {
    const process = new FakeProcess();
    const { helper } = client([process]);
    await helper.start();
    const first = helper.request("element.frame", { id: "e1" });
    const second = helper.request("element.frame", { id: "e2" });
    await tick();
    const [a, b] = process.requests.slice(1);
    expect(a).toEqual({ id: 2, method: "element.frame", params: { id: "e1" } });
    process.send({ id: b!.id, result: { frame: { x: 2, y: 2, width: 2, height: 2 } } });
    process.send({ id: a!.id, result: { frame: null } });
    await expect(first).resolves.toEqual({ frame: null });
    await expect(second).resolves.toEqual({ frame: { x: 2, y: 2, width: 2, height: 2 } });
  });

  it("several messages in one chunk all arrive", async () => {
    const process = new FakeProcess();
    const { helper } = client([process]);
    await helper.start();
    const heard: string[] = [];
    helper.on("voice", (event) => heard.push(event.type));
    const pending = helper.request("speech.stop");
    await tick();
    const id = process.requests[1]!.id;
    process.stdout.write(
      `{"event":"voice","data":{"type":"listening"}}\n{"id":${id},"result":{}}\n{"event":"voice","data":{"type":"nothing"}}\n`,
    );
    await expect(pending).resolves.toEqual({});
    expect(heard).toEqual(["listening", "nothing"]);
  });

  it("rejects with the helper's error code", async () => {
    const process = new FakeProcess(
      hello(1, (request) =>
        request.method === "capture"
          ? { id: request.id, error: { code: "no_permission", message: "Screen Recording is off" } }
          : { id: request.id, error: { code: "something_new", message: "?" } },
      ),
    );
    const { helper, log } = client([process]);
    await helper.start();
    await expect(helper.request("capture")).rejects.toMatchObject({ name: "HelperError", code: "no_permission", method: "capture" });
    await expect(helper.request("speech.stop")).rejects.toMatchObject({ code: "failed" });
    // The helper's message is for developers: kept on the error, never logged.
    expect(log.lines.join("\n")).not.toContain("Screen Recording is off");
  });

  it("times a request out and ignores its late answer", async () => {
    vi.useFakeTimers();
    const process = new FakeProcess();
    const { helper, log } = client([process], { timeoutsMs: { capture: 1_000 } });
    const started = helper.start();
    await vi.advanceTimersByTimeAsync(0);
    await started;
    const capture = helper.request("capture");
    const outcome = capture.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(999);
    expect(process.requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(HelperError);
    expect((error as HelperError).code).toBe("timeout");
    process.send({ id: process.requests[1]!.id, result: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.lines.some((line) => line.includes("helper late_response"))).toBe(true);
    expect(helper.state).toBe("ready");
  });

  it("a per-request timeout overrides the method's default", async () => {
    vi.useFakeTimers();
    const process = new FakeProcess();
    const { helper } = client([process]);
    const started = helper.start();
    await vi.advanceTimersByTimeAsync(0);
    await started;
    const outcome = helper.request("capture", undefined, { timeoutMs: 50 }).catch((error: HelperError) => error.code);
    await vi.advanceTimersByTimeAsync(50);
    await expect(outcome).resolves.toBe("timeout");
  });

  it("dispatches events to every handler; a failing handler doesn't stop the others", async () => {
    const process = new FakeProcess();
    const { helper, log } = client([process]);
    await helper.start();
    const seen: string[] = [];
    helper.on("hotkey", () => {
      throw new Error("boom");
    });
    const off = helper.on("hotkey", (data) => seen.push(`${data.key}:${data.state}`));
    process.send({ event: "hotkey", data: { key: "ctrl+alt+space", state: "down" } });
    process.send({ event: "somethingNew", data: {} });
    await tick();
    off();
    process.send({ event: "hotkey", data: { key: "ctrl+alt+space", state: "up" } });
    await tick();
    expect(seen).toEqual(["ctrl+alt+space:down"]);
    expect(log.lines.some((line) => line.includes("helper handler_error"))).toBe(true);
    expect(log.lines.some((line) => line.includes("helper unhandled_event name=somethingNew"))).toBe(true);
  });

  it("skips malformed lines and keeps reading", async () => {
    const process = new FakeProcess(hello(1, (request) => ({ id: request.id, result: { ok: true } })));
    const { helper, log } = client([process]);
    await helper.start();
    process.stdout.write("garbage\n[1]\n");
    await expect(helper.request("speech.stop")).resolves.toEqual({ ok: true });
    expect(log.lines.filter((line) => line.includes("helper bad_line"))).toHaveLength(2);
  });

  it("refuses a helper that speaks another protocol version, and doesn't restart it", async () => {
    const process = new FakeProcess(hello(2));
    const { helper, log } = client([process, new FakeProcess()]);
    const states: string[] = [];
    helper.onState((state, detail) => states.push(detail ? `${state}:${detail}` : state));
    await expect(helper.start()).rejects.toMatchObject({ code: "protocol_mismatch" });
    expect(helper.state).toBe("failed");
    expect(states).toContain("failed:protocol_mismatch");
    expect(process.stdin.writableEnded).toBe(true); // stdin closed, so the helper exits
    await tick();
    expect(helper.state).toBe("failed");
    expect(log.lines.some((line) => line.includes("helper protocol_mismatch expected=1 got=2"))).toBe(true);
    await expect(helper.request("capture")).rejects.toMatchObject({ code: "not_running" });
  });

  it("when the helper dies, fails what was pending and restarts it", async () => {
    const first = new FakeProcess();
    const second = new FakeProcess(hello(1, (request) => ({ id: request.id, result: { again: true } })));
    const { helper, log } = client([first, second]);
    await helper.start();
    const pending = helper.request("capture").catch((error: HelperError) => error.code);
    await tick();
    first.exit(1);
    await expect(pending).resolves.toBe("helper_exited");
    expect(helper.state).toBe("restarting");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(helper.state).toBe("ready");
    // Ids stay unique across restarts.
    expect(second.requests[0]).toEqual({ id: 3, method: "hello" });
    await expect(helper.request("speech.stop")).resolves.toEqual({ again: true });
    expect(log.lines.some((line) => line.includes("helper exit code=1"))).toBe(true);
    expect(log.lines.some((line) => line.includes("helper restart attempt=1"))).toBe(true);
  });

  it("gives up after too many restarts in a minute and reports failed", async () => {
    const processes = [new FakeProcess(), new FakeProcess(), new FakeProcess()];
    let now = 0;
    const { helper, log } = client(processes, { maxRestarts: 2, now: () => now });
    const states: string[] = [];
    helper.onState((state) => states.push(state));
    await helper.start();
    for (const process of processes) {
      now += 1_000;
      process.exit(1);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    expect(helper.state).toBe("failed");
    expect(states.filter((state) => state === "restarting")).toHaveLength(2);
    expect(log.lines.some((line) => line.includes("helper gave_up restarts=2"))).toBe(true);
  });

  it("restarts a helper that doesn't answer hello", async () => {
    vi.useFakeTimers();
    const silent = new FakeProcess(() => undefined);
    const good = new FakeProcess();
    const { helper } = client([silent, good], { timeoutsMs: { hello: 100 } });
    const first = helper.start().catch((error: HelperError) => error.code);
    await vi.advanceTimersByTimeAsync(100);
    await expect(first).resolves.toBe("timeout");
    expect(silent.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(10);
    expect(helper.state).toBe("ready");
  });

  it("stop asks the helper to shut down, closes stdin, and doesn't restart it", async () => {
    const process = new FakeProcess(hello(1, (request) => (request.method === "shutdown" ? { id: request.id, result: {} } : undefined)));
    const { helper } = client([process]);
    await helper.start();
    await helper.stop();
    expect(process.requests.map((request) => request.method)).toEqual(["hello", "shutdown"]);
    expect(process.stdin.writableEnded).toBe(true);
    expect(helper.state).toBe("stopped");
    await expect(helper.request("capture")).rejects.toMatchObject({ code: "not_running" });
  });

  it("stop kills a helper that doesn't exit when stdin closes", async () => {
    vi.useFakeTimers();
    const process = new FakeProcess();
    process.exitsWhenStdinCloses = false;
    const { helper } = client([process], { timeoutsMs: { shutdown: 50 } });
    const started = helper.start();
    await vi.advanceTimersByTimeAsync(0);
    await started;
    const stopped = helper.stop();
    await vi.advanceTimersByTimeAsync(50 + 1_500);
    await stopped;
    expect(process.signals).toEqual(["SIGTERM"]);
  });

  it("counts stderr bytes and never logs their content", async () => {
    const process = new FakeProcess();
    const { helper, log } = client([process, new FakeProcess()]);
    await helper.start();
    const crash = "crash: secret label text";
    process.stderr.write(crash);
    await tick();
    process.exit(134);
    await tick();
    const text = log.lines.join("\n");
    expect(text).toContain(`helper stderr bytes=${Buffer.byteLength(crash)}`);
    expect(text).not.toContain("secret");
    await helper.stop();
  });

  it("rejects requests before it's ready", async () => {
    const { helper } = client([]);
    await expect(helper.request("capture")).rejects.toMatchObject({ code: "not_running" });
  });

  it("reports a helper that can't be spawned and stops trying", async () => {
    const log = new MemoryLog();
    const helper = new HelperClient({
      log,
      maxRestarts: 1,
      restartDelayMs: 5,
      spawn: () => {
        throw Object.assign(new Error("nope"), { code: "ENOENT" });
      },
    });
    await expect(helper.start()).rejects.toMatchObject({ code: "not_running" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(helper.state).toBe("failed");
    expect(log.lines.some((line) => line.includes("helper spawn_error code=ENOENT"))).toBe(true);
  });
});

describe("HelperClient with the fake helper process", () => {
  const script = join(process.cwd(), "fake-helper", "fake-helper.mjs");
  const spawnFake = (mode = "") => () =>
    spawn(process.execPath, [script], { env: { ...process.env, FAKE_HELPER_MODE: mode }, stdio: ["pipe", "pipe", "pipe"] });

  it("captures a real JPEG and shuts down", async () => {
    const helper = new HelperClient({ log: new MemoryLog(), spawn: spawnFake() });
    await helper.start();
    const capture = await helper.request("capture");
    const jpeg = Buffer.from(capture.image.jpegBase64, "base64");
    expect([jpeg[0], jpeg[1]]).toEqual([0xff, 0xd8]);
    expect([jpeg.at(-2), jpeg.at(-1)]).toEqual([0xff, 0xd9]);
    expect(capture.elements.length).toBeGreaterThan(0);
    await helper.stop();
    expect(helper.state).toBe("stopped");
  });

  it("works when answers arrive in pieces with garbage lines between them", async () => {
    const log = new MemoryLog();
    const helper = new HelperClient({ log, spawn: spawnFake("split,garbage") });
    await helper.start();
    await expect(helper.request("element.frame", { id: "nope" })).resolves.toEqual({ frame: null });
    expect(log.lines.some((line) => line.includes("helper bad_line reason=not_json"))).toBe(true);
    await helper.stop();
  });

  it("moves a large capture (2 MB) through the pipe and logs how long it took to arrive", async () => {
    const log = new MemoryLog();
    const helper = new HelperClient({ log, spawn: spawnFake("pad=2000000") });
    await helper.start();
    const capture = await helper.request("capture");
    expect(Buffer.from(capture.image.jpegBase64, "base64").length).toBeGreaterThan(2_000_000);
    expect(log.lines.some((line) => /helper long_line chars=\d{7} receive_ms=\d+ handle_ms=\d+$/.test(line))).toBe(true);
    await helper.stop();
  });

  it("app_blocked comes through with the bundle id as its message", async () => {
    const helper = new HelperClient({ log: new MemoryLog(), spawn: spawnFake("fail=capture:app_blocked") });
    await helper.start();
    await expect(helper.request("capture")).rejects.toMatchObject({ code: "app_blocked", message: "com.overlay.blocked" });
    await helper.stop();
  });

  it("the fake helper exits when its stdin closes", async () => {
    const child = spawnFake()();
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    child.stdin.end();
    await expect(exited).resolves.toBe(0);
  });

  it("a second capture while one runs is answered busy, as by the real helper", async () => {
    const helper = new HelperClient({ log: new MemoryLog(), spawn: spawnFake("slow=capture:300") });
    await helper.start();
    const first = helper.request("capture");
    await expect(helper.request("capture")).rejects.toMatchObject({ code: "busy", method: "capture" });
    await expect(first).resolves.toMatchObject({ app: { bundleId: "com.overlay.fake" } });
    await expect(helper.request("voice.drop")).resolves.toEqual({});
    await expect(helper.request("speech.prepare")).resolves.toEqual({});
    await helper.stop();
  });

  it("settings and voices, as PROTOCOL.md → Settings", async () => {
    const helper = new HelperClient({ log: new MemoryLog(), spawn: spawnFake() });
    await helper.start();
    await expect(helper.request("settings.read")).resolves.toEqual({ voice: "natural:af_heart", lowerSound: true, ocrMode: "auto" });
    await expect(helper.request("settings.apply", { ocrMode: "always", lowerSound: false })).resolves.toEqual({});
    await expect(helper.request("settings.read")).resolves.toMatchObject({ ocrMode: "always", lowerSound: false });
    await expect(helper.request("settings.apply", { ocrMode: "sometimes" as "off" })).rejects.toMatchObject({ code: "bad_request" });
    const { voices } = await helper.request("speech.voices");
    expect(voices[0]).toMatchObject({ kind: "natural" });
    expect(voices.some((voice) => voice.kind === "system")).toBe(true);
    await helper.stop();
  });

  it("refuses the fake helper speaking protocol 2", async () => {
    const helper = new HelperClient({ log: new MemoryLog(), spawn: spawnFake("protocol=2") });
    await expect(helper.start()).rejects.toMatchObject({ code: "protocol_mismatch" });
  });
});
