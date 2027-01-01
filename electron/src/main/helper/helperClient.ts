// Talks to the native helper over its stdin and stdout (native/PROTOCOL.md): spawns it, checks
// `hello`, matches responses to requests by id, times requests out, dispatches events, and
// restarts the helper if it dies (a few times a minute at most, then reports it as failed).
//
// Privacy: the helper's stderr is counted, never read or logged; error messages from the
// helper are kept on the error object for developers and never written to the log.

import type { Readable, Writable } from "node:stream";
import type { Logger } from "../timingLog";
import { encodeRequest, LineDecoder, parseLine } from "./jsonLines";
import {
  PROTOCOL_VERSION,
  type EventName,
  type Events,
  type HelloResult,
  type HelperErrorCode,
  type MethodName,
  type Methods,
} from "../../shared/protocol";

/** What the client needs from a spawned process; Node's ChildProcess fits it. */
export interface HelperProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly pid?: number | undefined;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type ClientErrorCode = HelperErrorCode | "timeout" | "helper_exited" | "not_running" | "protocol_mismatch";

// Every code PROTOCOL.md lists; the type makes a new one in protocol.ts show up here. Any
// other code becomes `failed`.
const HELPER_CODES: Record<HelperErrorCode, true> = {
  bad_request: true,
  unknown_method: true,
  no_permission: true,
  no_target: true,
  app_blocked: true,
  password_entry: true,
  busy: true,
  failed: true,
};
/** Lines this long (captures) get their receive and parse times logged. */
const LONG_LINE = 64 * 1024;

export class HelperError extends Error {
  constructor(
    readonly code: ClientErrorCode,
    message: string,
    readonly method?: string,
  ) {
    super(message);
    this.name = "HelperError";
  }
}

export type HelperState = "idle" | "starting" | "ready" | "restarting" | "failed" | "stopping" | "stopped";

export interface RequestOptions {
  timeoutMs?: number;
}

type RequestArgs<M extends MethodName> = Methods[M]["params"] extends undefined
  ? [params?: undefined, options?: RequestOptions]
  : [params: Methods[M]["params"], options?: RequestOptions];

export interface HelperClientOptions {
  spawn: () => HelperProcess;
  log: Logger;
  timeoutsMs?: Partial<Record<MethodName, number>>;
  defaultTimeoutMs?: number;
  /** Restarts allowed within `restartWindowMs` before the helper is reported as failed. */
  maxRestarts?: number;
  restartWindowMs?: number;
  /** First restart delay; doubled for each restart in the window. */
  restartDelayMs?: number;
  now?: () => number;
}

/** Per-method timeouts. Captures include text recognition; `speech.say` answers once speaking started. */
export const DEFAULT_TIMEOUTS_MS: Partial<Record<MethodName, number>> = {
  hello: 5_000,
  capture: 15_000,
  "element.frame": 2_000,
  "window.frame": 2_000,
  "input.state": 2_000,
  "screen.check": 3_000,
  // The helper answers once the first audio is scheduled, or `failed` after 20 s.
  "speech.say": 25_000,
  "speech.prepare": 15_000,
  "permissions.request": 10_000,
  shutdown: 1_000,
};

interface Pending {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: HelperError) => void;
  timer: NodeJS.Timeout;
}

export class HelperClient {
  private process: HelperProcess | null = null;
  private generation = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, Set<(data: unknown) => void>>();
  private readonly stateHandlers = new Set<(state: HelperState, detail?: string) => void>();
  private currentState: HelperState = "idle";
  private restartTimes: number[] = [];
  private restartTimer: NodeJS.Timeout | undefined;
  private startPromise: Promise<HelloResult> | undefined;
  private exited: Promise<void> = Promise.resolve();
  private readonly timeouts: Partial<Record<MethodName, number>>;
  private readonly defaultTimeoutMs: number;
  private readonly maxRestarts: number;
  private readonly restartWindowMs: number;
  private readonly restartDelayMs: number;
  private readonly now: () => number;
  private readonly log: Logger;
  helloResult: HelloResult | undefined;

  constructor(private readonly options: HelperClientOptions) {
    this.log = options.log;
    this.timeouts = { ...DEFAULT_TIMEOUTS_MS, ...options.timeoutsMs };
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5_000;
    this.maxRestarts = options.maxRestarts ?? 3;
    this.restartWindowMs = options.restartWindowMs ?? 60_000;
    this.restartDelayMs = options.restartDelayMs ?? 500;
    this.now = options.now ?? Date.now;
  }

