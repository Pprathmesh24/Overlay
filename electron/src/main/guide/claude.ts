// Asks Claude for the next step, through Anthropic's official TypeScript SDK.
// One request per turn: the goal, what happened so far, the screenshot and the element list in,
// a structured JSON answer out.

import Anthropic from "@anthropic-ai/sdk";
import type { CaptureResult } from "../../shared/protocol";
import type { LearnedKnowledge } from "./appMemory";
import { ANSWER_SCHEMA, DEFAULT_MODEL, MAX_TOKENS, SYSTEM_PROMPT, effortFor, knowledgeText, userText, type FocusInput, type HistoryEntry } from "./prompt";

/** The part of the SDK client this uses, so tests can pass a fake one. */
export interface ClaudeLike {
  messages: {
    create(
      params: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal | null },
    ): PromiseLike<Anthropic.Message>;
  };
}

export interface GuideInput {
  /** What the person asked for. On screen and in the request only, never logged. */
  goal: string;
  history: readonly HistoryEntry[];
  capture: CaptureResult;
  /** What Overlay learned about the app; its app-wide part is held fixed for the request. */
  knowledge?: LearnedKnowledge | null;
  /** The area the person drew around, on the turns it applies to. */
  focus?: FocusInput | null;
}

export interface GuideOutput {
  text: string;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  /** Input read from the prompt cache (the instructions, after the first turn). */
  cacheReadTokens?: number;
  stopReason: string | null;
}

export type GuideModelErrorKind = "auth" | "rate_limited" | "network" | "aborted" | "refused" | "truncated" | "bad_format" | "no_text" | "api";

export class GuideModelError extends Error {
  constructor(
    readonly kind: GuideModelErrorKind,
    readonly status?: number,
  ) {
    super(`Claude request failed: ${kind}${status ? ` (${status})` : ""}`);
    this.name = "GuideModelError";
  }
}

export interface GuideModel {
  readonly model: string;
  decide(input: GuideInput, signal?: AbortSignal): Promise<GuideOutput>;
}

export function buildRequest(input: GuideInput, model = DEFAULT_MODEL): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: MAX_TOKENS,
    system: systemBlocks(input),
    output_config: { effort: effortFor(model), format: { type: "json_schema", schema: ANSWER_SCHEMA } },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: input.capture.image.jpegBase64 } },
          ...(input.focus?.cropJpegBase64
            ? [{ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: input.focus.cropJpegBase64 } }]
            : []),
          { type: "text", text: userText(input.goal, input.history, input.capture, input.knowledge?.confirmedHere, input.focus ?? null) },
        ],
      },
    ],
  };
}

/**
 * The instructions, then what was learned about the app. The last block carries the cache marker,
 * so both are read from cache after the first turn while the knowledge stays the same, which the
 * session keeps it for a request (as GuidancePrompt.systemBlocks).
 */
function systemBlocks(input: GuideInput): Anthropic.TextBlockParam[] {
  const learned = knowledgeText(input.knowledge?.app);
  const blocks: Anthropic.TextBlockParam[] = [{ type: "text", text: SYSTEM_PROMPT }];
  if (learned) blocks.push({ type: "text", text: learned });
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1]!, cache_control: { type: "ephemeral" } };
  return blocks;
}

export class ClaudeGuideModel implements GuideModel {
  constructor(
    private readonly client: ClaudeLike,
    readonly model = DEFAULT_MODEL,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async decide(input: GuideInput, signal?: AbortSignal): Promise<GuideOutput> {
    const started = this.now();
    let response: Anthropic.Message;
    try {
      const request = buildRequest(input, this.model);
      response = await this.client.messages.create(request, { signal: signal ?? null });
      // The answer didn't fit the schema (Sonnet 5.6 can stop this way). Asking again can work.
      if (missedSchema(response)) response = await this.client.messages.create(request, { signal: signal ?? null });
    } catch (error) {
      throw classify(error);
    }
    const ms = this.now() - started;
    if (response.stop_reason === "refusal") throw new GuideModelError("refused");
    if (response.stop_reason === "max_tokens") throw new GuideModelError("truncated");
    if (missedSchema(response)) throw new GuideModelError("bad_format");
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text.trim().length === 0) throw new GuideModelError("no_text");
    return {
      text,
      ms,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      stopReason: response.stop_reason ?? null,
    };
  }
}

/** Not in the SDK's list of stop reasons yet. */
const missedSchema = (response: Anthropic.Message) => (response.stop_reason as string | null) === "schema_enforcement_failed";

/** Most specific first: the SDK's typed errors, never their messages. */
function classify(error: unknown): GuideModelError {
  if (error instanceof GuideModelError) return error;
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new GuideModelError("auth", error.status);
  }
  if (error instanceof Anthropic.RateLimitError) return new GuideModelError("rate_limited", 429);
  if (error instanceof Anthropic.APIUserAbortError) return new GuideModelError("aborted");
  if (error instanceof Anthropic.APIConnectionError) return new GuideModelError("network");
  if (error instanceof Anthropic.APIError) return new GuideModelError("api", error.status);
  if (error instanceof Error && error.name === "AbortError") return new GuideModelError("aborted");
  return new GuideModelError("api");
}

/** The real client. The key is passed in memory only; the SDK sends it as a header. */
export function createClaudeClient(apiKey: string): ClaudeLike {
  // Same limits as the Swift app: a 90 s request timeout; the SDK retries what can be retried.
  return new Anthropic({ apiKey, timeout: 90_000, maxRetries: 2 });
}
