import { z } from "zod";
import {
  abortedError,
  backoffMs,
  camelizeKeys,
  defaultSleep,
  deliver,
  errorMessage,
  isFinalStreamCode,
  isRetryableStatus,
  parseRetryAfter,
  ssePayloads,
  wireRecord,
  wireUsageOf,
  type DeltaListener,
} from "../chat/transport.js";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall, ToolSpec } from "../chat/types.js";

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const REDACTED = "[redacted]";

// Finish reasons that mean the turn failed rather than ended, and are worth another attempt.
const RETRYABLE_FINISH_REASONS = new Set(["insufficient_system_resource", "aborted"]);

export interface DeepSeekClientOptions {
  apiKey: string;
  requestTimeoutMs: number;
  // Retries after the first attempt, for network errors, 408, 429, 5xx and retryable error bodies.
  httpRetries: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

// A failure the client does not retry, or whose retries ran out. The message never contains the API key.
export class DeepSeekError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "DeepSeekError";
    this.status = status;
  }
}

type AttemptOutcome =
  | { kind: "done"; result: ChatResult }
  | { kind: "retry"; reason: string; retryAfterMs: number | undefined; status: number | null };

const errorDetailSchema = z.looseObject({
  code: z.union([z.number(), z.string()]).nullish(),
  message: z.string().nullish(),
});
const errorSchema = z.union([z.string(), errorDetailSchema]);

const usageSchema = z
  .looseObject({
    promptTokens: z.number().nullish(),
    completionTokens: z.number().nullish(),
    promptCacheHitTokens: z.number().nullish(),
    promptTokensDetails: z.looseObject({ cachedTokens: z.number().nullish() }).nullish(),
    completionTokensDetails: z.looseObject({ reasoningTokens: z.number().nullish() }).nullish(),
  })
  .nullish();

// One tool call in the OpenAI shape both this API and its streams use. A streamed call is a fragment: its index says
// which call it belongs to, its id and name arrive once, and its arguments text is split across chunks.
const toolCallSchema = z.looseObject({
  index: z.number().nullish(),
  id: z.string().nullish(),
  function: z
    .looseObject({
      name: z.string().nullish(),
      arguments: z.string().nullish(),
    })
    .nullish(),
});

const choiceSchema = z.looseObject({
  message: z
    .looseObject({
      content: z.string().nullish(),
      reasoningContent: z.string().nullish(),
      toolCalls: z.array(toolCallSchema).nullish(),
    })
    .nullish(),
  finishReason: z.string().nullish(),
});

const envelopeSchema = z.looseObject({
  id: z.string().nullish(),
  error: errorSchema.nullish(),
  choices: z.array(choiceSchema).nullish(),
  usage: usageSchema,
});

// One streamed chunk. Everything is optional: the usage chunk has no choices, and a chunk may carry only an error.
const streamChoiceSchema = z.looseObject({
  delta: z
    .looseObject({
      content: z.string().nullish(),
      reasoningContent: z.string().nullish(),
      toolCalls: z.array(toolCallSchema).nullish(),
    })
    .nullish(),
  finishReason: z.string().nullish(),
});

const streamChunkSchema = z.looseObject({
  id: z.string().nullish(),
  error: errorSchema.nullish(),
  choices: z.array(streamChoiceSchema).nullish(),
  usage: usageSchema,
});

// The reasoning_effort values the DeepSeek API accepts. The harness's richer scale is folded onto it.
function wireReasoningEffort(effort: string): "max" | "high" | "low" | "none" {
  switch (effort) {
    case "max":
      return "max";
    case "xhigh":
    case "high":
    case "medium":
      return "high";
    case "low":
    case "minimal":
      return "low";
    case "none":
      return "none";
    default:
      throw new Error(`unknown reasoning effort "${effort}"`);
  }
}

// Builds the chat-completions body. Temperature is omitted when null; stream and its usage option are sent only when
// requested. A message's reasoning is sent back as reasoning_content only while tools are offered, which is the
// thinking-mode rule with tool calls; tools and the tool-call history are sent in the OpenAI shape.
export function buildChatBody(req: ChatRequest): Record<string, unknown> {
  const toolsOn = req.tools.length > 0;
  const messages = req.messages.map((message) => wireMessage(message, toolsOn));
  const pairs: [string, unknown][] = [
    ["model", req.model],
    ["messages", messages],
    ["max_tokens", req.maxOutputTokens],
    ["reasoning_effort", wireReasoningEffort(req.reasoningEffort)],
  ];
  if (req.temperature !== null) {
    pairs.push(["temperature", req.temperature]);
  }
  if (req.stream) {
    pairs.push(["stream", true]);
    pairs.push(["stream_options", wireRecord([["include_usage", true]])]);
  }
  if (toolsOn) {
    pairs.push(["tools", req.tools.map((spec) => wireToolSpec(spec))]);
  }
  return wireRecord<unknown>(pairs);
}