  get state(): HelperState {
    return this.currentState;
  }

  /** Spawns the helper and checks `hello`. Rejects with `protocol_mismatch` if it speaks another version. */
  start(): Promise<HelloResult> {
    if (this.currentState === "ready" && this.helloResult) return Promise.resolve(this.helloResult);
    if (this.currentState === "stopping" || this.currentState === "stopped") {
      return Promise.reject(new HelperError("not_running", "helper client was stopped"));
    }
    this.startPromise ??= this.spawnAndGreet().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  request<M extends MethodName>(method: M, ...args: RequestArgs<M>): Promise<Methods[M]["result"]> {
    const [params, options] = args;
    if (this.currentState !== "ready") {
      return Promise.reject(new HelperError("not_running", `helper is ${this.currentState}`, method));
    }
    return this.send(method, params, options?.timeoutMs) as Promise<Methods[M]["result"]>;
  }

  on<E extends EventName>(event: E, handler: (data: Events[E]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    const untyped = handler as (data: unknown) => void;
    set.add(untyped);
    return () => set.delete(untyped);
  }

  onState(handler: (state: HelperState, detail?: string) => void): () => void {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  /** Asks the helper to shut down, closes its stdin and waits for it to exit (kills it if it doesn't). */
  async stop(): Promise<void> {
    if (this.currentState === "stopped") return;
    clearTimeout(this.restartTimer);
    const wasReady = this.currentState === "ready";
    this.setState("stopping");
    if (wasReady && this.process) {
      try {
        await this.send("shutdown", undefined, this.timeouts.shutdown);
      } catch {
        // Closing stdin below makes it exit anyway.
      }
    }
    await this.closeProcess(1_500);
    this.rejectAll("not_running", "helper client stopped");
    this.setState("stopped");
  }

  // MARK: Process

  private async spawnAndGreet(): Promise<HelloResult> {
    this.setState("starting");
    const startedAt = this.now();
    this.attach();
    let hello: HelloResult;
    try {
      hello = (await this.send("hello", undefined, this.timeouts.hello)) as HelloResult;
    } catch (error) {
      // A helper that doesn't answer hello is treated like one that died: it's killed and
      // restarted within the limits. One that died already was handled by its exit.
      if (error instanceof HelperError && error.code === "timeout") this.process?.kill("SIGTERM");
      throw error;
    }
    if (hello?.protocol !== PROTOCOL_VERSION) {
      this.log.write("helper protocol_mismatch", { expected: PROTOCOL_VERSION, got: Number(hello?.protocol) });
      this.setState("failed", "protocol_mismatch");
      await this.closeProcess(1_000);
      throw new HelperError("protocol_mismatch", `helper speaks protocol ${String(hello?.protocol)}, app speaks ${PROTOCOL_VERSION}`);
    }
    this.helloResult = hello;
    this.log.write("helper ready", {
      ms: this.now() - startedAt,
      pid: this.process?.pid,
      protocol: hello.protocol,
      helper_version: hello.helperVersion,
      platform: hello.platform,
    });
    this.setState("ready");
    return hello;
  }

  private attach(): void {
    const generation = ++this.generation;
    let process: HelperProcess;
    try {
      process = this.options.spawn();
    } catch (error) {
      this.log.write("helper spawn_error", { code: errorCode(error) });
      this.process = null;
      queueMicrotask(() => this.onExit(generation, null, null));
      return;
    }
    this.process = process;
    let stderrBytes = 0;
    let exitedOnce = false;
    let markExited: () => void = () => {};
    this.exited = new Promise((resolve) => (markExited = resolve));
    const exit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitedOnce) return;
      exitedOnce = true;
      markExited();
      if (stderrBytes > 0) this.log.write("helper stderr", { bytes: stderrBytes });
      this.onExit(generation, code, signal);
    };

    const decoder = new LineDecoder(undefined, (length) => this.log.write("helper line_too_long", { max: length }));
    // When the line being received began: a capture is megabytes, and how long it takes to
    // come through the pipe is part of the round (logged as `helper long_line`).
    let lineStarted = 0;
    process.stdout?.on("data", (chunk: Buffer) => {
      const arrived = performance.now();
      if (decoder.pending === 0) lineStarted = arrived;
      for (const line of decoder.push(chunk)) {
        if (line.length < LONG_LINE) {
          this.handleLine(line);
        } else {
          const parseStarted = performance.now();
          this.handleLine(line);
          this.log.write("helper long_line", {
            chars: line.length,
            receive_ms: Math.round(parseStarted - lineStarted),
            handle_ms: Math.round(performance.now() - parseStarted),
          });
        }
        lineStarted = arrived;
      }
      if (decoder.pending === 0) lineStarted = 0;
    });
    process.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
    });
    process.stdin?.on("error", (error) => this.log.write("helper stdin_error", { code: errorCode(error) }));
    process.on("error", (error) => {
      this.log.write("helper spawn_error", { code: errorCode(error) });
      exit(null, null);
    });
    process.on("exit", exit);
  }

  private onExit(generation: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (generation !== this.generation) return;
    this.process = null;
    this.helloResult = undefined;
    this.log.write("helper exit", { code, signal, state: this.currentState });
    this.rejectAll("helper_exited", "the helper exited");
    if (this.currentState === "stopping" || this.currentState === "stopped" || this.currentState === "failed") return;
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    const now = this.now();
    this.restartTimes = this.restartTimes.filter((time) => now - time < this.restartWindowMs);
    if (this.restartTimes.length >= this.maxRestarts) {
      this.log.write("helper gave_up", { restarts: this.restartTimes.length, window_ms: this.restartWindowMs });
      this.setState("failed", "keeps_exiting");
      return;
    }
    this.restartTimes.push(now);
    const delay = this.restartDelayMs * 2 ** (this.restartTimes.length - 1);
    this.log.write("helper restart", { attempt: this.restartTimes.length, delay_ms: delay });
    this.setState("restarting");
    this.restartTimer = setTimeout(() => {
      this.start().catch(() => {
        // Reported through the state and the log.
      });
    }, delay);
  }

  private async closeProcess(graceMs: number): Promise<void> {
    const process = this.process;
    if (!process) return;
    process.stdin?.end();
    if (await settlesWithin(this.exited, graceMs)) return;
    process.kill("SIGTERM");
    if (await settlesWithin(this.exited, 500)) return;
    process.kill("SIGKILL");
  }

  // MARK: Messages

  private send(method: MethodName, params: object | undefined, timeoutMs?: number): Promise<unknown> {
    const stdin = this.process?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new HelperError("not_running", "the helper isn't running", method));
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.timeouts[method] ?? this.defaultTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        this.log.write("helper timeout", { method, id, ms: timeout });
        reject(new HelperError("timeout", `${method} timed out after ${timeout} ms`, method));
      }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      stdin.write(encodeRequest(id, method, params), (error) => {
        if (!error) return;
        this.settle(id, new HelperError("not_running", "couldn't write to the helper", method));
      });
    });
  }

  private handleLine(line: string): void {
    const message = parseLine(line);
    switch (message.kind) {
      case "result":
        this.settle(message.id, message.result);
        return;
      case "error": {
        const code: ClientErrorCode = Object.hasOwn(HELPER_CODES, message.code) ? (message.code as HelperErrorCode) : "failed";
        const method = this.pending.get(message.id)?.method;
        if (method) this.log.write("helper error", { method, id: message.id, code });
        this.settle(message.id, new HelperError(code, message.message || code, method));
        return;
      }
      case "event":
        this.dispatch(message.event, message.data);
        return;
      case "malformed":
        this.log.write("helper bad_line", { reason: message.reason, length: message.length });
        return;
    }
  }

  private settle(id: number, outcome: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) {
      // Usually a response that arrives after its request timed out.
      this.log.write("helper late_response", { id });
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (outcome instanceof HelperError) pending.reject(outcome);
    else pending.resolve(outcome);
  }

  private dispatch(event: string, data: unknown): void {
    const handlers = this.handlers.get(event);
    if (!handlers || handlers.size === 0) {
      this.log.write("helper unhandled_event", { name: event });
      return;
    }
    for (const handler of handlers) {
      try {
        handler(data);
      } catch (error) {
        this.log.write("helper handler_error", { name: event, code: errorCode(error) });
      }
    }
  }

  private rejectAll(code: ClientErrorCode, message: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new HelperError(code, message, pending.method));
    }
  }

  private setState(state: HelperState, detail?: string): void {
    if (this.currentState === state) return;
    this.currentState = state;
    for (const handler of this.stateHandlers) {
      try {
        handler(state, detail);
      } catch {
        // A listener's failure must not break the client.
      }
    }
  }
}

function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
  if (error instanceof Error) return error.name;
  return "unknown";
}
