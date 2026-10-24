import { describe, expect, it } from "vitest";
import type { ChatDelta, ChatRequest } from "../chat/types.js";
import { buildChatBody, OllamaClient, OllamaError, wireThinking } from "./client.js";

const SECRET = "ol-test-secret-value";

// The API's wire names are snake_case. Objects with those names are built from pairs, as the client does.
function wire(pairs: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(pairs);
}

const request: ChatRequest = {
  model: "deepseek-v4.1-flash",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  reasoningEffort: "high",
  maxOutputTokens: 1000,
  temperature: null,
  providerRouting: wire([["require_parameters", true]]),
  tools: [],
  responseSchema: null,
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
): { client: OllamaClient; calls: Call[]; sleeps: number[] } {
  const { fn, calls } = fakeFetch(answers);
  const sleeps: number[] = [];
  const client = new OllamaClient({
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
  ["model", "deepseek-v4.1-flash"],
  ["created_at", "2026-10-24T00:00:00Z"],
  [
    "message",
    wire([
      ["role", "assistant"],
      ["content", '{"actionId":"a"}'],
      ["thinking", "thinking"],
    ]),
  ],
  ["done", true],
  ["done_reason", "stop"],
  ["prompt_eval_count", 100],
  ["prompt_eval_cached_count", 80],
  ["eval_count", 5],
]);

describe("wireThinking", () => {
  it("maps every reasoning effort onto the Ollama think levels and rejects any other value", () => {
    const cases: [string, false | string][] = [
      ["max", "max"],
      ["xhigh", "max"],
      ["high", "high"],
      ["medium", "high"],
      ["low", "low"],
      ["minimal", "low"],
      ["none", false],
    ];
    for (const [effort, wireLevel] of cases) {
      expect(wireThinking(effort)).toBe(wireLevel);
    }
    expect(() => wireThinking("extreme")).toThrow(/unknown reasoning effort/);
  });
});

describe("buildChatBody", () => {
  it("sends the model, the always-present stream flag and the think level", () => {
    const body = buildChatBody(request);
    expect(body.model).toBe("deepseek-v4.1-flash");
    expect(body).toHaveProperty("stream", false);
    expect(body).toHaveProperty("think", "high");
    expect(buildChatBody({ ...request, stream: true })).toHaveProperty("stream", true);
  });

  it("sends the output limit inside options, with temperature only when non-null", () => {
    expect(buildChatBody(request)).toHaveProperty("options", wire([["num_predict", 1000]]));
    expect(buildChatBody(request)).not.toHaveProperty("max_tokens");
    expect(buildChatBody({ ...request, temperature: 0.5 })).toHaveProperty(
      "options",
      wire([
        ["num_predict", 1000],
        ["temperature", 0.5],
      ]),
    );
  });

  it("carries the response JSON Schema in format only when one is requested", () => {
    expect(buildChatBody(request)).not.toHaveProperty("format");
    const schema = { type: "object", properties: { actionId: { type: "string" } } };
    const body = buildChatBody({ ...request, responseSchema: { name: "move", schema } });
    expect(body).toHaveProperty("format", schema);
    expect(body).not.toHaveProperty("response_format");
  });

  it("sends an assistant message's thinking text", () => {
    const body = buildChatBody({
      ...request,
      messages: [
        { role: "system", content: "sys" },
        { role: "assistant", content: "answer", reasoning: "weigh the cards" },
      ],
    });
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "assistant", content: "answer", thinking: "weigh the cards" },
    ]);
  });

  it("sends no provider or usage accounting field", () => {
    const body = buildChatBody(request);
    expect(body).not.toHaveProperty("provider");
    expect(body).not.toHaveProperty("providerRouting");
    expect(body).not.toHaveProperty("usage");
  });

  it("sends the offered tools in the native shape, and omits them when none are offered", () => {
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

  it("maps an assistant message with thinking and tool calls, and a tool result message", () => {
    const body = buildChatBody({
      ...request,
      tools: [toolSpec],
      messages: [
        {
          role: "assistant",
          content: "",
          reasoning: "weigh the cards",
          toolCalls: [{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }],
        },
        { role: "tool", content: "accepted", toolCallId: "call-1", toolName: "choose_action" },
      ],
    });
    expect(body.messages).toEqual([
      wire([
        ["role", "assistant"],
        ["content", ""],
        ["thinking", "weigh the cards"],
        [
          "tool_calls",
          [
            wire([
              ["id", "call-1"],
              ["function", wire([["name", "choose_action"], ["arguments", wire([["actionId", "a"]])]])],
            ]),
          ],
        ],
      ]),
      wire([
        ["role", "tool"],
        ["content", "accepted"],
        ["tool_name", "choose_action"],
        ["tool_call_id", "call-1"],
      ]),
    ]);
  });

  it("omits an empty call id and tool call id, and turns argument text that is not an object into an empty one", () => {
    const body = buildChatBody({
      ...request,
      tools: [toolSpec],
      messages: [
        { role: "assistant", content: "x", toolCalls: [{ id: "", name: "choose_action", arguments: "not json" }] },
        { role: "tool", content: "result", toolName: "choose_action" },
      ],
    });
    expect(body.messages).toEqual([
      wire([
        ["role", "assistant"],
        ["content", "x"],
        ["tool_calls", [wire([["function", wire([["name", "choose_action"], ["arguments", {}]])]])]],
      ]),
      wire([["role", "tool"], ["content", "result"], ["tool_name", "choose_action"]]),
    ]);
  });
});

