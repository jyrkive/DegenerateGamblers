import { z } from "zod";
import {
  abortedError,
  backoffMs,
  camelizeKeys,
  defaultSleep,
  deliver,
  errorMessage,
  isRetryableStatus,
  ndjsonLines,
  parseRetryAfter,
  wireRecord,
  type DeltaListener,
} from "../chat/transport.js";
import type { ChatMessage, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall, ToolSpec } from "../chat/types.js";

const OLLAMA_URL = "https://ollama.com/api/chat";
const OLLAMA_SHOW_URL = "https://ollama.com/api/show";
// The /api/show lookup is best-effort: a short timeout keeps a slow one from holding up the chat request.
const SHOW_TIMEOUT_MS = 30_000;
const REDACTED = "[redacted]";

// A value of the request's think field: a boolean for a model that only takes one, or a level name.
export type OllamaThink = boolean | string;

// The think values a model advertises. An empty list means the model does not think.
export interface ThinkingCapability {
  readonly values: readonly OllamaThink[];
}

export interface OllamaClientOptions {
  apiKey: string;
  requestTimeoutMs: number;
  // Retries after the first attempt, for network errors, 408, 429, 5xx and mid-stream failures.
  httpRetries: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  // The model's thinking capability, for a test or an endpoint other than /api/show. A rejection means unknown.
  resolveThinking?: (model: string) => Promise<ThinkingCapability | null>;
}

// A failure the client does not retry, or whose retries ran out. The message never contains the API key.
export class OllamaError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "OllamaError";
    this.status = status;
  }
}

type AttemptOutcome =
  | { kind: "done"; result: ChatResult }
  | { kind: "retry"; reason: string; retryAfterMs: number | undefined; status: number | null };

const errorSchema = z.union([z.string(), z.looseObject({ message: z.string().nullish() })]);

// One tool call of a reply. The native API sends its arguments as an object; a call that reaches a ToolCall is
// normalized to the JSON text the provider-neutral type carries.
const toolCallSchema = z.looseObject({
  id: z.string().nullish(),
  function: z
    .looseObject({
      name: z.string().nullish(),
      arguments: z.unknown(),
    })
    .nullish(),
});

// One reply, plain or streamed: the stream's lines are the same object with done false until the last one. Everything
// is optional, so a line that is missing the field being read is not a shape failure.
const envelopeSchema = z.looseObject({
  model: z.string().nullish(),
  message: z
    .looseObject({
      role: z.string().nullish(),
      content: z.string().nullish(),
      thinking: z.string().nullish(),
      toolCalls: z.array(toolCallSchema).nullish(),
    })
    .nullish(),
  done: z.boolean().nullish(),
  doneReason: z.string().nullish(),
  promptEvalCount: z.number().nullish(),
  promptEvalCachedCount: z.number().nullish(),
  evalCount: z.number().nullish(),
  error: errorSchema.nullish(),
});

// The parts of /api/show the client reads: the model's capabilities and, for a model that thinks, the think values it
// takes.
const showSchema = z.looseObject({
  capabilities: z.array(z.string()).nullish(),
  thinking: z
    .looseObject({
      values: z.array(z.union([z.boolean(), z.string()])).nullish(),
    })
    .nullish(),
});

// The think value a model accepts, chosen from what /api/show says about it. A model that advertises a level takes it
// as it is, so a rich scale receives medium and xhigh unchanged; a boolean-only model receives true. A model without
// the thinking capability gets no think field at all (undefined), because sending one might be an error. An unknown
// capability keeps the old fold onto Ollama's three string levels.
export function wireThinking(effort: string, capability: ThinkingCapability | null): OllamaThink | undefined {
  const folded = foldThinking(effort);
  if (capability === null) {
    return folded;
  }
  const values = capability.values;
  if (values.length === 0) {
    return undefined;
  }
  if (effort === "none") {
    return false;
  }
  if (values.includes(effort)) {
    return effort;
  }
  if (values.includes(folded)) {
    return folded;
  }
  if (values.includes(true)) {
    return true;
  }
  return folded;
}

