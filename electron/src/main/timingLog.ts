// The app's log: counts, timings, ids and bundle ids only. Never screen
// content, element labels, typed or spoken text, answers or the API key.
//
// Defense in depth: string values must look like an id (letters, digits, `._:-+`, at most 80
// characters). Anything else is written as `[redacted]`, so a label or a sentence passed here
// by mistake never reaches the file.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

export type LogValue = number | boolean | string | null | undefined;
export type LogFields = Record<string, LogValue>;

export interface Logger {
  write(event: string, fields?: LogFields): void;
}

const SAFE_TOKEN = /^[A-Za-z0-9._:+-]{1,80}$/;
const SAFE_KEY = /^[a-z0-9_]{1,40}$/;
/** Event names are words: "capture", "helper exit", "round failed". */
const SAFE_EVENT = /^[a-z][a-z0-9_]{0,30}( [a-z0-9_]{1,30}){0,3}$/;

export function formatValue(value: LogValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "nan";
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  if (typeof value === "string") return SAFE_TOKEN.test(value) ? value : "[redacted]";
  return "[redacted]";
}

export function formatLine(date: Date, event: string, fields: LogFields = {}): string {
  const parts = [date.toISOString(), SAFE_EVENT.test(event) ? event : "[redacted]"];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    parts.push(`${SAFE_KEY.test(key) ? key : "field"}=${formatValue(value)}`);
  }
  return parts.join(" ");
}

/** Appends to a file, rotating it to `<file>.1` past `maxBytes`. Never throws. */
export class FileLog implements Logger {
  private writesSinceCheck = 0;

  constructor(
    readonly path: string,
    private readonly maxBytes = 5 * 1024 * 1024,
    private readonly echo = false,
  ) {
    try {
      mkdirSync(dirname(path), { recursive: true });
    } catch {
      // Logging must never stop the app.
    }
    this.rotateIfNeeded();
  }

  write(event: string, fields: LogFields = {}): void {
    const line = formatLine(new Date(), event, fields);
    if (this.echo) console.log(line);
    try {
      appendFileSync(this.path, line + "\n", { mode: 0o600 });
    } catch {
      return;
    }
    if (++this.writesSinceCheck >= 200) {
      this.writesSinceCheck = 0;
      this.rotateIfNeeded();
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (statSync(this.path).size > this.maxBytes) renameSync(this.path, this.path + ".1");
    } catch {
      // No file yet.
    }
  }
}

/** Keeps lines in memory; for tests. */
export class MemoryLog implements Logger {
  readonly lines: string[] = [];
  write(event: string, fields: LogFields = {}): void {
    this.lines.push(formatLine(new Date(0), event, fields));
  }
}
