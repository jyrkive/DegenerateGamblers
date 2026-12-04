import { describe, expect, it } from "vitest";
import type { ChatDelta, ChatRequest } from "../chat/types.js";
import { buildChatBody, DeepSeekClient, DeepSeekError } from "./client.js";

const SECRET = "sk-ds-test-secret-value";

// The API's wire names are snake_case. Objects with those names are built from pairs, as the client does.
function wire(pairs: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(pairs);
}

const request: ChatRequest = {
  model: "deepseek-flash",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  reasoningEffort: "high",
  maxOutputTokens: 1000,
  temperature: null,
  providerRouting: wire([["require_parameters", true]]),
  tools: [],
  stream: false,
};

const toolSpec = { name: "choose_action", description: "Choose one action", parameters: { type: "object" } };
// The wire name of the field, read through a key so the test keeps the API's snake_case.
const TOOL_CALLS = "tool_calls";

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
): { client: DeepSeekClient; calls: Call[]; sleeps: number[] } {
  const { fn, calls } = fakeFetch(answers);
  const sleeps: number[] = [];
  const client = new DeepSeekClient({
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
  [
    "choices",
    [
      {
        message: wire([
          ["content", '{"actionId":"a"}'],
          ["reasoning_content", "thinking"],
        ]),
        ...wire([["finish_reason", "stop"]]),
      },
    ],
  ],
  [
    "usage",
    wire([
      ["prompt_tokens", 100],
      ["completion_tokens", 5],
      ["prompt_cache_hit_tokens", 80],
      ["prompt_tokens_details", wire([["cached_tokens", 70]])],
      ["completion_tokens_details", wire([["reasoning_tokens", 3]])],
    ]),
  ],
]);

describe("buildChatBody", () => {
  it("maps every reasoning effort onto the DeepSeek scale and rejects any other value", () => {
    const cases: [string, string][] = [
      ["max", "max"],
      ["xhigh", "high"],
      ["high", "high"],
      ["medium", "high"],
      ["low", "low"],
      ["minimal", "low"],
      ["none", "none"],
    ];
    for (const [effort, wireEffort] of cases) {
      expect(buildChatBody({ ...request, reasoningEffort: effort })).toHaveProperty("reasoning_effort", wireEffort);
    }
    expect(() => buildChatBody({ ...request, reasoningEffort: "extreme" })).toThrow(/unknown reasoning effort/);
  });

  it("sends the model and the output token limit", () => {
    const body = buildChatBody(request);
    expect(body.model).toBe("deepseek-flash");
    expect(body.max_tokens).toBe(1000);
  });

  it("omits temperature when null and includes it when set", () => {
    expect(buildChatBody(request)).not.toHaveProperty("temperature");
    expect(buildChatBody({ ...request, temperature: 0.5 })).toHaveProperty("temperature", 0.5);
  });


  it("sends stream and its usage option only when the request asks for them", () => {
    expect(buildChatBody(request)).not.toHaveProperty("stream");
    expect(buildChatBody(request)).not.toHaveProperty("stream_options");
    const streamed = buildChatBody({ ...request, stream: true });
    expect(streamed).toHaveProperty("stream", true);
    expect(streamed).toHaveProperty("stream_options", wire([["include_usage", true]]));
  });

  it("never sends a message's reasoning text", () => {
    const body = buildChatBody({
      ...request,
      messages: [
        { role: "system", content: "sys" },
        { role: "assistant", content: "answer", reasoning: "secret thoughts" },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("secret thoughts");
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "assistant", content: "answer" },
    ]);
  });

  it("sends no provider or usage accounting field", () => {
    const body = buildChatBody(request);
    expect(body).not.toHaveProperty("provider");
    expect(body).not.toHaveProperty("usage");
  });

  it("sends the offered tools in the OpenAI shape, and omits them when none are offered", () => {
    expect(buildChatBody(request)).not.toHaveProperty("tools");
    expect(buildChatBody({ ...request, tools: [toolSpec] })).toHaveProperty("tools", [
      wire([
        ["type", "function"],
        [
          "function",
          wire([
            ["name", "choose_action"],
            ["description", "Choose one action"],
            ["parameters", { type: "object" }],
          ]),
        ],
      ]),
    ]);
  });

  it("maps an assistant message with reasoning_content and tool calls, and a tool result message", () => {
    const messages = [
      {
        role: "assistant" as const,
        content: "",
        reasoning: "thinking",
        toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }],
      },
      { role: "tool" as const, content: "accepted", toolCallId: "call-1", toolName: "choose_action" },
    ];
    expect(buildChatBody({ ...request, tools: [toolSpec], messages }).messages).toEqual([
      wire([
        ["role", "assistant"],
        ["content", null],
        ["reasoning_content", "thinking"],
        [
          "tool_calls",
          [
            wire([
              ["id", "call-1"],
              ["type", "function"],
              ["function", wire([["name", "choose_action"], ["arguments", '{"actionId":"a"}']])],
            ]),
          ],
        ],
      ]),
      wire([["role", "tool"], ["tool_call_id", "call-1"], ["content", "accepted"]]),
    ]);
  });

  it("sends reasoning_content only with tools, on every assistant message that has reasoning", () => {
    const messages = [{ role: "assistant" as const, content: "answer", reasoning: "secret thoughts" }];
    expect(JSON.stringify(buildChatBody({ ...request, messages }))).not.toContain("secret thoughts");
    expect(buildChatBody({ ...request, tools: [toolSpec], messages }).messages).toEqual([
      wire([["role", "assistant"], ["content", "answer"], ["reasoning_content", "secret thoughts"]]),
    ]);
  });
});

