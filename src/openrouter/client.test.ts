import { describe, expect, it } from "vitest";
import { buildChatBody, OpenRouterClient, OpenRouterError, parseRetryAfter } from "./client.js";
import type { ChatRequest } from "./types.js";

const SECRET = "sk-or-test-secret-value";

// The API's wire names are snake_case. Objects with those names are built from pairs, as the client does.
function wire(pairs: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(pairs);
}

const request: ChatRequest = {
  model: "test/model",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  reasoningEffort: "high",
  maxOutputTokens: 1000,
  temperature: null,
  providerRouting: wire([["require_parameters", true]]),
  responseSchema: null,
};

interface Call {
  url: string;
  init: RequestInit;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

// Answers fetch calls from a fixed list. An Error entry rejects the call; a Response is returned as is.
function fakeFetch(answers: (Response | Error)[]): { fn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: urlOf(input), init: init ?? {} });
    const next = answers.shift();
    if (next === undefined) {
      return Promise.reject(new Error("no fake answer left"));
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }) as typeof fetch;
  return { fn, calls };
}

function json(body: unknown, status = 200, headers: [string, string][] = []): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: [["content-type", "application/json"], ...headers],
  });
}

function clientWith(
  answers: (Response | Error)[],
  httpRetries = 2,
): { client: OpenRouterClient; calls: Call[]; sleeps: number[] } {
  const { fn, calls } = fakeFetch(answers);
  const sleeps: number[] = [];
  const client = new OpenRouterClient({
    apiKey: SECRET,
    requestTimeoutMs: 5000,
    httpRetries,
    fetchFn: fn,
    sleep: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { client, calls, sleeps };
}

const okBody = wire([
  ["id", "gen-1"],
  ["provider", "Io Net"],
  [
    "choices",
    [
      {
        message: { content: '{"actionId":"a"}', reasoning: "thinking" },
        ...wire([["finish_reason", "stop"]]),
      },
    ],
  ],
  [
    "usage",
    wire([
      ["prompt_tokens", 100],
      ["completion_tokens", 5],
      ["cost", 0.01],
      ["prompt_tokens_details", wire([["cached_tokens", 80]])],
      ["completion_tokens_details", wire([["reasoning_tokens", 3]])],
    ]),
  ],
]);

describe("buildChatBody", () => {
  it("omits temperature when null and includes it when set", () => {
    expect(buildChatBody(request)).not.toHaveProperty("temperature");
    expect(buildChatBody({ ...request, temperature: 0.5 })).toHaveProperty("temperature", 0.5);
  });

  it("omits response_format without a schema and sends json_schema with one", () => {
    expect(buildChatBody(request)).not.toHaveProperty("response_format");
    const body = buildChatBody({ ...request, responseSchema: { name: "move", schema: { type: "object" } } });
    expect(body.response_format).toEqual(
      wire([
        ["type", "json_schema"],
        ["json_schema", wire([["name", "move"], ["strict", true], ["schema", { type: "object" }]])],
      ]),
    );
  });

  it("sends reasoning effort, usage accounting and the provider object", () => {
    const body = buildChatBody(request);
    expect(body.max_tokens).toBe(1000);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.usage).toEqual({ include: true });
    expect(body.provider).toEqual(wire([["require_parameters", true]]));
  });
});

describe("OpenRouterClient.complete", () => {
  it("maps a successful reply and its usage", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    const result = await client.complete(request);
    expect(result.content).toBe('{"actionId":"a"}');
    expect(result.reasoning).toBe("thinking");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      promptTokens: 100,
      completionTokens: 5,
      reasoningTokens: 3,
      cachedTokens: 80,
      costUsd: 0.01,
    });
    expect(result.provider).toBe("Io Net");
    expect(result.generationId).toBe("gen-1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
  });

  it("reports a null provider and generation id when the response omits them", async () => {
    const { client } = clientWith([json({ choices: [{ message: { content: "x" } }] })]);
    const result = await client.complete(request);
    expect(result.provider).toBeNull();
    expect(result.generationId).toBeNull();
  });

  it("sends the key in the Authorization header, never in the body", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    await client.complete(request);
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.stringify(calls[0]?.init.body ?? "")).not.toContain(SECRET);
  });

  it("retries a 429 after the Retry-After delay", async () => {
    const { client, sleeps } = clientWith([
      json({ error: { message: "busy" } }, 429, [["retry-after", "1"]]),
      json(okBody),
    ]);
    const result = await client.complete(request);
    expect(result.content).toBe('{"actionId":"a"}');
    expect(sleeps).toEqual([1000]);
  });

  it("retries a 500 and a 503 with exponential backoff", async () => {
    const { client, sleeps } = clientWith([json({ error: "down" }, 500), json({ error: "down" }, 503), json(okBody)]);
    await client.complete(request);
    expect(sleeps).toEqual([2000, 4000]);
  });

  it("retries a network error", async () => {
    const { client, sleeps } = clientWith([new TypeError("fetch failed"), json(okBody)]);
    await client.complete(request);
    expect(sleeps).toEqual([2000]);
  });

  it("does not retry a 400", async () => {
    const { client, calls } = clientWith([json({ error: { message: "bad request" } }, 400)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).status).toBe(400);
    expect((error as OpenRouterError).message).toBe("OpenRouter returned HTTP 400: bad request");
    expect(calls).toHaveLength(1);
  });

  it("gives up after the configured retries", async () => {
    const { client, calls } = clientWith([json({}, 500), json({}, 500), json({}, 500)], 2);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).message).toContain("gave up after 2 retries");
    expect(calls).toHaveLength(3);
  });

  it("treats an error object in a 200 body as a retryable 429 and a 402 as final", async () => {
    const retried = clientWith([json({ error: { code: 429, message: "slow down" } }), json(okBody)]);
    await retried.client.complete(request);
    expect(retried.sleeps).toHaveLength(1);

    const final = clientWith([json({ error: { code: 402, message: "no credits" } })]);
    const error: unknown = await final.client.complete(request).catch((caught: unknown) => caught);
    expect((error as OpenRouterError).message).toBe("OpenRouter error 402: no credits");
    expect(final.calls).toHaveLength(1);
  });

  it("never puts the key into an error message", async () => {
    const { client } = clientWith([json({ error: { message: `bad key ${SECRET}` } }, 401)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).message).not.toContain(SECRET);
    expect((error as OpenRouterError).message).toContain("[redacted]");
  });

  it("throws when the body has no choices", async () => {
    const { client } = clientWith([json({ unexpected: true })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as OpenRouterError).message).toBe("OpenRouter response has no choices");
  });

  it("throws when the body does not have the expected shape", async () => {
    const { client } = clientWith([json({ choices: "nope" })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as OpenRouterError).message).toBe("OpenRouter returned an unexpected response shape");
  });
});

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
