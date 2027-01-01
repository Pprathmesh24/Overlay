// Tells us when Overlay breaks on someone's computer. Off until the person agrees.
//
// A report is built from a fixed list of fields: the error's type, where in Overlay's own code it
// happened, and the app, system and processor versions. The error's message is left out, because it
// can quote what was being read. So are memory dumps, which can hold a screenshot.
//
// Sent to Sentry with its envelope format, without its SDK, which collects more by default.

import { randomUUID } from "node:crypto";
import type { Logger } from "./timingLog";

export interface ErrorReportsDeps {
  /** Where reports go (a Sentry DSN), or null when this build has none. */
  dsn: string | null;
  enabled(): boolean;
  version: string;
  system: { name: string; version: string; arch: string };
  log: Logger;
  fetch?: typeof fetch;
}

interface Frame {
  function: string;
  filename: string;
  lineno: number;
  colno: number;
  in_app: boolean;
}

const MAX_PER_RUN = 20;
const MAX_FRAMES = 30;
const SAFE = /^[A-Za-z_$][\w$.-]{0,79}$/;

/** A Sentry DSN (https://key@host/project), as the address to post to. */
export function parseDsn(dsn: string | null | undefined): { url: string; key: string } | null {
  if (!dsn) return null;
  try {
    const { protocol, username, host, pathname } = new URL(dsn);
    const project = /^\/(\d+)$/.exec(pathname)?.[1];
    if (protocol !== "https:" || !/^\w+$/.test(username) || !project) return null;
    return { url: `https://${host}/api/${project}/envelope/`, key: username };
  } catch {
    return null;
  }
}

/** Places in Overlay's own code only, without the folder it's installed in (it can name the person). */
export function stackFrames(stack: string | undefined): Frame[] {
  const frames: Frame[] = [];
  for (const line of (stack ?? "").split("\n")) {
    const match = /^\s+at (?:(?:async |new )*(.+?) \()?(?:file:\/\/)?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (!match) continue;
    const [, name, file, row, column] = match as unknown as [string, string | undefined, string, string, string];
    const place = /(?:^|\/)((?:dist|node_modules)\/[\w@./-]+)$/.exec(file)?.[1] ?? (/^node:[\w/]+$/.test(file) ? file : null);
    if (!place) continue;
    frames.push({
      function: name && SAFE.test(name) ? name : "?",
      filename: place,
      lineno: Number(row),
      colno: Number(column),
      in_app: place.startsWith("dist/"),
    });
    if (frames.length === MAX_FRAMES) break;
  }
  return frames.reverse(); // Sentry wants the newest call last.
}

export class ErrorReports {
  private readonly target: { url: string; key: string } | null;
  private readonly sent = new Set<string>();

  constructor(private readonly deps: ErrorReportsDeps) {
    this.target = parseDsn(deps.dsn);
  }

  /** Whether this build can send reports at all; Settings shows the switch only then. */
  get available(): boolean {
    return this.target !== null;
  }

  /** An error in the app's code. `area` is one of ours ("main"), never anything on screen. */
  error(area: string, error: unknown): Promise<void> {
    const known = error instanceof Error;
    const code = known ? (error as NodeJS.ErrnoException).code : undefined;
    return this.send(area, known && SAFE.test(error.name) ? error.name : "Error", typeof code === "string" && SAFE.test(code) ? code : undefined, known ? stackFrames(error.stack) : []);
  }

  /** A part of Overlay that stopped by itself: a window's page or the helper. */
  stopped(area: string, reason: string | number | null): Promise<void> {
    const text = String(reason ?? "unknown");
    return this.send(area, "Stopped", /^[\w.-]{1,40}$/.test(text) ? text : "unknown", []);
  }

  private async send(area: string, type: string, code: string | undefined, frames: Frame[]): Promise<void> {
    if (!this.target || !this.deps.enabled()) return;
    const last = frames.at(-1);
    const fingerprint = [area, type, code ?? "", last ? `${last.filename}:${last.lineno}` : ""].join("|");
    // The same problem once per run, so one that repeats can't flood us or the person's network.
    if (this.sent.has(fingerprint) || this.sent.size >= MAX_PER_RUN) return;
    this.sent.add(fingerprint);
    const { version, system, log } = this.deps;
    const id = randomUUID().replaceAll("-", "");
    const event = {
      event_id: id,
      timestamp: Date.now() / 1_000,
      platform: "node",
      level: "error",
      release: `overlay-electron@${version}`,
      sdk: { name: "overlay.reports", version, settings: { infer_ip: "never" } },
      tags: { area, ...(code ? { code } : {}) },
      contexts: { os: { name: system.name, version: system.version }, device: { arch: system.arch } },
      exception: { values: [{ type, value: code ?? "", ...(frames.length > 0 ? { stacktrace: { frames } } : {}) }] },
    };
    const body = [{ event_id: id, sent_at: new Date().toISOString() }, { type: "event" }, event].map((part) => JSON.stringify(part)).join("\n");
    try {
      const response = await (this.deps.fetch ?? fetch)(this.target.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${this.target.key}, sentry_client=overlay/${version}`,
        },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      log.write("report sent", { area, type, status: response.status });
    } catch {
      log.write("report failed", { area, type }); // Offline: not kept for later.
    }
  }
}
