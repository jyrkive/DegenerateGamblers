import { z } from "zod";
import {
  camelizeKeys,
  ChatApiError,
  completeWithRetries,
  defaultSleep,
  deliver,
  isFinalStreamCode,
  isRetryableStatus,
  keyScrubber,
  networkFailure,
  parseRetryAfter,
  requestSignal,
  ssePayloads,
  wireRecord,
  wireUsageOf,
  type AttemptOutcome,
  type ClientOptions,
  type DeltaListener,
} from "./transport.js";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall, ToolSpec } from "./types.js";

const errorDetailSchema = z.looseObject({
  code: z.union([z.number(), z.string()]).nullish(),
  message: z.string().nullish(),
});
const errorSchema = z.union([z.string(), errorDetailSchema]);

// The usage fields the backends report. Each dialect maps the ones it reports to ChatUsage.
const usageSchema = z
  .looseObject({
    promptTokens: z.number().nullish(),
    completionTokens: z.number().nullish(),
    cost: z.number().nullish(),
    promptCacheHitTokens: z.number().nullish(),
    promptTokensDetails: z.looseObject({ cachedTokens: z.number().nullish() }).nullish(),
    completionTokensDetails: z.looseObject({ reasoningTokens: z.number().nullish() }).nullish(),
  })
  .nullish();

export type CompletionsUsage = z.infer<typeof usageSchema>;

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