// The harness's richer reasoning scale folded onto Ollama's string levels. Used when the model's capability is unknown
// or does not advertise the requested level; a model that does not advertise a level falls back to its own default.
function foldThinking(effort: string): false | "max" | "high" | "low" {
  switch (effort) {
    case "max":
    case "xhigh":
      return "max";
    case "high":
    case "medium":
      return "high";
    case "low":
    case "minimal":
      return "low";
    case "none":
      return false;
    default:
      throw new Error(`unknown reasoning effort "${effort}"`);
  }
}

// Builds the native /api/chat body. stream is always sent, because Ollama's default is true and a plain request must
// say false. think is sent only when the model's capability gave a value, and a false value is still sent. Temperature
// sits inside options and is omitted when null. A message's thinking and tool calls reach the wire in the native
// shape; providerRouting is not an Ollama field.
export function buildChatBody(req: ChatRequest, think: OllamaThink | undefined): Record<string, unknown> {
  const messages = req.messages.map((message) => wireMessage(message));
  const options: [string, unknown][] = [["num_predict", req.maxOutputTokens]];
  if (req.temperature !== null) {
    options.push(["temperature", req.temperature]);
  }
  const pairs: [string, unknown][] = [
    ["model", req.model],
    ["messages", messages],
    ["stream", req.stream],
  ];
  if (think !== undefined) {
    pairs.push(["think", think]);
  }
  pairs.push(["options", wireRecord(options)]);
  if (req.tools.length > 0) {
    pairs.push(["tools", req.tools.map((spec) => wireToolSpec(spec))]);
  }
  return wireRecord<unknown>(pairs);
}

// One history message in the native shape. An assistant message carries the thinking it did and the tool calls it
// asked for; a tool message carries its result under the tool's name and, when there is one, the call's id.
function wireMessage(message: ChatMessage): Record<string, unknown> {
  const pairs: [string, unknown][] = [
    ["role", message.role],
    ["content", message.content],
  ];
  if (message.role === "assistant") {
    if (message.reasoning !== undefined) {
      pairs.push(["thinking", message.reasoning]);
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      pairs.push(["tool_calls", message.toolCalls.map((call) => wireToolCall(call))]);
    }
  }
  if (message.role === "tool") {
    pairs.push(["tool_name", message.toolName ?? ""]);
    if (message.toolCallId !== undefined && message.toolCallId !== "") {
      pairs.push(["tool_call_id", message.toolCallId]);
    }
  }
  return wireRecord(pairs);
}

// The native API takes the arguments as an object, not as the JSON text a ToolCall carries.
function wireToolCall(call: ToolCall): Record<string, unknown> {
  const pairs: [string, unknown][] = [];
  if (call.id !== "") {
    pairs.push(["id", call.id]);
  }
  const fn = wireRecord<unknown>([
    ["name", call.name],
    ["arguments", argumentsObject(call.arguments)],
  ]);
  pairs.push(["function", fn]);
  return wireRecord(pairs);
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

// The arguments of a call as the object the native API takes. Text that is not a JSON object becomes an empty one.
function argumentsObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

// The arguments of a call as the JSON text a ToolCall carries. The native API sends an object; text is kept as it is.
function argumentsText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "{}";
  }
  return JSON.stringify(value);
}

// The tool calls of a reply line, in the provider-neutral shape. A call without a name is skipped.
function toolCallsOf(calls: readonly z.infer<typeof toolCallSchema>[] | null | undefined): ToolCall[] {
  if (calls === undefined || calls === null) {
    return [];
  }
  const toolCalls: ToolCall[] = [];
  for (const call of calls) {
    const name = call.function?.name;
    if (name === undefined || name === null || name === "") {
      continue;
    }
    toolCalls.push({ id: call.id ?? "", name, arguments: argumentsText(call.function?.arguments) });
  }
  return toolCalls;
}

