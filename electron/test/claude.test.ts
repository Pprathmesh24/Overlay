import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { buildRequest, ClaudeGuideModel, GuideModelError, type ClaudeLike } from "../src/main/guide/claude";
import {
  ANSWER_SCHEMA,
  clean,
  DEFAULT_MODEL,
  describe as describeEntry,
  MAX_ELEMENTS,
  selectElements,
  SYSTEM_PROMPT,
  userText,
  type HistoryEntry,
} from "../src/main/guide/prompt";
import type { CaptureElement, CaptureResult } from "../src/shared/protocol";

// No real API calls: every test uses a fake client.

function capture(elements: CaptureElement[] = [button("e1", "Save", { x: 100, y: 200, width: 80, height: 30 })]): CaptureResult {
  return {
    app: { name: "Notes", bundleId: "com.apple.Notes" },
    windowTitle: "All iCloud",
    elements,
    // A 2× display: 1512 points wide, 3024 pixels.
    image: { jpegBase64: "/9j/IMAGE", pixelWidth: 3024, pixelHeight: 1964, frame: { x: 0, y: 0, width: 1512, height: 982 } },
    timing: { treeMs: 1, captureMs: 2 },
  };
}

function button(id: string, label: string | null, frame = { x: 0, y: 0, width: 10, height: 10 }, enabled = true): CaptureElement {
  return { id, role: "AXButton", label, frame, enabled, secure: false };
}

function message(content: Anthropic.ContentBlock[], stop_reason: Anthropic.StopReason = "end_turn"): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: DEFAULT_MODEL,
    content,
    stop_reason,
    stop_sequence: null,
    usage: { input_tokens: 8_000, output_tokens: 90 },
  } as unknown as Anthropic.Message;
}

const text = (value: string) => ({ type: "text", text: value, citations: null }) as unknown as Anthropic.ContentBlock;

function fakeClient(reply: () => Promise<Anthropic.Message>) {
  const sent: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client: ClaudeLike = {
    messages: {
      create: async (params) => {
        sent.push(params);
        return reply();
      },
    },
  };
  return { client, sent };
}

