import { z } from "zod";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult, ChatUsage } from "./types.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const HTTP_REFERER = "https://github.com/";
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 60_000;
const REDACTED = "[redacted]";

export interface OpenRouterClientOptions {
  apiKey: string;
  requestTimeoutMs: number;
  // Retries after the first attempt, for network errors, 408, 429, 5xx and retryable error bodies.
  httpRetries: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  appTitle?: string;
}

// A failure the client does not retry, or whose retries ran out. The message never contains the API key.
export class OpenRouterError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "OpenRouterError";
    this.status = status;
  }
}

type AttemptOutcome =
  | { kind: "done"; result: ChatResult }
  | { kind: "retry"; reason: string; retryAfterMs: number | undefined; status: number | null };

type DeltaListener = (delta: ChatDelta) => void;

// The API's wire names are snake_case, while this code follows the camelCase naming rule. Wire objects are therefore
// built from [key, value] pairs, and response keys are camelized before they are validated.
function wireRecord<V>(pairs: readonly (readonly [string, V])[]): Record<string, V> {
  return Object.fromEntries(pairs);
}

const errorDetailSchema = z.looseObject({
  code: z.union([z.number(), z.string()]).nullish(),
  message: z.string().nullish(),
});
const errorSchema = z.union([z.string(), errorDetailSchema]);

const usageSchema = z
  .looseObject({
    promptTokens: z.number().nullish(),
    completionTokens: z.number().nullish(),
    cost: z.number().nullish(),
    completionTokensDetails: z.looseObject({ reasoningTokens: z.number().nullish() }).nullish(),
    promptTokensDetails: z.looseObject({ cachedTokens: z.number().nullish() }).nullish(),
  })
  .nullish();

const choiceSchema = z.looseObject({
  message: z
    .looseObject({
      content: z.string().nullish(),
      reasoning: z.string().nullish(),
    })
    .nullish(),
  finishReason: z.string().nullish(),
  error: errorSchema.nullish(),
});

const envelopeSchema = z.looseObject({
  id: z.string().nullish(),
  provider: z.string().nullish(),
  error: errorSchema.nullish(),
  choices: z.array(choiceSchema).nullish(),
  usage: usageSchema,
});

// One streamed chunk. Everything is optional: the usage chunk has no choices, and a chunk may carry only an error.
const streamChoiceSchema = z.looseObject({
  delta: z
    .looseObject({
      content: z.string().nullish(),
      reasoning: z.string().nullish(),
    })
    .nullish(),
  finishReason: z.string().nullish(),
  error: errorSchema.nullish(),
});

const streamChunkSchema = z.looseObject({
  id: z.string().nullish(),
  provider: z.string().nullish(),
  error: errorSchema.nullish(),
  choices: z.array(streamChoiceSchema).nullish(),
  usage: usageSchema,
});

// Builds the chat-completions body. Temperature is omitted when null; response_format is omitted without a schema;
// stream is sent only when requested.
export function buildChatBody(req: ChatRequest): Record<string, unknown> {
  const pairs: [string, unknown][] = [
    ["model", req.model],
    ["messages", req.messages],
    ["max_tokens", req.maxOutputTokens],
    ["reasoning", wireRecord([["effort", req.reasoningEffort]])],
    ["usage", wireRecord([["include", true]])],
    ["provider", req.providerRouting],
  ];
  if (req.temperature !== null) {
    pairs.push(["temperature", req.temperature]);
  }
  if (req.stream) {
    pairs.push(["stream", true]);
  }
  if (req.responseSchema !== null) {
    const jsonSchema = wireRecord<unknown>([
      ["name", req.responseSchema.name],
      ["strict", true],
      ["schema", req.responseSchema.schema],
    ]);
    pairs.push(["response_format", wireRecord<unknown>([["type", "json_schema"], ["json_schema", jsonSchema]])]);
  }
  return wireRecord<unknown>(pairs);
}

// OpenRouter chat-completions over Node's global fetch. Implements ChatModel.
export class OpenRouterClient implements ChatModel {
  readonly id = "openrouter";
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;
  private readonly httpRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly appTitle: string;