// Ollama Cloud's native /api/chat over Node's global fetch. Implements ChatModel.
export class OllamaClient implements ChatModel {
  readonly id = "ollama";
  private readonly apiKey: string;
  private readonly requestTimeoutMs: number;
  private readonly httpRetries: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly resolveThinking: (model: string) => Promise<ThinkingCapability | null>;
  // One capability lookup per model per client, its promise cached so concurrent requests share it. A failed lookup
  // is cached as null too: the model's capability is then unknown and the old fold applies.
  private readonly thinkingCapabilities = new Map<string, Promise<ThinkingCapability | null>>();

  constructor(options: OllamaClientOptions) {
    if (options.apiKey === "") {
      throw new Error("the Ollama API key is empty");
    }
    this.apiKey = options.apiKey;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.httpRetries = options.httpRetries;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.resolveThinking =
      options.resolveThinking ?? ((model: string): Promise<ThinkingCapability | null> => this.showThinking(model));
  }

  async complete(req: ChatRequest, signal?: AbortSignal, onDelta?: DeltaListener): Promise<ChatResult> {
    const capability = await this.capabilityFor(req.model);
    const started = performance.now();
    const body = JSON.stringify(buildChatBody(req, wireThinking(req.reasoningEffort, capability)));
    for (let retry = 0; ; retry += 1) {
      const outcome = await this.attempt(body, req.stream, signal, retry + 1, onDelta);
      if (outcome.kind === "done") {
        return { ...outcome.result, latencyMs: performance.now() - started };
      }
      if (retry >= this.httpRetries) {
        throw new OllamaError(`${outcome.reason}; gave up after ${String(retry)} retries`, outcome.status);
      }
      await this.sleep(outcome.retryAfterMs ?? backoffMs(retry));
      if (signal?.aborted === true) {
        throw abortedError("Ollama");
      }
    }
  }

  // The model's thinking capability, looked up at most once per model. A rejecting resolver is caught and means the
  // capability is unknown (null).
  private capabilityFor(model: string): Promise<ThinkingCapability | null> {
    const cached = this.thinkingCapabilities.get(model);
    if (cached !== undefined) {
      return cached;
    }
    const pending = Promise.resolve()
      .then(() => this.resolveThinking(model))
      .catch((): null => null);
    this.thinkingCapabilities.set(model, pending);
    return pending;
  }