// One history message in the shape the API takes. An assistant message carries its tool calls, with null content when
// the call was all it said; a tool message carries the result of one call. Without tools, reasoning_content is never
// sent, because the API rejects input that carries it.
function wireMessage(message: ChatMessage, toolsOn: boolean): Record<string, unknown> {
  if (message.role === "tool") {
    return wireRecord<unknown>([
      ["role", "tool"],
      ["tool_call_id", message.toolCallId ?? ""],
      ["content", message.content],
    ]);
  }
  if (message.role !== "assistant") {
    return wireRecord<unknown>([
      ["role", message.role],
      ["content", message.content],
    ]);
  }
  const calls = message.toolCalls ?? [];
  const pairs: [string, unknown][] = [
    ["role", "assistant"],
    ["content", message.content === "" && calls.length > 0 ? null : message.content],
  ];
  if (toolsOn && message.reasoning !== undefined) {
    pairs.push(["reasoning_content", message.reasoning]);
  }
  if (calls.length > 0) {
    pairs.push(["tool_calls", calls.map((call) => wireToolCall(call))]);
  }
  return wireRecord(pairs);
}

function wireToolCall(call: ToolCall): Record<string, unknown> {
  const fn = wireRecord<unknown>([
    ["name", call.name],
    ["arguments", call.arguments],
  ]);
  return wireRecord<unknown>([
    ["id", call.id],
    ["type", "function"],
    ["function", fn],
  ]);
}

function wireToolSpec(spec: ToolSpec): Record<string, unknown> {
  const fn = wireRecord<unknown>([
    ["name", spec.name],
    ["description", spec.description],
    ["parameters", spec.parameters],
  ]);
  return wireRecord<unknown>([
    ["type", "function"],
    ["function", fn],
  ]);
}

// The complete tool calls of a message, in the provider-neutral shape. Arguments are already JSON text on the wire.
function toolCallsOf(calls: readonly z.infer<typeof toolCallSchema>[] | null | undefined): ToolCall[] {
  if (calls === undefined || calls === null) {
    return [];
  }
  const toolCalls: ToolCall[] = [];
  for (const call of calls) {
    toolCalls.push({
      id: call.id ?? "",
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? "",
    });
  }
  return toolCalls;
}

// DeepSeek chat-completions over Node's global fetch. Implements ChatModel.
export class DeepSeekClient implements ChatModel {
  readonly id = "deepseek";
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;
  private readonly httpRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: DeepSeekClientOptions) {
    if (options.apiKey === "") {
      throw new Error("the DeepSeek API key is empty");
    }
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.httpRetries = options.httpRetries;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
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
        throw new DeepSeekError(`${outcome.reason}; gave up after ${String(retry)} retries`, outcome.status);
      }
      await this.sleep(outcome.retryAfterMs ?? backoffMs(retry));
      if (signal?.aborted === true) {
        throw abortedError("DeepSeek");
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
      response = await this.fetchFn(DEEPSEEK_URL, {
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
      const message = `DeepSeek returned HTTP ${String(response.status)}: ${this.scrub(detail)}`;
      if (isRetryableStatus(response.status)) {
        return {
          kind: "retry",
          reason: message,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
          status: response.status,
        };
      }
      throw new DeepSeekError(message, response.status);
    }
    return this.parseSuccess(text);
  }

  // A failure to reach the API or to read its reply. An abort by the caller is final; anything else is retried.
  private networkFailure(error: unknown, signal: AbortSignal | undefined): AttemptOutcome {
    if (signal?.aborted === true) {
      throw abortedError("DeepSeek");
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
        reason: "DeepSeek returned a body that is not JSON",
        retryAfterMs: undefined,
        status: 200,
      };
    }
    const parsed = envelopeSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      throw new DeepSeekError("DeepSeek returned an unexpected response shape", 200);
    }
    const envelope = parsed.data;
    const errorValue = envelope.error;
    if (errorValue !== undefined && errorValue !== null) {
      const detail = normalizeError(errorValue);
      const code = numericCode(detail.code);
      const message = `DeepSeek error ${String(code ?? "")}: ${this.scrub(detail.message ?? "unknown error")}`;
      if (code !== null && (code === 429 || code >= 500)) {
        return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
      }
      throw new DeepSeekError(message, code);
    }
    const firstChoice = envelope.choices?.[0];
    if (firstChoice === undefined) {
      throw new DeepSeekError("DeepSeek response has no choices", 200);
    }
    return {
      kind: "done",
      result: {
        content: firstChoice.message?.content ?? null,
        reasoning: firstChoice.message?.reasoningContent ?? null,
        toolCalls: toolCallsOf(firstChoice.message?.toolCalls),
        finishReason: firstChoice.finishReason ?? null,
        usage: mapUsage(envelope.usage),
        latencyMs: 0,
        provider: null,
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
      if (error instanceof DeepSeekError) {
        throw error;
      }
      return this.networkFailure(error, signal);
    }
    if (stream.finishReason === null) {
      return { kind: "retry", reason: stream.earlyEndReason(), retryAfterMs: undefined, status: null };
    }
    if (RETRYABLE_FINISH_REASONS.has(stream.finishReason)) {
      return {
        kind: "retry",
        reason: `DeepSeek stream ended with finish reason ${stream.finishReason}`,
        retryAfterMs: undefined,
        status: null,
      };
    }
    return { kind: "done", result: stream.result() };
  }

  private headers(): Record<string, string> {
    return wireRecord([
      ["Authorization", `Bearer ${this.apiKey}`],
      ["Content-Type", "application/json"],
    ]);
  }

  private scrub(text: string): string {
    return text.split(this.apiKey).join(REDACTED);
  }
}