  constructor(options: OpenRouterClientOptions) {
    if (options.apiKey === "") {
      throw new Error("the OpenRouter API key is empty");
    }
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.httpRetries = options.httpRetries;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.appTitle = options.appTitle ?? "DnDG Harness";
  }

  async complete(req: ChatRequest, signal?: AbortSignal, onDelta?: DeltaListener): Promise<ChatResult> {
    const started = performance.now();
    const body = JSON.stringify(buildChatBody(req));
    for (let retry = 0; ; retry += 1) {
      const outcome = await this.attempt(body, signal, retry + 1, onDelta);
      if (outcome.kind === "done") {
        return { ...outcome.result, latencyMs: performance.now() - started };
      }
      if (retry >= this.httpRetries) {
        throw new OpenRouterError(`${outcome.reason}; gave up after ${String(retry)} retries`, outcome.status);
      }
      await this.sleep(outcome.retryAfterMs ?? backoffMs(retry));
      if (signal?.aborted === true) {
        throw abortedError();
      }
    }
  }

  // One HTTP attempt. httpAttempt is 1-based and is passed to the deltas, so a listener can drop a failed attempt.
  private async attempt(
    body: string,
    signal: AbortSignal | undefined,
    httpAttempt: number,
    onDelta: DeltaListener | undefined,
  ): Promise<AttemptOutcome> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let response: Response;
    try {
      response = await this.fetchFn(OPENROUTER_URL, {
        method: "POST",
        headers: this.headers(),
        body,
        signal: combined,
      });
    } catch (error: unknown) {
      return this.networkFailure(error, signal);
    }

    if (response.ok && isEventStream(response)) {
      return this.readStream(response, httpAttempt, signal, onDelta);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error: unknown) {
      return this.networkFailure(error, signal);
    }

    if (!response.ok) {
      const detail = errorTextOf(text) ?? response.statusText;
      const message = `OpenRouter returned HTTP ${String(response.status)}: ${this.scrub(detail)}`;
      if (isRetryableStatus(response.status)) {
        return {
          kind: "retry",
          reason: message,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
          status: response.status,
        };
      }
      throw new OpenRouterError(message, response.status);
    }
    return this.parseSuccess(text);
  }

  // A failure to reach the API or to read its reply. An abort by the caller is final; anything else is retried.
  private networkFailure(error: unknown, signal: AbortSignal | undefined): AttemptOutcome {
    if (signal?.aborted === true) {
      throw abortedError();
    }
    const reason = `network error: ${this.scrub(errorMessage(error))}`;
    return { kind: "retry", reason, retryAfterMs: undefined, status: null };
  }

  private parseSuccess(text: string): AttemptOutcome {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        kind: "retry",
        reason: "OpenRouter returned a body that is not JSON",
        retryAfterMs: undefined,
        status: 200,
      };
    }
    const parsed = envelopeSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      throw new OpenRouterError("OpenRouter returned an unexpected response shape", 200);
    }
    const envelope = parsed.data;
    const firstChoice = envelope.choices?.[0];
    const errorValue = envelope.error ?? firstChoice?.error;
    if (errorValue !== undefined && errorValue !== null) {
      const detail = normalizeError(errorValue);
      const code = numericCode(detail.code);
      const message = `OpenRouter error ${String(code ?? "")}: ${this.scrub(detail.message ?? "unknown error")}`;
      if (code !== null && (code === 429 || code >= 500)) {
        return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
      }
      throw new OpenRouterError(message, code);
    }
    if (firstChoice === undefined) {
      throw new OpenRouterError("OpenRouter response has no choices", 200);
    }
    return {
      kind: "done",
      result: {
        content: firstChoice.message?.content ?? null,
        reasoning: firstChoice.message?.reasoning ?? null,
        finishReason: firstChoice.finishReason ?? null,
        usage: mapUsage(envelope.usage),
        latencyMs: 0,
        provider: envelope.provider ?? null,
        generationId: envelope.id ?? null,
        raw: json,
      },
    };
  }

  // Reads a server-sent event stream to its [DONE] or its end. A chunk that fails is retried or thrown as the rules
  // of §5.3 say; the outcome is the same as for a plain reply.
  private async readStream(
    response: Response,
    httpAttempt: number,
    signal: AbortSignal | undefined,
    onDelta: DeltaListener | undefined,
  ): Promise<AttemptOutcome> {
    const stream = new StreamReply();
    const scrub = (text: string): string => this.scrub(text);
    try {
      for await (const payload of ssePayloads(response.body)) {
        if (payload.trim() === "[DONE]") {
          break;
        }
        const failure = stream.accept(payload, httpAttempt, onDelta, scrub);
        if (failure !== null) {
          return failure;
        }
      }
    } catch (error: unknown) {
      // The client's own errors are thrown as they are; a read that failed is a network failure.
      if (error instanceof OpenRouterError) {
        throw error;
      }
      return this.networkFailure(error, signal);
    }
    if (stream.finishReason === null) {
      return { kind: "retry", reason: stream.earlyEndReason(), retryAfterMs: undefined, status: null };
    }
    return { kind: "done", result: stream.result() };
  }

  private headers(): Record<string, string> {
    return wireRecord([
      ["Authorization", `Bearer ${this.apiKey}`],
      ["Content-Type", "application/json"],
      ["X-Title", this.appTitle],
      ["HTTP-Referer", HTTP_REFERER],
    ]);
  }

  private scrub(text: string): string {
    return text.split(this.apiKey).join(REDACTED);
  }
}