describe("DeepSeekClient.complete", () => {
  it("maps a successful reply, its usage and the endpoint", async () => {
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
      costUsd: null,
    });
    expect(result.provider).toBeNull();
    expect(result.generationId).toBe("gen-1");
    expect(result.toolCalls).toEqual([]);
    expect(result.raw).toEqual(okBody);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.deepseek.com/chat/completions");
  });

  it("falls back to prompt_tokens_details.cached_tokens when there is no cache hit count", async () => {
    const body = wire([
      ["choices", [{ message: wire([["content", "x"]]) }]],
      ["usage", wire([["prompt_tokens", 9], ["prompt_tokens_details", wire([["cached_tokens", 4]])]])],
    ]);
    const { client } = clientWith([json(body)]);
    const result = await client.complete(request);
    expect(result.usage.cachedTokens).toBe(4);
  });

  it("reports a null generation id when the response omits it", async () => {
    const { client } = clientWith([json({ choices: [{ message: { content: "x" } }] })]);
    const result = await client.complete(request);
    expect(result.generationId).toBeNull();
    expect(result.provider).toBeNull();
  });

  it("sends the key in the Authorization header, never in the body", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    await client.complete(request);
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers).toEqual(wire([["Authorization", `Bearer ${SECRET}`], ["Content-Type", "application/json"]]));
    expect(JSON.stringify(calls[0]?.init.body ?? "")).not.toContain(SECRET);
  });

  it("rejects an empty API key", () => {
    expect(() => new DeepSeekClient({ apiKey: "", requestTimeoutMs: 5000, httpRetries: 0 })).toThrow(
      "the DeepSeek API key is empty",
    );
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

  it("retries a body that is not JSON", async () => {
    const { client, sleeps } = clientWith([
      new Response("not json", { status: 200, headers: [["content-type", "application/json"]] }),
      json(okBody),
    ]);
    await client.complete(request);
    expect(sleeps).toEqual([2000]);
  });

  it("does not retry a 400", async () => {
    const { client, calls } = clientWith([json({ error: { message: "bad request" } }, 400)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeepSeekError);
    expect((error as DeepSeekError).status).toBe(400);
    expect((error as DeepSeekError).message).toBe("DeepSeek returned HTTP 400: bad request");
    expect(calls).toHaveLength(1);
  });

  it("gives up after the configured retries", async () => {
    const { client, calls } = clientWith([json({}, 500), json({}, 500), json({}, 500)], 2);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeepSeekError);
    expect((error as DeepSeekError).message).toContain("gave up after 2 retries");
    expect(calls).toHaveLength(3);
  });

  it("treats an error object in a 200 body as a retryable 429 and a 402 as final", async () => {
    const retried = clientWith([json({ error: { code: 429, message: "slow down" } }), json(okBody)]);
    await retried.client.complete(request);
    expect(retried.sleeps).toHaveLength(1);

    const final = clientWith([json({ error: { code: 402, message: "no credits" } })]);
    const error: unknown = await final.client.complete(request).catch((caught: unknown) => caught);
    expect((error as DeepSeekError).message).toBe("DeepSeek error 402: no credits");
    expect(final.calls).toHaveLength(1);
  });

  it("never puts the key into an error message", async () => {
    const { client } = clientWith([json({ error: { message: `bad key ${SECRET}` } }, 401)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeepSeekError);
    expect((error as DeepSeekError).message).not.toContain(SECRET);
    expect((error as DeepSeekError).message).toContain("[redacted]");
  });

  it("throws when the body has no choices", async () => {
    const { client } = clientWith([json({ unexpected: true })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as DeepSeekError).message).toBe("DeepSeek response has no choices");
  });

  it("throws when the body does not have the expected shape", async () => {
    const { client } = clientWith([json({ choices: "nope" })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as DeepSeekError).message).toBe("DeepSeek returned an unexpected response shape");
  });

  it("parses a non-streamed tool call, keeping the arguments text, and accepts null content", async () => {
    const body = wire([
      ["id", "gen-t"],
      [
        "choices",
        [
          {
            message: wire([
              [
                "tool_calls",
                [
                  wire([
                    ["id", "call-1"],
                    ["type", "function"],
                    ["function", wire([["name", "choose_action"], ["arguments", '{"actionId":"a"}']])],
                  ]),
                ],
              ],
            ]),
            ...wire([["finish_reason", "tool_calls"]]),
          },
        ],
      ],
    ]);
    const { client } = clientWith([json(body)]);
    const result = await client.complete(request);
    expect(result.content).toBeNull();
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }]);
  });
});

