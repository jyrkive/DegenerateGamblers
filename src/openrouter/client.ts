import { z } from "zod";
import type { ChatModel, ChatRequest, ChatResult, ChatUsage } from "./types.js";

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

// Builds the chat-completions body. Temperature is omitted when null; response_format is omitted without a schema.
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

  async complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
    const started = performance.now();
    const body = JSON.stringify(buildChatBody(req));
    for (let retry = 0; ; retry += 1) {
      const outcome = await this.attempt(body, signal);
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

  private async attempt(body: string, signal: AbortSignal | undefined): Promise<AttemptOutcome> {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(OPENROUTER_URL, {
        method: "POST",
        headers: this.headers(),
        body,
        signal: combined,
      });
      text = await response.text();
    } catch (error: unknown) {
      if (signal?.aborted === true) {
        throw abortedError();
      }
      const reason = `network error: ${this.scrub(errorMessage(error))}`;
      return { kind: "retry", reason, retryAfterMs: undefined, status: null };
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

function backoffMs(retry: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_CAP_MS);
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