// What a streamed reply has amounted to so far, across its chunks. The client feeds the chunks in order.
class StreamReply {
  id: string | null = null;
  provider: string | null = null;
  finishReason: string | null = null;
  content = "";
  reasoning = "";
  // The camelized usage of the last chunk that had one, and that chunk's usage object as the wire sent it.
  usage: z.infer<typeof usageSchema> = null;
  wireUsage: unknown = null;
  // Payloads that could not be read: how many, and the reason of the first. The reason is named if the stream then
  // ends without a result.
  private skipped = 0;
  private firstSkip: string | null = null;

  // Applies one payload. Returns a retry outcome when the chunk is a mid-stream failure, null otherwise. A failure
  // that is not retryable is thrown.
  accept(
    payload: string,
    httpAttempt: number,
    onDelta: DeltaListener | undefined,
    scrub: (text: string) => string,
  ): AttemptOutcome | null {
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      return this.skip("a payload that is not JSON");
    }
    const parsed = streamChunkSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      return this.skip("a payload of an unexpected shape");
    }
    const chunk = parsed.data;
    const choice = chunk.choices?.[0];
    const errorValue = chunk.error ?? choice?.error;
    if (errorValue !== undefined && errorValue !== null) {
      const detail = normalizeError(errorValue);
      const code = numericCode(detail.code);
      const message = `OpenRouter error ${String(code ?? "")}: ${scrub(detail.message ?? "unknown error")}`;
      if (code !== null && isFinalStreamCode(code)) {
        throw new OpenRouterError(message, code);
      }
      return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
    }
    if (choice?.finishReason === "error") {
      return { kind: "retry", reason: "OpenRouter stream ended with an error", retryAfterMs: undefined, status: null };
    }

    this.id = chunk.id ?? this.id;
    this.provider = chunk.provider ?? this.provider;
    this.finishReason = choice?.finishReason ?? this.finishReason;
    if (chunk.usage !== undefined && chunk.usage !== null) {
      this.usage = chunk.usage;
      this.wireUsage = wireUsageOf(json);
    }
    const content = choice?.delta?.content ?? "";
    const reasoning = choice?.delta?.reasoning ?? "";
    if (content !== "" || reasoning !== "") {
      this.content += content;
      this.reasoning += reasoning;
      deliver(onDelta, { httpAttempt, reasoning, content });
    }
    return null;
  }

  earlyEndReason(): string {
    if (this.skipped === 0) {
      return "stream ended early";
    }
    const first = this.firstSkip ?? "an unreadable payload";
    return `stream ended early after skipping ${String(this.skipped)} unreadable payload(s), the first being ${first}`;
  }

  // The reply as a plain response would have assembled it: the concatenated text (null when none arrived), the last
  // finish reason and usage, and the raw object in the non-streaming shape.
  result(): ChatResult {
    const content = this.content === "" ? null : this.content;
    const reasoning = this.reasoning === "" ? null : this.reasoning;
    const message = wireRecord<unknown>([
      ["content", content],
      ["reasoning", reasoning],
    ]);
    const choice = wireRecord<unknown>([
      ["message", message],
      ["finish_reason", this.finishReason],
    ]);
    return {
      content,
      reasoning,
      finishReason: this.finishReason,
      usage: mapUsage(this.usage),
      latencyMs: 0,
      provider: this.provider,
      generationId: this.id,
      raw: wireRecord<unknown>([
        ["id", this.id],
        ["provider", this.provider],
        ["choices", [choice]],
        ["usage", this.wireUsage],
      ]),
    };
  }

  private skip(reason: string): null {
    this.skipped += 1;
    this.firstSkip ??= reason;
    return null;
  }
}

