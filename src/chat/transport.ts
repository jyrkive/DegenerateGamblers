import type { ChatDelta, ChatResult } from "./types.js";

const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 60_000;
const REDACTED = "[redacted]";

// Receives the text of each streamed chunk. Every chat client takes one.
export type DeltaListener = (delta: ChatDelta) => void;

// A failure the client does not retry, or whose retries ran out. The message never contains the API key.
export class ChatApiError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.name = "ChatApiError";
    this.status = status;
  }
}

// What one HTTP attempt came to: a result, or a failure worth another attempt.
export type AttemptOutcome =
  | { kind: "done"; result: ChatResult }
  | { kind: "retry"; reason: string; retryAfterMs: number | undefined; status: number | null };

// The options every chat client takes. httpRetries counts the retries after the first attempt.
export interface ClientOptions {
  apiKey: string;
  requestTimeoutMs: number;
  httpRetries: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

// The API's wire names are snake_case, while this code follows the camelCase naming rule. Wire objects are therefore
// built from [key, value] pairs, and response keys are camelized before they are validated.
export function wireRecord<V>(pairs: readonly (readonly [string, V])[]): Record<string, V> {
  return Object.fromEntries(pairs);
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

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

// A stream error code that is final: a client error other than the two that are worth retrying.
export function isFinalStreamCode(code: number): boolean {
  return code >= 400 && code <= 499 && code !== 408 && code !== 429;
}

// The usage object of a streamed chunk as the wire sent it, or null when the chunk has none.
export function wireUsageOf(json: unknown): unknown {
  if (typeof json === "object" && json !== null && "usage" in json) {
    return json.usage;
  }
  return null;
}

// A throwing listener never fails the request.
export function deliver(onDelta: DeltaListener | undefined, delta: ChatDelta): void {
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
export async function* ssePayloads(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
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

// Each non-empty line of a newline-delimited body, in order. A trailing "\r" is dropped and a whitespace-only line is
// skipped. The bytes are decoded as they arrive, so a character split across chunks is decoded whole. When the body
// ends, an unterminated last line still counts as a line.
export async function* ndjsonLines(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (body === null) {
    return;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      rest += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      if (chunk.done) {
        // An unterminated last line ends here.
        lines.push(rest);
        rest = "";
      }
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.trim() !== "") {
          yield line;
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

export function backoffMs(retry: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_CAP_MS);
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function abortedError(label: string): Error {
  const error = new Error(`${label} request aborted`);
  error.name = "AbortError";
  return error;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runs attempts until one is done or the retries run out. The attempt receives its 1-based HTTP attempt number. The
// latency counts from before the first attempt, and the sleep before a retry is the Retry-After delay when there is one.
export async function completeWithRetries(
  label: string,
  httpRetries: number,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal | undefined,
  attempt: (httpAttempt: number) => Promise<AttemptOutcome>,
): Promise<ChatResult> {
  const started = performance.now();
  for (let retry = 0; ; retry += 1) {
    const outcome = await attempt(retry + 1);
    if (outcome.kind === "done") {
      return { ...outcome.result, latencyMs: performance.now() - started };
    }
    if (retry >= httpRetries) {
      throw new ChatApiError(`${outcome.reason}; gave up after ${String(retry)} retries`, outcome.status);
    }
    await sleep(outcome.retryAfterMs ?? backoffMs(retry));
    if (signal?.aborted === true) {
      throw abortedError(label);
    }
  }
}

// A failure to reach the API or to read its reply. An abort by the caller is final; anything else is retried.
export function networkFailure(
  label: string,
  error: unknown,
  signal: AbortSignal | undefined,
  scrub: (text: string) => string,
): AttemptOutcome {
  if (signal?.aborted === true) {
    throw abortedError(label);
  }
  const reason = `network error: ${scrub(errorMessage(error))}`;
  return { kind: "retry", reason, retryAfterMs: undefined, status: null };
}

// Replaces every occurrence of the API key in a text. An empty key leaves the text as it is.
export function keyScrubber(apiKey: string): (text: string) => string {
  return (text: string): string => (apiKey === "" ? text : text.split(apiKey).join(REDACTED));
}

// The caller's signal combined with a timeout for one request.
export function requestSignal(timeoutMs: number, signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}