  // The model's thinking capability from /api/show, with no retries. Every failure (an unknown model, a network error,
  // a timeout, a non-2xx status, an unreadable body or an unexpected shape) means the capability is unknown: null.
  // This never throws, and the response body is never surfaced.
  private async showThinking(model: string): Promise<ThinkingCapability | null> {
    try {
      const response = await this.fetchFn(OLLAMA_SHOW_URL, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(SHOW_TIMEOUT_MS),
      });
      if (!response.ok) {
        return null;
      }
      const parsed = showSchema.safeParse(JSON.parse(await response.text()));
      if (!parsed.success) {
        return null;
      }
      const capabilities = parsed.data.capabilities;
      if (capabilities !== undefined && capabilities !== null && !capabilities.includes("thinking")) {
        return { values: [] };
      }
      const values = parsed.data.thinking?.values;
      if (values !== undefined && values !== null) {
        return { values };
      }
      return null;
    } catch {
      return null;
    }
  }

  // One HTTP attempt. httpAttempt is 1-based and is passed to the deltas, so a listener can drop a failed attempt.
  private async attempt(
    body: string,
    stream: boolean,
    signal: AbortSignal | undefined,
    httpAttempt: number,
    onDelta: DeltaListener | undefined,
  ): Promise<AttemptOutcome> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let response: Response;
    try {
      response = await this.fetchFn(OLLAMA_URL, {
        method: "POST",
        headers: this.headers(),
        body,
        signal: combined,
      });
    } catch (error: unknown) {
      return this.networkFailure(error, signal);
    }

    if (response.ok && stream) {
      return this.readStream(response, httpAttempt, signal, onDelta);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error: unknown) {
      return this.networkFailure(error, signal);
    }

    if (!response.ok) {
      const detail = errorDetailOf(text) ?? response.statusText;
      const message = `Ollama returned HTTP ${String(response.status)}: ${this.scrub(detail)}`;
      if (isRetryableStatus(response.status)) {
        return {
          kind: "retry",
          reason: message,
          retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
          status: response.status,
        };
      }
      throw new OllamaError(message, response.status);
    }
    return this.parseSuccess(text);
  }

  // A failure to reach the API or to read its reply. An abort by the caller is final; anything else is retried.
  private networkFailure(error: unknown, signal: AbortSignal | undefined): AttemptOutcome {
    if (signal?.aborted === true) {
      throw abortedError("Ollama");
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
        reason: "Ollama returned a body that is not JSON",
        retryAfterMs: undefined,
        status: 200,
      };
    }
    const parsed = envelopeSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      throw new OllamaError("Ollama returned an unexpected response shape", 200);
    }
    const envelope = parsed.data;
    const errorValue = envelope.error;
    if (errorValue !== undefined && errorValue !== null) {
      // A 200 reply carrying an error has no status code to judge it by, so it is final.
      throw new OllamaError(`Ollama error: ${this.scrub(errorTextOf(errorValue))}`, 200);
    }
    const message = envelope.message;
    if (message === undefined || message === null) {
      throw new OllamaError("Ollama response has no message", 200);
    }
    return {
      kind: "done",
      result: {
        content: message.content ?? null,
        reasoning: message.thinking ?? null,
        toolCalls: toolCallsOf(message.toolCalls),
        finishReason: envelope.doneReason ?? null,
        usage: mapUsage(envelope.promptEvalCount, envelope.evalCount, envelope.promptEvalCachedCount),
        latencyMs: 0,
        provider: null,
        generationId: null,
        raw: json,
      },
    };
  }

  // Reads a newline-delimited body to its done line. A line that fails is skipped, counted and named if the stream then
  // ends without a result; an error line and an early end are retried, as the rules of §5.11 say.
  private async readStream(
    response: Response,
    httpAttempt: number,
    signal: AbortSignal | undefined,
    onDelta: DeltaListener | undefined,
  ): Promise<AttemptOutcome> {
    const stream = new StreamReply();
    const scrub = (text: string): string => this.scrub(text);
    try {
      for await (const line of ndjsonLines(response.body)) {
        const failure = stream.accept(line, httpAttempt, onDelta, scrub);
        if (failure !== null) {
          return failure;
        }
        if (stream.done) {
          break;
        }
      }
    } catch (error: unknown) {
      // The client's own errors are thrown as they are; a read that failed is a network failure.
      if (error instanceof OllamaError) {
        throw error;
      }
      return this.networkFailure(error, signal);
    }
    if (!stream.done) {
      if (signal?.aborted === true) {
        throw abortedError("Ollama");
      }
      return { kind: "retry", reason: stream.earlyEndReason(), retryAfterMs: undefined, status: null };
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

// What a streamed reply has amounted to so far, across its lines. The client feeds the lines in order.
class StreamReply {
  model: string | null = null;
  done = false;
  doneReason: string | null = null;
  content = "";
  reasoning = "";
  // The tool calls the reply has asked for. A line carries a complete call, so a call with an id already seen replaces
  // it and a call with a new id is appended.
  toolCalls: ToolCall[] = [];
  // The usage counts, which only the done line reports.
  promptEvalCount: number | null = null;
  promptEvalCachedCount: number | null = null;
  evalCount: number | null = null;
  // Lines that could not be read: how many, and the reason of the first. The reason is named if the stream then ends
  // without a result.
  private skipped = 0;
  private firstSkip: string | null = null;

  // Applies one line. Returns a retry outcome when the line carries an error, null otherwise.
  accept(
    line: string,
    httpAttempt: number,
    onDelta: DeltaListener | undefined,
    scrub: (text: string) => string,
  ): AttemptOutcome | null {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return this.skip("a payload that is not JSON");
    }
    const parsed = envelopeSchema.safeParse(camelizeKeys(json));
    if (!parsed.success) {
      return this.skip("a payload of an unexpected shape");
    }
    const chunk = parsed.data;
    const errorValue = chunk.error;
    if (errorValue !== undefined && errorValue !== null) {
      return { kind: "retry", reason: `Ollama error: ${scrub(errorTextOf(errorValue))}`, retryAfterMs: undefined, status: null };
    }

    this.model = chunk.model ?? this.model;
    if (chunk.done === true) {
      this.done = true;
      this.doneReason = chunk.doneReason ?? this.doneReason;
      this.promptEvalCount = chunk.promptEvalCount ?? this.promptEvalCount;
      this.promptEvalCachedCount = chunk.promptEvalCachedCount ?? this.promptEvalCachedCount;
      this.evalCount = chunk.evalCount ?? this.evalCount;
    }
    const content = chunk.message?.content ?? "";
    const reasoning = chunk.message?.thinking ?? "";
    if (content !== "" || reasoning !== "") {
      this.content += content;
      this.reasoning += reasoning;
      deliver(onDelta, { httpAttempt, reasoning, content });
    }
    this.mergeToolCalls(toolCallsOf(chunk.message?.toolCalls));
    return null;
  }

  // A call whose id is already known replaces that call; any other call is appended.
  private mergeToolCalls(calls: readonly ToolCall[]): void {
    for (const call of calls) {
      const index = this.toolCalls.findIndex((existing) => existing.id === call.id);
      if (index >= 0) {
        this.toolCalls[index] = call;
      } else {
        this.toolCalls.push(call);
      }
    }
  }

  earlyEndReason(): string {
    if (this.skipped === 0) {
      return "stream ended early";
    }
    const first = this.firstSkip ?? "an unreadable payload";
    return `stream ended early after skipping ${String(this.skipped)} unreadable payload(s), the first being ${first}`;
  }

  // The reply as a plain response would have assembled it: the concatenated text (null when none arrived), the done
  // reason, the tool calls and usage counts, and the raw object in the non-streaming shape.
  result(): ChatResult {
    const content = this.content === "" ? null : this.content;
    const reasoning = this.reasoning === "" ? null : this.reasoning;
    const toolCalls = [...this.toolCalls];
    const messagePairs: [string, unknown][] = [
      ["role", "assistant"],
      ["content", content],
      ["thinking", reasoning],
    ];
    if (toolCalls.length > 0) {
      messagePairs.push(["tool_calls", toolCalls.map((call) => wireToolCall(call))]);
    }
    const message = wireRecord<unknown>(messagePairs);
    return {
      content,
      reasoning,
      toolCalls,
      finishReason: this.doneReason,
      usage: mapUsage(this.promptEvalCount, this.evalCount, this.promptEvalCachedCount),
      latencyMs: 0,
      provider: null,
      generationId: null,
      raw: wireRecord<unknown>([
        ["model", this.model],
        ["message", message],
        ["done", true],
        ["done_reason", this.doneReason],
        ["prompt_eval_count", this.promptEvalCount],
        ["prompt_eval_cached_count", this.promptEvalCachedCount],
        ["eval_count", this.evalCount],
      ]),
    };
  }

  private skip(reason: string): null {
    this.skipped += 1;
    this.firstSkip ??= reason;
    return null;
  }
}

function mapUsage(
  promptEvalCount: number | null | undefined,
  evalCount: number | null | undefined,
  promptEvalCachedCount: number | null | undefined,
): ChatUsage {
  return {
    promptTokens: promptEvalCount ?? 0,
    completionTokens: evalCount ?? 0,
    reasoningTokens: 0,
    cachedTokens: promptEvalCachedCount ?? 0,
    costUsd: null,
  };
}

function errorTextOf(value: z.infer<typeof errorSchema>): string {
  if (typeof value === "string") {
    return value;
  }
  return value.message ?? "unknown error";
}

// The message of an error body, for the status line of a non-2xx reply. Undefined when the body has none.
function errorDetailOf(body: string): string | undefined {
  try {
    const parsed = envelopeSchema.safeParse(camelizeKeys(JSON.parse(body)));
    if (!parsed.success) {
      return undefined;
    }
    const errorValue = parsed.data.error;
    if (errorValue === undefined || errorValue === null) {
      return undefined;
    }
    return typeof errorValue === "string" ? errorValue : errorValue.message ?? undefined;
  } catch {
    return undefined;
  }
}