// Turns snake_case keys into camelCase, recursively. Only used on response bodies, never on request content.
export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => camelizeKeys(item));
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, inner]) => [snakeToCamel(key), camelizeKeys(inner)]),
    );
  }
  return value;
}

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (match: string, letter: string) => letter.toUpperCase());
}

function mapUsage(usage: z.infer<typeof usageSchema>): ChatUsage {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.completionTokensDetails?.reasoningTokens ?? 0,
    cachedTokens: usage?.promptTokensDetails?.cachedTokens ?? 0,
    costUsd: usage?.cost ?? null,
  };
}

function normalizeError(value: z.infer<typeof errorSchema>): {
  code: string | number | null | undefined;
  message: string | null | undefined;
} {
  if (typeof value === "string") {
    return { code: undefined, message: value };
  }
  return { code: value.code, message: value.message };
}

function numericCode(code: string | number | null | undefined): number | null {
  const value = typeof code === "string" ? Number(code) : code;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorTextOf(body: string): string | undefined {
  try {
    const parsed = envelopeSchema.safeParse(camelizeKeys(JSON.parse(body)));
    if (!parsed.success || parsed.data.error === undefined || parsed.data.error === null) {
      return undefined;
    }
    return normalizeError(parsed.data.error).message ?? undefined;
  } catch {
    return undefined;
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

// A stream error code that is final: a client error other than the two that are worth retrying.
function isFinalStreamCode(code: number): boolean {
  return code >= 400 && code <= 499 && code !== 408 && code !== 429;
}

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
}

// The usage object of a streamed chunk as the wire sent it, or null when the chunk has none.
function wireUsageOf(json: unknown): unknown {
  if (typeof json === "object" && json !== null && "usage" in json) {
    return json.usage;
  }
  return null;
}

// A throwing listener never fails the request.
function deliver(onDelta: DeltaListener | undefined, delta: ChatDelta): void {
  if (onDelta === undefined) {
    return;
  }
  try {
    onDelta(delta);
  } catch {
    // Ignored: the request goes on.
  }
}

// The data payload of each server-sent event, in order. Comment lines (starting with ":") and the other fields are
// skipped, and a blank line ends an event. The bytes are decoded as they arrive, so a character split across chunks
// is decoded whole. When the body ends, an event still open counts as ended.
async function* ssePayloads(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (body === null) {
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  let data: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      rest += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      if (chunk.done) {
        // An unterminated last line and an event still open both end here.
        lines.push(rest, "");
        rest = "";
      }
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line === "") {
          if (data.length > 0) {
            yield data.join("\n");
            data = [];
          }
        } else if (line.startsWith("data:")) {
          data.push(line.slice("data:".length).replace(/^ /, ""));
        }
      }
      if (chunk.done) {
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// Retry-After is either a number of seconds or an HTTP date. Returns undefined when absent or unusable.
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null || value.trim() === "") {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const at = Date.parse(value);
  if (Number.isNaN(at)) {
    return undefined;
  }
  return Math.max(0, at - now);
}

function backoffMs(retry: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_CAP_MS);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function abortedError(): Error {
  const error = new Error("OpenRouter request aborted");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