// What a streamed reply has amounted to so far, across its chunks. The client feeds the chunks in order.
class StreamReply {
  id: string | null = null;
  finishReason: string | null = null;
  content = "";
  reasoning = "";
  // The camelized usage of the last chunk that had one, and that chunk's usage object as the wire sent it.
  usage: z.infer<typeof usageSchema> = null;
  wireUsage: unknown = null;
  // The tool calls being assembled, by their stream index: the arguments texts are concatenated and the first non-empty
  // id and name are kept.
  private readonly callFragments = new Map<number, { id: string; name: string; arguments: string }>();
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
    const errorValue = chunk.error;
    if (errorValue !== undefined && errorValue !== null) {
      const detail = normalizeError(errorValue);
      const code = numericCode(detail.code);
      const message = `DeepSeek error ${String(code ?? "")}: ${scrub(detail.message ?? "unknown error")}`;
      if (code !== null && isFinalStreamCode(code)) {
        throw new DeepSeekError(message, code);
      }
      return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
    }

    this.id = chunk.id ?? this.id;
    this.finishReason = choice?.finishReason ?? this.finishReason;
    if (chunk.usage !== undefined && chunk.usage !== null) {
      this.usage = chunk.usage;
      this.wireUsage = wireUsageOf(json);
    }
    const content = choice?.delta?.content ?? "";
    const reasoning = choice?.delta?.reasoningContent ?? "";
    let toolCallChars = 0;
    for (const fragment of choice?.delta?.toolCalls ?? []) {
      toolCallChars += this.acceptToolFragment(fragment);
    }
    if (content !== "" || reasoning !== "" || toolCallChars > 0) {
      this.content += content;
      this.reasoning += reasoning;
      deliver(onDelta, { httpAttempt, reasoning, content, ...(toolCallChars > 0 ? { toolCallChars } : {}) });
    }
    return null;
  }

  // Applies one streamed fragment to its call. The arguments text is concatenated; the id and name are taken from the
  // first fragment that has one. Returns the characters the fragment adds to the call's name and arguments, which are the
  // characters the call ends with: the name counts only in the fragment that takes it.
  private acceptToolFragment(fragment: z.infer<typeof toolCallSchema>): number {
    const index = fragment.index ?? 0;
    const current = this.callFragments.get(index) ?? { id: "", name: "", arguments: "" };
    const id = current.id === "" ? fragment.id ?? "" : current.id;
    const name = current.name === "" ? fragment.function?.name ?? "" : current.name;
    const argumentsText = fragment.function?.arguments ?? "";
    this.callFragments.set(index, {
      id,
      name,
      arguments: current.arguments + argumentsText,
    });
    return (current.name === "" ? name.length : 0) + argumentsText.length;
  }

  // The assembled calls, in their stream order.
  private toolCalls(): ToolCall[] {
    return [...this.callFragments.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, call]) => call);
  }

  earlyEndReason(): string {
    if (this.skipped === 0) {
      return "stream ended early";
    }
    const first = this.firstSkip ?? "an unreadable payload";
    return `stream ended early after skipping ${String(this.skipped)} unreadable payload(s), the first being ${first}`;
  }

  // The reply as a plain response would have assembled it: the concatenated text (null when none arrived), the last
  // finish reason and usage, the assembled tool calls and the raw object in the non-streaming shape.
  result(): ChatResult {
    const content = this.content === "" ? null : this.content;
    const reasoning = this.reasoning === "" ? null : this.reasoning;
    const toolCalls = this.toolCalls();
    const messagePairs: [string, unknown][] = [
      ["content", content],
      ["reasoning_content", reasoning],
    ];
    if (toolCalls.length > 0) {
      messagePairs.push(["tool_calls", toolCalls.map((call) => wireToolCall(call))]);
    }
    const message = wireRecord<unknown>(messagePairs);
    const choice = wireRecord<unknown>([
      ["message", message],
      ["finish_reason", this.finishReason],
    ]);
    return {
      content,
      reasoning,
      toolCalls,
      finishReason: this.finishReason,
      usage: mapUsage(this.usage),
      latencyMs: 0,
      provider: null,
      generationId: this.id,
      raw: wireRecord<unknown>([
        ["id", this.id],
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

function mapUsage(usage: z.infer<typeof usageSchema>): ChatUsage {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.completionTokensDetails?.reasoningTokens ?? 0,
    cachedTokens: usage?.promptCacheHitTokens ?? usage?.promptTokensDetails?.cachedTokens ?? 0,
    costUsd: null,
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

function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");
}
