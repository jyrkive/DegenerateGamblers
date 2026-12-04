import { describe, expect, it } from "vitest";
import {
  type AttemptOutcome,
  ChatApiError,
  completeWithRetries,
  keyScrubber,
  ndjsonLines,
  parseRetryAfter,
} from "./transport.js";
import type { ChatResult } from "./types.js";

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores absent or unusable values", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT"))).toBe(60_000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    expect(parseRetryAfter("soon, maybe")).toBeUndefined();
  });
});

// A newline-delimited body whose bytes arrive in pieces of chunkSize bytes, so a piece can split a line or a character.
function ndjsonBody(text: string, chunkSize = Number.MAX_SAFE_INTEGER): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

async function linesOf(body: ReadableStream<Uint8Array> | null): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of ndjsonLines(body)) {
    lines.push(line);
  }
  return lines;
}

describe("ndjsonLines", () => {
  it("yields each line whole when the bytes are split at any point, a multibyte character included", async () => {
    const text = '{"message":{"content":"a\u{1F642}b"}}\n{"message":{"content":"c"}}\n';
    for (const chunkSize of [1, 2, 3, 7, 64]) {
      expect(await linesOf(ndjsonBody(text, chunkSize))).toEqual([
        '{"message":{"content":"a\u{1F642}b"}}',
        '{"message":{"content":"c"}}',
      ]);
    }
  });

  it("drops a trailing carriage return and skips blank and whitespace-only lines", async () => {
    expect(await linesOf(ndjsonBody("first\r\n\r\n   \n\t\nsecond\n"))).toEqual(["first", "second"]);
  });

  it("yields an unterminated last line when the body ends", async () => {
    expect(await linesOf(ndjsonBody("a\nb"))).toEqual(["a", "b"]);
    expect(await linesOf(ndjsonBody("only"))).toEqual(["only"]);
  });

  it("yields nothing for a null body", async () => {
    expect(await linesOf(null)).toEqual([]);
  });
});

describe("keyScrubber", () => {
  it("replaces every occurrence of the key", () => {
    const scrub = keyScrubber("sk-test-key");
    expect(scrub("a sk-test-key and sk-test-key again")).toBe("a [redacted] and [redacted] again");
    expect(scrub("nothing to hide")).toBe("nothing to hide");
  });

  it("leaves the text as it is when the key is empty", () => {
    expect(keyScrubber("")("unchanged text")).toBe("unchanged text");
  });
});

const USAGE = { promptTokens: 1, completionTokens: 1, reasoningTokens: 0, cachedTokens: 0, costUsd: null };

const RESULT: ChatResult = {
  content: "hi",
  reasoning: null,
  toolCalls: [],
  finishReason: "stop",
  usage: USAGE,
  latencyMs: 0,
  provider: null,
  generationId: null,
  raw: null,
};

function done(): AttemptOutcome {
  return { kind: "done", result: RESULT };
}

function retry(reason: string, retryAfterMs?: number, status: number | null = 503): AttemptOutcome {
  return { kind: "retry", reason, retryAfterMs, status };
}

// Answers each attempt with the next scripted outcome, and records the 1-based attempt numbers it was asked for.
function scriptedAttempts(outcomes: AttemptOutcome[]): {
  attempt: (httpAttempt: number) => Promise<AttemptOutcome>;
  asked: number[];
} {
  const asked: number[] = [];
  const attempt = (httpAttempt: number): Promise<AttemptOutcome> => {
    asked.push(httpAttempt);
    const next = outcomes.shift();
    return next === undefined ? Promise.reject(new Error("no scripted attempt left")) : Promise.resolve(next);
  };
  return { attempt, asked };
}

// A sleep that returns at once and records each delay it was asked for.
function recordingSleep(): { sleep: (ms: number) => Promise<void>; slept: number[] } {
  const slept: number[] = [];
  const sleep = (ms: number): Promise<void> => {
    slept.push(ms);
    return Promise.resolve();
  };
  return { sleep, slept };
}

describe("completeWithRetries", () => {
  it("returns the done result with a latency", async () => {
    const { attempt } = scriptedAttempts([done()]);
    const result = await completeWithRetries("Test", 2, recordingSleep().sleep, undefined, attempt);
    expect(result.content).toBe("hi");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("sleeps the backoff between attempts when the failure has no Retry-After", async () => {
    const { attempt, asked } = scriptedAttempts([retry("HTTP 503"), retry("HTTP 503"), done()]);
    const { sleep, slept } = recordingSleep();
    await completeWithRetries("Test", 2, sleep, undefined, attempt);
    expect(asked).toEqual([1, 2, 3]);
    expect(slept).toEqual([2000, 4000]);
  });

  it("sleeps the Retry-After delay when the failure gives one", async () => {
    const { attempt } = scriptedAttempts([retry("HTTP 429", 1500, 429), done()]);
    const { sleep, slept } = recordingSleep();
    await completeWithRetries("Test", 2, sleep, undefined, attempt);
    expect(slept).toEqual([1500]);
  });

  it("throws a ChatApiError with the status once the retries run out", async () => {
    const { attempt, asked } = scriptedAttempts([retry("HTTP 503"), retry("HTTP 503"), retry("HTTP 503")]);
    const error = await completeWithRetries("Test", 2, recordingSleep().sleep, undefined, attempt).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ChatApiError);
    expect((error as ChatApiError).status).toBe(503);
    expect((error as ChatApiError).message).toBe("HTTP 503; gave up after 2 retries");
    expect(asked).toEqual([1, 2, 3]);
  });

  it("makes no retry when httpRetries is zero", async () => {
    const { attempt, asked } = scriptedAttempts([retry("HTTP 500", undefined, 500)]);
    const error = await completeWithRetries("Test", 0, recordingSleep().sleep, undefined, attempt).catch(
      (caught: unknown) => caught,
    );
    expect((error as ChatApiError).message).toBe("HTTP 500; gave up after 0 retries");
    expect((error as ChatApiError).status).toBe(500);
    expect(asked).toEqual([1]);
  });

  it("throws the abort error when the caller aborts during the sleep", async () => {
    const { attempt, asked } = scriptedAttempts([retry("HTTP 503"), done()]);
    const controller = new AbortController();
    const sleep = (): Promise<void> => {
      controller.abort();
      return Promise.resolve();
    };
    const error = await completeWithRetries("Test", 2, sleep, controller.signal, attempt).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    expect((error as Error).message).toBe("Test request aborted");
    expect(asked).toEqual([1]);
  });
});