// Server-sent events as the API writes them: one "data:" line per payload, and a blank line after each.
function sse(...payloads: string[]): string {
  return payloads.map((payload) => `data: ${payload}\n\n`).join("");
}

// A streamed reply whose bytes arrive in pieces of chunkSize bytes, so a piece can split a line, a field or a character.
function streamResponse(text: string, chunkSize = Number.MAX_SAFE_INTEGER): Response {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
  return new Response(body, { status: 200, headers: [["content-type", "text/event-stream; charset=utf-8"]] });
}

// A fetch whose body sends the text and then errors when the request's signal aborts, as fetch does.
function abortableFetch(text: string): typeof fetch {
  const fetchFn: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        signal?.addEventListener("abort", () => {
          controller.error(new DOMException("The operation was aborted.", "AbortError"));
        });
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: [["content-type", "text/event-stream"]] }));
  };
  return fetchFn;
}

// The JSON body the client sent in a call.
function sentBody(call: Call | undefined): Record<string, unknown> {
  const text = typeof call?.init.body === "string" ? call.init.body : "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

const streamedUsage = wire([
  ["prompt_tokens", 10],
  ["completion_tokens", 4],
  ["prompt_cache_hit_tokens", 2],
  ["completion_tokens_details", wire([["reasoning_tokens", 1]])],
  ["prompt_tokens_details", wire([["cached_tokens", 1]])],
]);

const streamedText =
  sse(
    '{"id":"gen-9","choices":[{"delta":{"content":"","reasoning_content":"Think "}}]}',
    '{"id":"gen-9","choices":[{"delta":{"content":"Hi \u{1F642}","reasoning_content":"more"}}]}',
    '{"id":"gen-9","choices":[{"delta":{},"finish_reason":"stop"}]}',
    `{"id":"gen-9","choices":[],"usage":${JSON.stringify(streamedUsage)}}`,
    "[DONE]",
  ) + "\n";

const streamedFinalChoice = sse('{"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}', "[DONE]");

describe("DeepSeekClient streaming", () => {
  const streamed: ChatRequest = { ...request, stream: true };

  it("assembles the reply, usage and id from chunks split at any byte", async () => {
    for (const chunkSize of [1, 2, 3, 7, 64]) {
      const { client } = clientWith([streamResponse(streamedText, chunkSize)]);
      const deltas: ChatDelta[] = [];
      const result = await client.complete(streamed, undefined, (delta) => {
        deltas.push(delta);
      });
      expect(result.content).toBe("Hi \u{1F642}");
      expect(result.reasoning).toBe("Think more");
      expect(result.finishReason).toBe("stop");
      expect(result.provider).toBeNull();
      expect(result.generationId).toBe("gen-9");
      expect(result.usage).toEqual({
        promptTokens: 10,
        completionTokens: 4,
        reasoningTokens: 1,
        cachedTokens: 2,
        costUsd: null,
      });
      expect(deltas).toEqual([
        { httpAttempt: 1, reasoning: "Think ", content: "" },
        { httpAttempt: 1, reasoning: "more", content: "Hi \u{1F642}" },
      ]);
    }
  });

  it("keeps the raw reply in the wire shape of a plain response", async () => {
    const { client } = clientWith([streamResponse(streamedText, 5)]);
    const result = await client.complete(streamed);
    expect(result.raw).toEqual(
      wire([
        ["id", "gen-9"],
        [
          "choices",
          [
            {
              message: wire([
                ["content", "Hi \u{1F642}"],
                ["reasoning_content", "Think more"],
              ]),
              ...wire([["finish_reason", "stop"]]),
            },
          ],
        ],
        ["usage", streamedUsage],
      ]),
    );
  });

  it("assembles streamed tool-call fragments by index, in index order", async () => {
    const text = sse(
      '{"id":"gen-t","choices":[{"delta":{"reasoning_content":"thinking"}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[' +
        '{"index":1,"id":"call-b","function":{"name":"choose_action","arguments":"{\\"actionId\\":\\"b\\"}"}}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[' +
        '{"index":0,"id":"call-a","function":{"name":"choose_action","arguments":"{\\"act"}}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[' +
        '{"index":0,"function":{"arguments":"ionId\\":\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}',
      "[DONE]",
    );
    const { client } = clientWith([streamResponse(text, 3)]);
    const result = await client.complete(streamed);
    expect(result.content).toBeNull();
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      { id: "call-a", name: "choose_action", arguments: '{"actionId":"a"}' },
      { id: "call-b", name: "choose_action", arguments: '{"actionId":"b"}' },
    ]);
    const raw = result.raw as { choices: { message: Record<string, unknown> }[] };
    expect(raw.choices[0]?.message[TOOL_CALLS]).toEqual([
      wire([
        ["id", "call-a"],
        ["type", "function"],
        ["function", wire([["name", "choose_action"], ["arguments", '{"actionId":"a"}']])],
      ]),
      wire([
        ["id", "call-b"],
        ["type", "function"],
        ["function", wire([["name", "choose_action"], ["arguments", '{"actionId":"b"}']])],
      ]),
    ]);
  });

  it("reports the characters each tool-call fragment adds, as a delta of its own when it has no text", async () => {
    const text = sse(
      '{"id":"gen-t","choices":[{"delta":{"reasoning_content":"thinking"}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-a"}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"a"}}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"choose_action","arguments":"\\":1}"}}]},"finish_reason":"tool_calls"}]}',
      "[DONE]",
    );
    const { client } = clientWith([streamResponse(text, 3)]);
    const deltas: ChatDelta[] = [];
    const result = await client.complete(streamed, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(result.toolCalls).toEqual([{ id: "call-a", name: "choose_action", arguments: '{"a":1}' }]);
    // The id adds nothing, so its chunk makes no delta. The name counts in the fragment that takes it.
    expect(deltas).toEqual([
      { httpAttempt: 1, reasoning: "thinking", content: "" },
      { httpAttempt: 1, reasoning: "", content: "", toolCallChars: 3 },
      { httpAttempt: 1, reasoning: "", content: "", toolCallChars: "choose_action".length + 4 },
    ]);
    expect(deltas[0]).not.toHaveProperty("toolCallChars");
    const call = result.toolCalls[0];
    expect(deltas.reduce((sum, delta) => sum + (delta.toolCallChars ?? 0), 0)).toBe(
      (call?.name.length ?? 0) + (call?.arguments.length ?? 0),
    );
  });

  it("retries a mid-stream 502 as HTTP attempt 2 and reports the new attempt's text", async () => {
    const failing = sse('{"choices":[{"delta":{"content":"partial"}}]}', '{"error":{"code":502,"message":"upstream"}}');
    const { client, sleeps } = clientWith([streamResponse(failing), streamResponse(streamedFinalChoice)]);
    const deltas: ChatDelta[] = [];
    const result = await client.complete(streamed, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
    expect(deltas).toEqual([
      { httpAttempt: 1, reasoning: "", content: "partial" },
      { httpAttempt: 2, reasoning: "", content: "ok" },
    ]);
  });

  it("retries a stream whose finish reason says the system ran out of resources", async () => {
    const failing = sse(
      '{"choices":[{"delta":{},"finish_reason":"insufficient_system_resource"}]}',
      "[DONE]",
    );
    const { client, sleeps } = clientWith([streamResponse(failing), streamResponse(streamedFinalChoice)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
  });

  it("retries a stream whose finish reason is aborted", async () => {
    const failing = sse('{"choices":[{"delta":{},"finish_reason":"aborted"}]}', "[DONE]");
    const { client, sleeps } = clientWith([streamResponse(failing), streamResponse(streamedFinalChoice)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
  });

  it("throws a mid-stream 402 at once, with the key scrubbed", async () => {
    const failing = sse(`{"error":{"code":402,"message":"no credits for ${SECRET}"}}`);
    const { client, calls } = clientWith([streamResponse(failing)]);
    const error: unknown = await client.complete(streamed).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeepSeekError);
    expect((error as DeepSeekError).message).toBe("DeepSeek error 402: no credits for [redacted]");
    expect(calls).toHaveLength(1);
  });

  it("retries a stream that ends before any chunk has a finish reason", async () => {
    const early = sse('{"choices":[{"delta":{"content":"x"}}]}');
    const { client, sleeps } = clientWith([streamResponse(early), streamResponse(streamedFinalChoice)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
  });

  it("names an early end, and the unreadable payloads skipped before it, when retries run out", async () => {
    const early = sse("not json", '{"choices":[{"delta":{"content":"x"}}]}');
    const { client } = clientWith([streamResponse(early)], 0);
    const error: unknown = await client.complete(streamed).catch((caught: unknown) => caught);
    expect((error as DeepSeekError).message).toBe(
      "stream ended early after skipping 1 unreadable payload(s), the first being a payload that is not JSON; gave up after 0 retries",
    );
  });

  it("skips unreadable payloads and keeps reading", async () => {
    const text = sse(
      "not json",
      '{"unexpected":true,"choices":"nope"}',
      '{"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
    );
    const { client } = clientWith([streamResponse(text)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
  });

  it("reads a plain JSON reply when the request asks for a stream", async () => {
    const { client } = clientWith([json(okBody)]);
    const deltas: ChatDelta[] = [];
    const result = await client.complete(streamed, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(result.content).toBe('{"actionId":"a"}');
    expect(deltas).toEqual([]);
  });

  it("stops at once when the caller aborts mid-stream", async () => {
    const controller = new AbortController();
    const fetchFn = abortableFetch(sse('{"choices":[{"delta":{"content":"a"}}]}'));
    const client = new DeepSeekClient({
      apiKey: SECRET,
      requestTimeoutMs: 5000,
      httpRetries: 2,
      fetchFn,
      sleep: () => Promise.resolve(),
    });
    const error: unknown = await client
      .complete(streamed, controller.signal, () => {
        controller.abort();
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    expect((error as Error).message).toBe("DeepSeek request aborted");
  });

  it("gives up on a stream that stops sending within the request timeout", async () => {
    const client = new DeepSeekClient({
      apiKey: SECRET,
      requestTimeoutMs: 20,
      httpRetries: 0,
      fetchFn: abortableFetch(""),
    });
    const error: unknown = await client.complete(streamed).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeepSeekError);
    expect((error as DeepSeekError).message).toContain("gave up after 0 retries");
  });

  it("keeps the reply when a listener throws", async () => {
    const { client } = clientWith([streamResponse(streamedText)]);
    const result = await client.complete(streamed, undefined, () => {
      throw new Error("listener failed");
    });
    expect(result.content).toBe("Hi \u{1F642}");
  });

  it("sends stream and stream_options in the request body only when the request asks for them", async () => {
    const { client, calls } = clientWith([streamResponse(streamedFinalChoice), json(okBody)]);
    await client.complete(streamed);
    await client.complete(request);
    expect(sentBody(calls[0])).toHaveProperty("stream", true);
    expect(sentBody(calls[0])).toHaveProperty("stream_options", wire([["include_usage", true]]));
    expect(sentBody(calls[1])).not.toHaveProperty("stream");
    expect(sentBody(calls[1])).not.toHaveProperty("stream_options");
  });
});