// The reasoning of a message arrives under reasoning or reasoning_content, depending on the backend; the dialect picks
// which one is read.
const choiceSchema = z.looseObject({
  message: z
    .looseObject({
      content: z.string().nullish(),
      reasoning: z.string().nullish(),
      reasoningContent: z.string().nullish(),
      toolCalls: z.array(toolCallSchema).nullish(),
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
      reasoningContent: z.string().nullish(),
      toolCalls: z.array(toolCallSchema).nullish(),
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

// What differs between the OpenAI-style backends. Everything else about a chat-completions request and reply is shared.
export interface CompletionsDialect {
  // The ChatModel id, and the name the backend goes by in error messages.
  readonly id: string;
  readonly label: string;
  // The full chat-completions URL.
  readonly url: string;
  // True: an empty key is an error. False: an empty key sends no Authorization header.
  readonly requiresKey: boolean;
  extraHeaders(): Record<string, string>;
  // The request fields that carry the reasoning effort. May throw for an effort the backend does not know.
  effortFields(effort: string): [string, unknown][];
  // The request fields that depend on the request, after the effort fields.
  extraBodyFields(req: ChatRequest): [string, unknown][];
  // Whether a streamed request asks for the usage in its last chunk.
  readonly streamUsageOption: boolean;
  // The wire name of a message's reasoning, in the history, in the replies and in the raw reply.
  readonly reasoningField: "reasoning" | "reasoning_content";
  // Whether an assistant message's reasoning is sent back, given whether tools are offered.
  sendReasoning(toolsOn: boolean): boolean;
  // Whether the reply names the upstream provider that served it.
  readonly reportsProvider: boolean;
  usage(wire: CompletionsUsage): ChatUsage;
  // Streamed finish reasons that mean the turn failed rather than ended, and are worth another attempt.
  readonly retryableFinishReasons: ReadonlySet<string>;
}

// Builds the chat-completions body. Temperature is omitted when null; stream and its usage option are sent only when
// requested. A message's reasoning is sent back only where the dialect allows it, and tools and the tool-call history
// are sent in the OpenAI shape.
export function buildCompletionsBody(dialect: CompletionsDialect, req: ChatRequest): Record<string, unknown> {
  const toolsOn = req.tools.length > 0;
  const messages = req.messages.map((message) => wireMessage(message, toolsOn, dialect));
  const pairs: [string, unknown][] = [
    ["model", req.model],
    ["messages", messages],
    ["max_tokens", req.maxOutputTokens],
    ...dialect.effortFields(req.reasoningEffort),
    ...dialect.extraBodyFields(req),
  ];
  if (req.temperature !== null) {
    pairs.push(["temperature", req.temperature]);
  }
  if (req.stream) {
    pairs.push(["stream", true]);
    if (dialect.streamUsageOption) {
      pairs.push(["stream_options", wireRecord([["include_usage", true]])]);
    }
  }
  if (toolsOn) {
    pairs.push(["tools", req.tools.map((spec) => wireToolSpec(spec))]);
  }
  return wireRecord<unknown>(pairs);
}

// One history message in the shape the API takes. An assistant message carries its tool calls, with null content when
// the call was all it said; a tool message carries the result of one call. Reasoning is sent under the dialect's field
// name only where the dialect's sendReasoning allows it: without tools, DeepSeek rejects input that carries it.
function wireMessage(message: ChatMessage, toolsOn: boolean, dialect: CompletionsDialect): Record<string, unknown> {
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
  if (dialect.sendReasoning(toolsOn) && message.reasoning !== undefined) {
    pairs.push([dialect.reasoningField, message.reasoning]);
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

// Chat completions over Node's global fetch, for the backend a dialect describes. Implements ChatModel.
export class CompletionsClient implements ChatModel {
  readonly id: string;
  private readonly dialect: CompletionsDialect;
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;
  private readonly httpRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly scrub: (text: string) => string;

  constructor(dialect: CompletionsDialect, options: ClientOptions) {
    if (dialect.requiresKey && options.apiKey === "") {
      throw new Error(`the ${dialect.label} API key is empty`);
    }
    this.id = dialect.id;
    this.dialect = dialect;
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.httpRetries = options.httpRetries;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.scrub = keyScrubber(options.apiKey);
  }

  async complete(req: ChatRequest, signal?: AbortSignal, onDelta?: DeltaListener): Promise<ChatResult> {
    const body = JSON.stringify(buildCompletionsBody(this.dialect, req));
    return completeWithRetries(this.dialect.label, this.httpRetries, this.sleep, signal, (httpAttempt) =>
      this.attempt(body, signal, httpAttempt, onDelta),
    );
  }

  // One HTTP attempt. httpAttempt is 1-based and is passed to the deltas, so a listener can drop a failed attempt.
  private async attempt(
    body: string,
    signal: AbortSignal | undefined,
    httpAttempt: number,
    onDelta: DeltaListener | undefined,
  ): Promise<AttemptOutcome> {
    const label = this.dialect.label;
    let response: Response;
    try {
      response = await this.fetchFn(this.dialect.url, {
        method: "POST",
        headers: this.headers(),
        body,
        signal: requestSignal(this.requestTimeoutMs, signal),
      });
    } catch (error: unknown) {
      return networkFailure(label, error, signal, this.scrub);
    }

    if (response.ok && isEventStream(response)) {
      return this.readStream(response, httpAttempt, signal, onDelta);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error: unknown) {
      return networkFailure(label, error, signal, this.scrub);
    }

    if (!response.ok) {
      const detail = errorTextOf(text) ?? response.statusText;
      const message = `${label} returned HTTP ${String(response.status)}: ${this.scrub(detail)}`;
      if (isRetryableStatus(response.status)) {
        return {
          kind: "retry",
          reason: message,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
          status: response.status,
        };
      }
      throw new ChatApiError(message, response.status);
    }
    return this.parseSuccess(text);
  }

  private parseSuccess(text: string): AttemptOutcome {
    const label = this.dialect.label;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return {
        kind: "retry",
        reason: `${label} returned a body that is not JSON`,
        retryAfterMs: undefined,
        status: 200,
      };
    }
    const parsed = envelopeSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      throw new ChatApiError(`${label} returned an unexpected response shape`, 200);
    }
    const envelope = parsed.data;
    const firstChoice = envelope.choices?.[0];
    const errorValue = envelope.error ?? firstChoice?.error;
    if (errorValue !== undefined && errorValue !== null) {
      const detail = normalizeError(errorValue);
      const code = numericCode(detail.code);
      const message = `${label} error ${String(code ?? "")}: ${this.scrub(detail.message ?? "unknown error")}`;
      if (code !== null && (code === 429 || code >= 500)) {
        return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
      }
      throw new ChatApiError(message, code);
    }
    if (firstChoice === undefined) {
      throw new ChatApiError(`${label} response has no choices`, 200);
    }
    const reasoning =
      this.dialect.reasoningField === "reasoning" ? firstChoice.message?.reasoning : firstChoice.message?.reasoningContent;
    return {
      kind: "done",
      result: {
        content: firstChoice.message?.content ?? null,
        reasoning: reasoning ?? null,
        toolCalls: toolCallsOf(firstChoice.message?.toolCalls),
        finishReason: firstChoice.finishReason ?? null,
        usage: this.dialect.usage(envelope.usage),
        latencyMs: 0,
        provider: this.dialect.reportsProvider ? (envelope.provider ?? null) : null,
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
    const label = this.dialect.label;
    const stream = new StreamReply(this.dialect, this.scrub);
    try {
      for await (const payload of ssePayloads(response.body)) {
        if (payload.trim() === "[DONE]") {
          break;
        }
        const failure = stream.accept(payload, httpAttempt, onDelta);
        if (failure !== null) {
          return failure;
        }
      }
    } catch (error: unknown) {
      // The client's own errors are thrown as they are; a read that failed is a network failure.
      if (error instanceof ChatApiError) {
        throw error;
      }
      return networkFailure(label, error, signal, this.scrub);
    }
    if (stream.finishReason === null) {
      return { kind: "retry", reason: stream.earlyEndReason(), retryAfterMs: undefined, status: null };
    }
    if (this.dialect.retryableFinishReasons.has(stream.finishReason)) {
      return {
        kind: "retry",
        reason: `${label} stream ended with finish reason ${stream.finishReason}`,
        retryAfterMs: undefined,
        status: null,
      };
    }
    return { kind: "done", result: stream.result() };
  }

  private headers(): Record<string, string> {
    const pairs: [string, string][] = this.apiKey === "" ? [] : [["Authorization", `Bearer ${this.apiKey}`]];
    pairs.push(["Content-Type", "application/json"]);
    return wireRecord<string>([...pairs, ...Object.entries(this.dialect.extraHeaders())]);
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
  usage: CompletionsUsage = null;
  wireUsage: unknown = null;
  // The tool calls being assembled, by their stream index: the arguments texts are concatenated and the first non-empty
  // id and name are kept.
  private readonly callFragments = new Map<number, { id: string; name: string; arguments: string }>();
  // Payloads that could not be read: how many, and the reason of the first. The reason is named if the stream then
  // ends without a result.
  private skipped = 0;
  private firstSkip: string | null = null;
  private readonly dialect: CompletionsDialect;
  private readonly scrub: (text: string) => string;

  constructor(dialect: CompletionsDialect, scrub: (text: string) => string) {
    this.dialect = dialect;
    this.scrub = scrub;
  }

  // Applies one payload. Returns a retry outcome when the chunk is a mid-stream failure, null otherwise. A failure
  // that is not retryable is thrown.
  accept(payload: string, httpAttempt: number, onDelta: DeltaListener | undefined): AttemptOutcome | null {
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
      const message = `${this.dialect.label} error ${String(code ?? "")}: ${this.scrub(detail.message ?? "unknown error")}`;
      if (code !== null && isFinalStreamCode(code)) {
        throw new ChatApiError(message, code);
      }
      return { kind: "retry", reason: message, retryAfterMs: undefined, status: code };
    }

    this.id = chunk.id ?? this.id;
    this.provider = chunk.provider ?? this.provider;
    this.finishReason = choice?.finishReason ?? this.finishReason;
    if (chunk.usage !== undefined && chunk.usage !== null) {
      this.usage = chunk.usage;
      this.wireUsage = wireUsageOf(json);
    }
    const delta = choice?.delta;
    const content = delta?.content ?? "";
    const reasoning =
      (this.dialect.reasoningField === "reasoning" ? delta?.reasoning : delta?.reasoningContent) ?? "";
    let toolCallChars = 0;
    for (const fragment of delta?.toolCalls ?? []) {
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
      [this.dialect.reasoningField, reasoning],
    ];
    if (toolCalls.length > 0) {
      messagePairs.push(["tool_calls", toolCalls.map((call) => wireToolCall(call))]);
    }
    const message = wireRecord<unknown>(messagePairs);
    const choice = wireRecord<unknown>([
      ["message", message],
      ["finish_reason", this.finishReason],
    ]);
    const rawPairs: [string, unknown][] = [["id", this.id]];
    if (this.dialect.reportsProvider) {
      rawPairs.push(["provider", this.provider]);
    }
    rawPairs.push(["choices", [choice]], ["usage", this.wireUsage]);
    return {
      content,
      reasoning,
      toolCalls,
      finishReason: this.finishReason,
      usage: this.dialect.usage(this.usage),
      latencyMs: 0,
      provider: this.dialect.reportsProvider ? this.provider : null,
      generationId: this.id,
      raw: wireRecord<unknown>(rawPairs),
    };
  }

  private skip(reason: string): null {
    this.skipped += 1;
    this.firstSkip ??= reason;
    return null;
  }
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