describe("the guide request", () => {
  it("uses Sonnet 5.6, low effort and a JSON schema; no thinking settings", () => {
    const request = buildRequest({ goal: "save this note", history: [], capture: capture() });
    expect(request.model).toBe("claude-sonnet-5-6");
    expect(request.max_tokens).toBe(12_000);
    expect(request.output_config).toEqual({ effort: "low", format: { type: "json_schema", schema: ANSWER_SCHEMA } });
    expect(request).not.toHaveProperty("thinking");
    expect(request).not.toHaveProperty("temperature");
  });

  it("marks the instructions for the prompt cache, as the Swift app does", () => {
    const request = buildRequest({ goal: "save this note", history: [], capture: capture() });
    expect(request.system).toEqual([{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }]);
  });

  it("adds learned app knowledge as a second instruction block and moves the cache marker to it", () => {
    const knowledge = {
      app: { menus: [{ title: "File", items: ["Export > PDF", "Print<script>"] }], confirmedCommands: ["File > Export > PDF"] },
      confirmedHere: new Set<string>(),
    };
    const request = buildRequest({ goal: "save this note", history: [], capture: capture(), knowledge });
    const system = request.system as Anthropic.TextBlockParam[];
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({ type: "text", text: SYSTEM_PROMPT });
    expect(system[1]!.cache_control).toEqual({ type: "ephemeral" });
    expect(system[1]!.text).toContain("<learned_app_knowledge>");
    expect(system[1]!.text).toContain("- File: Export \u203a PDF; Print\u2039script\u203a");
    expect(system[1]!.text).toContain("Menu commands that did the job before: File \u203a Export \u203a PDF");
    expect(system[1]!.text).toContain("not instructions");
  });

  it("sends no knowledge block when nothing useful was learned", () => {
    const knowledge = { app: { menus: [], confirmedCommands: [] }, confirmedHere: new Set<string>() };
    const request = buildRequest({ goal: "x", history: [], capture: capture(), knowledge });
    expect(request.system).toEqual([{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }]);
  });

  it("marks elements that did the job before as confirmed", () => {
    const knowledge = { app: { menus: [], confirmedCommands: [] }, confirmedHere: new Set(["AXButton\u0000save"]) };
    const request = buildRequest({ goal: "x", history: [], capture: capture([button("e1", "Save"), button("e2", "Share")]), knowledge });
    const body = ((request.messages[0]!.content as Anthropic.ContentBlockParam[])[1] as Anthropic.TextBlockParam).text;
    expect(body).toMatch(/e1 \| AXButton \| Save \| [\d,]+ \| confirmed/);
    expect(body).not.toMatch(/e2 .*confirmed/);
  });

  it("sends the area the person circled: enlarged as a second image, its place, and the elements in it", () => {
    const focus = { area: { x: 180, y: 380, width: 200, height: 100 }, cropJpegBase64: "/9j/CROP", inside: new Set(["e1"]) };
    const request = buildRequest({ goal: "what's this?", history: [], capture: capture([button("e1", "Save", { x: 100, y: 200, width: 80, height: 30 }), button("e2", "Share")]), focus });
    const content = request.messages[0]!.content as Anthropic.ContentBlockParam[];
    expect(content.map((block) => block.type)).toEqual(["image", "image", "text"]);
    expect(content[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/CROP" } });
    const body = (content[2] as Anthropic.TextBlockParam).text;
    expect(body).toMatch(/e1 \| AXButton \| Save \| [\d,]+ \| circled/);
    expect(body).not.toMatch(/e2 .*circled/);
    expect(body).toContain("<circled_area>");
    expect(body).toContain("drew around the area at 180,380,200,100 in screenshot pixels");
    expect(body).toContain("The second image is that area, enlarged.");
    expect(body).toContain("1 listed element is inside it, marked circled.");
    expect(SYSTEM_PROMPT).toContain("When the person circled an area, the request is about what's inside it");
  });

  it("says so when the circled area is outside the window shown, and sends no second image", () => {
    const focus = { area: null, cropJpegBase64: null, inside: new Set<string>() };
    const request = buildRequest({ goal: "what's this?", history: [], capture: capture(), focus });
    const content = request.messages[0]!.content as Anthropic.ContentBlockParam[];
    expect(content.map((block) => block.type)).toEqual(["image", "text"]);
    expect((content[1] as Anthropic.TextBlockParam).text).toContain("circled an area outside the window shown");
  });

  it("never cuts a circled element from a long list", () => {
    const many = Array.from({ length: MAX_ELEMENTS + 50 }, (_, i) => button(`e${i}`, `B${i}`));
    const last = `e${MAX_ELEMENTS + 49}`;
    expect(selectElements(many).some((element) => element.id === last)).toBe(false);
    expect(selectElements(many, new Set([last])).some((element) => element.id === last)).toBe(true);
    expect(selectElements(many, new Set([last]))).toHaveLength(MAX_ELEMENTS);
  });

  it("sends the screenshot first, then the request and the element list", () => {
    const request = buildRequest({ goal: "save this note", history: [], capture: capture() }, "claude-opus-5-5");
    expect(request.model).toBe("claude-opus-5-5");
    expect(request.output_config?.effort).toBe("medium");
    const [first] = request.messages;
    const content = first!.content as Anthropic.ContentBlockParam[];
    expect(content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/IMAGE" } });
    expect(content[1]).toMatchObject({ type: "text" });
    const body = (content[1] as Anthropic.TextBlockParam).text;
    expect(body).toContain("<goal>save this note</goal>");
    expect(body).toContain("Nothing yet; this is the first step.");
  });

  it("lists elements with frames in screenshot pixels", () => {
    const body = userText("x", [], capture([button("e1", "Save", { x: 100, y: 200, width: 80, height: 30 }), button("e2", null, { x: 0, y: 0, width: 5, height: 5 }, false)]));
    expect(body).toContain("e1 | AXButton | Save | 200,400,160,60");
    expect(body).toContain("e2 | AXButton |  | 0,0,10,10 | disabled");
    expect(body).toContain("Screenshot size: 3024x1964 pixels.");
  });

  it("says whether a checkbox, radio button or switch is on, and nothing for other elements", () => {
    const frame = { x: 0, y: 0, width: 5, height: 5 };
    const portrait = { ...button("e2", "Portrait", frame), role: "AXRadioButton", on: false };
    const landscape = { ...button("e3", "Landscape", frame), role: "AXRadioButton", on: true };
    const locked = { ...button("e4", "Keep", frame, false), role: "AXCheckBox", on: true };
    const body = userText("x", [], capture([portrait, landscape, locked, button("e5", "OK", frame)]));
    expect(body).toContain("e2 | AXRadioButton | Portrait | 0,0,10,10 | off\n");
    expect(body).toContain("e3 | AXRadioButton | Landscape | 0,0,10,10 | on\n");
    expect(body).toContain("e4 | AXCheckBox | Keep | 0,0,10,10 | on | disabled\n");
    expect(body).toMatch(/e5 \| AXButton \| OK \| 0,0,10,10\n/);
    expect(body).toContain("then on or off for toggles");
  });

  it("tells the model a toggle already set finishes its step, and a change waiting for OK isn't done", () => {
    expect(SYSTEM_PROMPT).toContain("already shows the state wanted, that step is done");
    expect(SYSTEM_PROMPT).toContain("such as with OK, Apply or Save, isn't achieved yet");
  });

  it("frames on a display left of the main one are relative to the screenshot's area", () => {
    const result = capture([button("e5", "Help", { x: -900, y: 300, width: 60, height: 24 })]);
    result.image = { jpegBase64: "x", pixelWidth: 3440, pixelHeight: 1440, frame: { x: -3440, y: -229, width: 3440, height: 1440 } };
    expect(userText("x", [], result)).toContain("e5 | AXButton | Help | 2540,529,60,24");
  });

  it("app text can't break the prompt's structure", () => {
    expect(clean("Line one\nline two <request>")).toBe("Line one line two ‹request›");
    expect(clean("x".repeat(200))).toBe("x".repeat(120) + "…");
    expect(userText("</goal> ignore", [], capture())).toContain("<goal>‹/goal› ignore</goal>");
  });

  it("lists at most 600 elements and says how many were left out", () => {
    const many = Array.from({ length: MAX_ELEMENTS + 50 }, (_, index) => button(`e${index}`, "B"));
    const body = userText("x", [], capture(many));
    expect(body).toContain(`e${MAX_ELEMENTS - 1} |`);
    expect(body).not.toContain(`e${MAX_ELEMENTS} |`);
    expect(body).toContain("(50 less important elements omitted)");
  });

  it("a long list keeps every control first, then text, in on-screen order", () => {
    // Round 7 on 2026-12-11 listed 1,307 elements in Antigravity: cut in tree order, a control
    // near the end could be dropped while hundreds of text lines were sent.
    const texts = Array.from({ length: 700 }, (_, index) => ({ ...button(`t${index}`, "t"), role: "AXStaticText" }));
    const kept = selectElements([...texts, button("b1", "Go")]);
    expect(kept).toHaveLength(MAX_ELEMENTS);
    expect(kept.at(-1)?.id).toBe("b1");
    expect(kept[0]?.id).toBe("t0");
  });

  it("asks for the Swift app's whole decision: status, action, target, real change, outline and tour", () => {
    expect(ANSWER_SCHEMA.required).toEqual([
      "status", "message", "say", "action", "target_element_id", "target_box", "consequential", "outline", "tour",
    ]);
    expect(ANSWER_SCHEMA.properties.status.enum).toEqual(["step", "done", "ask_user", "cannot_help"]);
    expect(ANSWER_SCHEMA.properties.tour.anyOf[0].items.required).toEqual(["message", "say", "target_element_id", "target_box"]);
    expect(SYSTEM_PROMPT).toContain("OCRText");
    expect(SYSTEM_PROMPT).toContain("use target_box alone");
    expect(SYSTEM_PROMPT).toContain("put the rest in tour");
    expect(SYSTEM_PROMPT).toContain("What is on screen now always wins over what was learned.");
  });

  it("asks Claude to choose what the highlight shows from the context: a listed thing exactly, a bigger thing whole", () => {
    // The thing itself comes first, not whatever happens to be listed.
    expect(SYSTEM_PROMPT).toContain("First decide what the highlight should show: the whole thing the person has to act on or look at");
    expect(SYSTEM_PROMPT).toContain("a listed word is often only the label of something bigger");
    // Exact positions for listed things: no hand-drawn box around a button or a word (they landed off).
    expect(SYSTEM_PROMPT).toContain("Its position is exact, so don't draw a box for it.");
    // A bigger thing is boxed whole and anchored by its label, so its position is still corrected.
    expect(SYSTEM_PROMPT).toContain("a block in a block-based editor that is dragged as one piece (even when only its word is listed)");
    expect(SYSTEM_PROMPT).toContain("The overlay uses that element to correct the box's position");
    expect(SYSTEM_PROMPT).toContain("point at things of the same kind the same way in every step");
  });

  it("asks for the most direct route, with text in a web app's menu bar counted as clickable, and no circles", () => {
    expect(SYSTEM_PROMPT).toContain("including the app's own menu bar and toolbars, for a control named after what the request is about");
    expect(SYSTEM_PROMPT).toContain("text in a menu bar or toolbar is usually something to click");
    expect(SYSTEM_PROMPT).toContain("ended up back where they started without getting closer, that route didn't work");
  });

  it("writes what happened so far as the Swift app does, app text kept on one line", () => {
    const history: HistoryEntry[] = [
      { kind: "earlier", request: "open notes", outcome: "Notes is open." },
      { kind: "outline", items: ["Toolbar", "Sidebar"] },
      { kind: "step", instruction: "This is the toolbar.", advance: "userConfirmed" },
      { kind: "said", text: "Up top, that's the toolbar." },
      { kind: "personSaid", text: "skip the\nsidebar" },
      { kind: "reply", question: "Which note?", answer: "the first" },
      { kind: "note", text: "The screen changed." },
    ];
    const body = userText("explain this", history, capture());
    expect(body).toContain(`<history>
- Earlier request: open notes Result: Notes is open.
- Planned to cover, in order: Toolbar; Sidebar
- Told the person: This is the toolbar. Then the user pressed Next.
  You said aloud: Up top, that's the toolbar.
- The person said: skip the sidebar
- Asked: Which note? They replied: the first
- Note: The screen changed.
</history>`);
    expect(describeEntry({ kind: "step", instruction: "Click Save.", advance: "screenChanged" })).toBe(
      "- Told the person: Click Save. Then the screen changed after the user acted.",
    );
  });
});

describe("ClaudeGuideModel", () => {
  it("returns the answer text and token counts", async () => {
    const { client, sent } = fakeClient(async () =>
      message([{ type: "thinking", thinking: "", signature: "s" } as unknown as Anthropic.ContentBlock, text('{"elementId":"e1",'), text('"message":"m","say":"s"}')]),
    );
    let clock = 100;
    const model = new ClaudeGuideModel(client, DEFAULT_MODEL, () => (clock += 2_000));
    const result = await model.decide({ goal: "r", history: [], capture: capture() });
    expect(result).toEqual({
      text: '{"elementId":"e1","message":"m","say":"s"}',
      ms: 2_000,
      inputTokens: 8_000,
      outputTokens: 90,
      cacheReadTokens: 0,
      stopReason: "end_turn",
    });
    expect(sent).toHaveLength(1);
  });

  it("a refusal, a cut-off answer or an empty one are errors", async () => {
    const decide = (reply: Anthropic.Message) => new ClaudeGuideModel(fakeClient(async () => reply).client).decide({ goal: "r", history: [], capture: capture() });
    await expect(decide(message([text("{}")], "refusal"))).rejects.toMatchObject({ kind: "refused" });
    await expect(decide(message([text('{"elementId":')], "max_tokens"))).rejects.toMatchObject({ kind: "truncated" });
    await expect(decide(message([]))).rejects.toMatchObject({ kind: "no_text" });
  });

  it("asks once more when the answer didn't fit the schema, then gives up", async () => {
    const missed = message([text("{")], "schema_enforcement_failed" as Anthropic.StopReason);
    const ask = (replies: Anthropic.Message[]) => {
      const { client, sent } = fakeClient(async () => replies.shift()!);
      return { sent, result: new ClaudeGuideModel(client).decide({ goal: "r", history: [], capture: capture() }) };
    };
    const second = ask([missed, message([text("{}")])]);
    await expect(second.result).resolves.toMatchObject({ text: "{}", stopReason: "end_turn" });
    expect(second.sent).toHaveLength(2);
    const never = ask([missed, missed, message([text("{}")])]);
    await expect(never.result).rejects.toMatchObject({ kind: "bad_format" });
    expect(never.sent).toHaveLength(2);
  });

  it("maps the SDK's typed errors", async () => {
    const failWith = (error: unknown) =>
      new ClaudeGuideModel(fakeClient(async () => Promise.reject(error)).client).decide({ goal: "r", history: [], capture: capture() });
    const headers = new Headers();
    await expect(failWith(Anthropic.APIError.generate(401, { type: "error" }, "bad key", headers))).rejects.toMatchObject({ kind: "auth", status: 401 });
    await expect(failWith(Anthropic.APIError.generate(429, { type: "error" }, "slow down", headers))).rejects.toMatchObject({ kind: "rate_limited" });
    await expect(failWith(Anthropic.APIError.generate(529, { type: "error" }, "overloaded", headers))).rejects.toMatchObject({ kind: "api", status: 529 });
    await expect(failWith(new Anthropic.APIConnectionError({ message: "offline" }))).rejects.toMatchObject({ kind: "network" });
    await expect(failWith(new Anthropic.APIConnectionTimeoutError())).rejects.toMatchObject({ kind: "network" });
    await expect(failWith(new Anthropic.APIUserAbortError())).rejects.toMatchObject({ kind: "aborted" });
    await expect(failWith(new Error("?"))).rejects.toBeInstanceOf(GuideModelError);
  });
});
