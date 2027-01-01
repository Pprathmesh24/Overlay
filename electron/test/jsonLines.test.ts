import { describe, expect, it } from "vitest";
import { encodeRequest, LineDecoder, parseLine } from "../src/main/helper/jsonLines";

describe("LineDecoder", () => {
  it("keeps a partial line until its newline arrives", () => {
    const decoder = new LineDecoder();
    expect(decoder.push('{"id":1,')).toEqual([]);
    expect(decoder.push('"result":')).toEqual([]);
    expect(decoder.push("{}}\n")).toEqual(['{"id":1,"result":{}}']);
    expect(decoder.pending).toBe(0);
  });

  it("returns several messages from one chunk, in order", () => {
    const decoder = new LineDecoder();
    const lines = decoder.push('{"id":1,"result":{}}\n{"event":"hotkey","data":{}}\n{"id":2,');
    expect(lines).toEqual(['{"id":1,"result":{}}', '{"event":"hotkey","data":{}}']);
    expect(decoder.push('"result":{}}\n')).toEqual(['{"id":2,"result":{}}']);
  });

  it("joins a UTF-8 character split across chunks", () => {
    const decoder = new LineDecoder();
    const bytes = Buffer.from('{"event":"voice","data":{"type":"partial","text":"café ✓"}}\n', "utf8");
    const split = bytes.indexOf(Buffer.from("✓")) + 1; // inside the three-byte check mark
    expect(decoder.push(bytes.subarray(0, split))).toEqual([]);
    const [line] = decoder.push(bytes.subarray(split));
    expect(JSON.parse(line as string).data.text).toBe("café ✓");
  });

  it("drops empty lines and a trailing carriage return", () => {
    const decoder = new LineDecoder();
    expect(decoder.push('\n\n{"id":1,"result":{}}\r\n  \n')).toEqual(['{"id":1,"result":{}}']);
  });

  it("handles a large line arriving in many small chunks", () => {
    const decoder = new LineDecoder();
    const big = JSON.stringify({ id: 9, result: { image: { jpegBase64: "A".repeat(3_000_000) } } });
    const out: string[] = [];
    for (let index = 0; index < big.length; index += 65_536) out.push(...decoder.push(big.slice(index, index + 65_536)));
    out.push(...decoder.push("\n"));
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(big);
  });

  it("drops a line longer than the limit and reports it, then reads on", () => {
    const overflows: number[] = [];
    const decoder = new LineDecoder(10, (length) => overflows.push(length));
    expect(decoder.push("x".repeat(8))).toEqual([]);
    expect(decoder.push("y".repeat(8) + '\n{"id":1}\n')).toEqual(['{"id":1}']);
    expect(overflows).toEqual([10]);
  });
});

describe("parseLine", () => {
  it("reads results, errors and events", () => {
    expect(parseLine('{"id":7,"result":{"frame":null}}')).toEqual({ kind: "result", id: 7, result: { frame: null } });
    expect(parseLine('{"id":7,"error":{"code":"no_permission","message":"m"}}')).toEqual({
      kind: "error",
      id: 7,
      code: "no_permission",
      message: "m",
    });
    expect(parseLine('{"event":"hotkey","data":{"key":"ctrl+alt+space","state":"down"}}')).toEqual({
      kind: "event",
      event: "hotkey",
      data: { key: "ctrl+alt+space", state: "down" },
    });
  });

  it("reports malformed lines without throwing", () => {
    expect(parseLine("not json")).toMatchObject({ kind: "malformed", reason: "not_json" });
    expect(parseLine("[1,2]")).toMatchObject({ kind: "malformed", reason: "not_object" });
    expect(parseLine('{"id":0,"result":{}}')).toMatchObject({ kind: "malformed", reason: "bad_id" });
    expect(parseLine('{"id":"7","result":{}}')).toMatchObject({ kind: "malformed", reason: "bad_id" });
    expect(parseLine('{"id":7}')).toMatchObject({ kind: "malformed", reason: "unknown_shape" });
    expect(parseLine('{"hello":true}')).toMatchObject({ kind: "malformed", reason: "unknown_shape" });
  });

  it("treats an error without a code as failed", () => {
    expect(parseLine('{"id":3,"error":{}}')).toEqual({ kind: "error", id: 3, code: "failed", message: "" });
  });
});

describe("encodeRequest", () => {
  it("writes one line and leaves out empty params", () => {
    expect(encodeRequest(1, "hello")).toBe('{"id":1,"method":"hello"}\n');
    expect(encodeRequest(2, "capture", {})).toBe('{"id":2,"method":"capture"}\n');
    expect(encodeRequest(3, "element.frame", { id: "e22" })).toBe('{"id":3,"method":"element.frame","params":{"id":"e22"}}\n');
  });

  it("keeps newlines in text inside the JSON string, never as a line break", () => {
    const line = encodeRequest(4, "speech.say", { text: "one\ntwo" });
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });
});