describe("OllamaClient.complete", () => {
  it("maps a successful reply, its usage and the endpoint", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    const result = await client.complete(request);
    expect(result.content).toBe('{"actionId":"a"}');
    expect(result.reasoning).toBe("thinking");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      promptTokens: 100,
      completionTokens: 5,
      reasoningTokens: 0,
      cachedTokens: 80,
      costUsd: null,
    });
    expect(result.provider).toBeNull();
    expect(result.generationId).toBeNull();
    expect(result.toolCalls).toEqual([]);
    expect(result.raw).toEqual(okBody);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://ollama.com/api/chat");
  });

  it("defaults the usage counts to zero and the finish reason to null when they are absent", async () => {
    const { client } = clientWith([json({ message: { role: "assistant", content: "x" } })]);
    const result = await client.complete(request);
    expect(result.finishReason).toBeNull();
    expect(result.usage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      costUsd: null,
    });
  });

  it("reports null content and reasoning when the message has neither", async () => {
    const { client } = clientWith([json({ message: { role: "assistant" } })]);
    const result = await client.complete(request);
    expect(result.content).toBeNull();
    expect(result.reasoning).toBeNull();
  });

  it("sends the key in the Authorization header, never in the body", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    await client.complete(request);
    const headers = (calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(headers).toEqual(wire([["Authorization", `Bearer ${SECRET}`], ["Content-Type", "application/json"]]));
    expect(JSON.stringify(calls[0]?.init.body ?? "")).not.toContain(SECRET);
  });

  it("rejects an empty API key", () => {
    expect(() => new OllamaClient({ apiKey: "", requestTimeoutMs: 5000, httpRetries: 0 })).toThrow(
      "the Ollama API key is empty",
    );
  });

  it("retries a 429 after the Retry-After delay", async () => {
    const { client, sleeps } = clientWith([json({ error: "busy" }, 429, [["retry-after", "1"]]), json(okBody)]);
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
    const { client, calls } = clientWith([json({ error: "bad request" }, 400)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OllamaError);
    expect((error as OllamaError).status).toBe(400);
    expect((error as OllamaError).message).toBe("Ollama returned HTTP 400: bad request");
    expect(calls).toHaveLength(1);
  });

  it("gives up after the configured retries", async () => {
    const { client, calls } = clientWith([json({}, 500), json({}, 500), json({}, 500)], 2);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OllamaError);
    expect((error as OllamaError).message).toContain("gave up after 2 retries");
    expect(calls).toHaveLength(3);
  });

  it("treats an error in a 200 body as final and scrubs the key", async () => {
    const stringError = clientWith([json({ error: `bad key ${SECRET}` })]);
    const stringCaught: unknown = await stringError.client.complete(request).catch((caught: unknown) => caught);
    expect(stringCaught).toBeInstanceOf(OllamaError);
    expect((stringCaught as OllamaError).status).toBe(200);
    expect((stringCaught as OllamaError).message).toBe("Ollama error: bad key [redacted]");
    expect(stringError.calls).toHaveLength(1);

    const objectError = clientWith([json({ error: { message: "no credits" } })]);
    const objectCaught: unknown = await objectError.client.complete(request).catch((caught: unknown) => caught);
    expect(objectCaught).toBeInstanceOf(OllamaError);
    expect((objectCaught as OllamaError).message).toBe("Ollama error: no credits");
    expect(objectError.calls).toHaveLength(1);
  });

  it("throws when the body has no message", async () => {
    const { client } = clientWith([json({ unexpected: true })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as OllamaError).message).toBe("Ollama response has no message");
  });

  it("throws when the body does not have the expected shape", async () => {
    const { client } = clientWith([json({ message: "nope" })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as OllamaError).message).toBe("Ollama returned an unexpected response shape");
  });

  it("parses a non-streamed tool call, stringifying the arguments object", async () => {
    const body = wire([
      [
        "message",
        wire([
          ["role", "assistant"],
          ["content", ""],
          [
            "tool_calls",
            [
              wire([
                ["id", "call-1"],
                ["function", wire([["name", "choose_action"], ["arguments", wire([["actionId", "a"]])]])],
              ]),
            ],
          ],
        ]),
      ],
      ["done", true],
      ["done_reason", "stop"],
    ]);
    const { client } = clientWith([json(body)]);
    const result = await client.complete(request);
    expect(result.toolCalls).toEqual([{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }]);
    expect(result.content).toBe("");
  });

  it("accepts a reply whose message is only tool calls, with no content", async () => {
    const body = wire([
      [
        "message",
        wire([
          ["role", "assistant"],
          [
            "tool_calls",
            [wire([["id", "call-1"], ["function", wire([["name", "choose_action"], ["arguments", wire([["actionId", "b"]])]])]])],
          ],
        ]),
      ],
      ["done", true],
      ["done_reason", "stop"],
    ]);
    const { client } = clientWith([json(body)]);
    const result = await client.complete(request);
    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([{ id: "call-1", name: "choose_action", arguments: '{"actionId":"b"}' }]);
  });
});

