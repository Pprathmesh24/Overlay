// JSON Lines framing for the helper's stdout (PROTOCOL.md → Framing): one JSON object per
// line, UTF-8, `\n` after each.

import { StringDecoder } from "node:string_decoder";

/**
 * Splits a byte stream into lines. Chunks may end mid-line or mid-character, and one chunk
 * may hold several lines. Partial lines are kept as a list of pieces and joined once, so a
 * multi-megabyte screenshot line arriving in 64 KB chunks isn't copied over and over.
 */
export class LineDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private pieces: string[] = [];
  private pendingLength = 0;

  /** @param maxLineLength longer lines are dropped and reported through `onOverflow`. */
  constructor(
    private readonly maxLineLength = 64 * 1024 * 1024,
    private readonly onOverflow: (length: number) => void = () => {},
  ) {}

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const lines: string[] = [];
    let start = 0;
    let newline = text.indexOf("\n");
    while (newline !== -1) {
      this.add(text.slice(start, newline));
      const line = this.take();
      if (line !== null) lines.push(line);
      start = newline + 1;
      newline = text.indexOf("\n", start);
    }
    if (start < text.length) this.add(text.slice(start));
    return lines;
  }

  /** Characters held for a line that hasn't ended yet. */
  get pending(): number {
    return this.pendingLength;
  }

  private add(piece: string): void {
    if (piece.length === 0) return;
    if (this.pendingLength + piece.length > this.maxLineLength) {
      // Keep counting so the overflow is reported once, at the end of the line.
      this.pieces = [];
      this.pendingLength = Number.MAX_SAFE_INTEGER;
      return;
    }
    this.pieces.push(piece);
    this.pendingLength += piece.length;
  }

  private take(): string | null {
    if (this.pendingLength === Number.MAX_SAFE_INTEGER) {
      this.onOverflow(this.maxLineLength);
      this.pieces = [];
      this.pendingLength = 0;
      return null;
    }
    let line = this.pieces.length === 1 ? (this.pieces[0] as string) : this.pieces.join("");
    this.pieces = [];
    this.pendingLength = 0;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return line.trim().length > 0 ? line : null;
  }
}

export type Incoming =
  | { kind: "result"; id: number; result: unknown }
  | { kind: "error"; id: number; code: string; message: string }
  | { kind: "event"; event: string; data: unknown }
  | { kind: "malformed"; reason: "not_json" | "not_object" | "bad_id" | "unknown_shape"; length: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Classifies one line from the helper. Never throws. */
export function parseLine(line: string): Incoming {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return { kind: "malformed", reason: "not_json", length: line.length };
  }
  if (!isRecord(message)) return { kind: "malformed", reason: "not_object", length: line.length };

  if (typeof message.event === "string") {
    return { kind: "event", event: message.event, data: message.data ?? {} };
  }
  if ("id" in message) {
    const id = message.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
      return { kind: "malformed", reason: "bad_id", length: line.length };
    }
    if (isRecord(message.error)) {
      const code = typeof message.error.code === "string" ? message.error.code : "failed";
      const text = typeof message.error.message === "string" ? message.error.message : "";
      return { kind: "error", id, code, message: text };
    }
    if ("result" in message) return { kind: "result", id, result: message.result ?? {} };
  }
  return { kind: "malformed", reason: "unknown_shape", length: line.length };
}

/** One request as a line: `{"id":7,"method":"capture"}` (params left out when empty). */
export function encodeRequest(id: number, method: string, params?: object): string {
  const request: { id: number; method: string; params?: object } = { id, method };
  if (params !== undefined && Object.keys(params).length > 0) request.params = params;
  return JSON.stringify(request) + "\n";
}