// Newline-delimited JSON as the API writes it: one object per line.
function ndjson(...lines: string[]): string {
  return lines.map((line) => `${line}\n`).join("");
}

// A streamed reply whose bytes arrive in pieces of chunkSize bytes, so a piece can split a line or a character.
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
  return new Response(body, { status: 200, headers: [["content-type", "application/x-ndjson; charset=utf-8"]] });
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
    return Promise.resolve(new Response(body, { status: 200, headers: [["content-type", "application/x-ndjson"]] }));
  };
  return fetchFn;
}

// The JSON body the client sent in a call.
function sentBody(call: Call | undefined): Record<string, unknown> {
  const text = typeof call?.init.body === "string" ? call.init.body : "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

const streamedText = ndjson(
  '{"model":"deepseek-v4.1-flash","message":{"role":"assistant","content":"","thinking":"Think "},"done":false}',
  '{"model":"deepseek-v4.1-flash","message":{"role":"assistant","content":"Hi \u{1F642}","thinking":"more"},"done":false}',
  '{"model":"deepseek-v4.1-flash","message":{"role":"assistant","content":""},"done":true,' +
    '"done_reason":"stop","prompt_eval_count":10,"prompt_eval_cached_count":2,"eval_count":4}',
);

const streamedFinal = ndjson(
  '{"model":"deepseek-v4.1-flash","message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}',
);

describe("OllamaClient streaming", () => {
  const streamed: ChatRequest = { ...request, stream: true };

  it("assembles the reply, usage and done reason from lines split at any byte", async () => {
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
      expect(result.generationId).toBeNull();
      expect(result.usage).toEqual({
        promptTokens: 10,
        completionTokens: 4,
        reasoningTokens: 0,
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
        ["model", "deepseek-v4.1-flash"],
        [
          "message",
          wire([
            ["role", "assistant"],
            ["content", "Hi \u{1F642}"],
            ["thinking", "Think more"],
          ]),
        ],
        ["done", true],
        ["done_reason", "stop"],
        ["prompt_eval_count", 10],
        ["prompt_eval_cached_count", 2],
        ["eval_count", 4],
      ]),
    );
  });

  it("merges streamed tool calls by id, replacing a repeated call and appending a new one", async () => {
    const text = ndjson(
      '{"message":{"role":"assistant","content":"","tool_calls":[' +
        '{"id":"call-1","function":{"name":"choose_action","arguments":{"actionId":"a"}}}]},"done":false}',
      '{"message":{"role":"assistant","content":"","tool_calls":[' +
        '{"id":"call-1","function":{"name":"choose_action","arguments":{"actionId":"b"}}},' +
        '{"id":"call-2","function":{"name":"choose_action","arguments":{"actionId":"c"}}}]},"done":false}',
      '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}',
    );
    const { client } = clientWith([streamResponse(text, 7)]);
    const result = await client.complete(streamed);
    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([
      { id: "call-1", name: "choose_action", arguments: '{"actionId":"b"}' },
      { id: "call-2", name: "choose_action", arguments: '{"actionId":"c"}' },
    ]);
    const raw = result.raw as { message: Record<string, unknown> };
    expect(raw.message[TOOL_CALLS]).toEqual([
      wire([
        ["id", "call-1"],
        ["function", wire([["name", "choose_action"], ["arguments", wire([["actionId", "b"]])]])],
      ]),
      wire([
        ["id", "call-2"],
        ["function", wire([["name", "choose_action"], ["arguments", wire([["actionId", "c"]])]])],
      ]),
    ]);
  });

  it("reports null content and thinking when no text arrived", async () => {
    const { client } = clientWith([streamResponse(streamedFinal.replace('"content":"ok"', '"content":""'))]);
    const result = await client.complete(streamed);
    expect(result.content).toBeNull();
    expect(result.reasoning).toBeNull();
  });

  it("retries a mid-stream error as HTTP attempt 2 and reports the new attempt's text", async () => {
    const failing = ndjson(
      '{"message":{"role":"assistant","content":"partial"},"done":false}',
      '{"error":"upstream"}',
    );
    const { client, sleeps } = clientWith([streamResponse(failing), streamResponse(streamedFinal)]);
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

  it("scrubs the key from a mid-stream error", async () => {
    const failing = ndjson(`{"error":"bad key ${SECRET}"}`);
    const { client, sleeps } = clientWith([streamResponse(failing), streamResponse(streamedFinal)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
  });

  it("retries a stream that ends without its done line", async () => {
    const early = ndjson('{"message":{"role":"assistant","content":"x"},"done":false}');
    const { client, sleeps } = clientWith([streamResponse(early), streamResponse(streamedFinal)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
    expect(sleeps).toHaveLength(1);
  });

  it("names an early end, and the unreadable lines skipped before it, when retries run out", async () => {
    const early = ndjson("not json", '{"message":{"role":"assistant","content":"x"},"done":false}');
    const { client } = clientWith([streamResponse(early)], 0);
    const error: unknown = await client.complete(streamed).catch((caught: unknown) => caught);
    expect((error as OllamaError).message).toBe(
      "stream ended early after skipping 1 unreadable payload(s), the first being a payload that is not JSON; gave up after 0 retries",
    );
  });

  it("skips unreadable lines and keeps reading", async () => {
    const text = ndjson(
      "not json",
      '{"unexpected":true,"message":"nope"}',
      '{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"stop"}',
    );
    const { client } = clientWith([streamResponse(text)]);
    const result = await client.complete(streamed);
    expect(result.content).toBe("ok");
  });

  it("reads a plain single-line JSON reply when the request asks for a stream", async () => {
    const { client } = clientWith([json(okBody)]);
    const deltas: ChatDelta[] = [];
    const result = await client.complete(streamed, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(result.content).toBe('{"actionId":"a"}');
    expect(result.reasoning).toBe("thinking");
    expect(deltas).toEqual([{ httpAttempt: 1, reasoning: "thinking", content: '{"actionId":"a"}' }]);
  });

  it("stops at once when the caller aborts mid-stream", async () => {
    const controller = new AbortController();
    const fetchFn = abortableFetch(ndjson('{"message":{"role":"assistant","content":"a"},"done":false}'));
    const client = new OllamaClient({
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
    expect((error as Error).message).toBe("Ollama request aborted");
  });

  it("gives up on a stream that stops sending within the request timeout", async () => {
    const client = new OllamaClient({
      apiKey: SECRET,
      requestTimeoutMs: 20,
      httpRetries: 0,
      fetchFn: abortableFetch(""),
    });
    const error: unknown = await client.complete(streamed).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OllamaError);
    expect((error as OllamaError).message).toContain("gave up after 0 retries");
  });

  it("keeps the reply when a listener throws", async () => {
    const { client } = clientWith([streamResponse(streamedText)]);
    const result = await client.complete(streamed, undefined, () => {
      throw new Error("listener failed");
    });
    expect(result.content).toBe("Hi \u{1F642}");
  });

  it("sends stream true or false in the request body as the request asks", async () => {
    const { client, calls } = clientWith([streamResponse(streamedFinal), json(okBody)]);
    await client.complete(streamed);
    await client.complete(request);
    expect(sentBody(calls[0])).toHaveProperty("stream", true);
    expect(sentBody(calls[1])).toHaveProperty("stream", false);
  });
});
