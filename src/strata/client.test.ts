import { describe, expect, it } from "vitest";
import type { ChatDelta, ChatRequest } from "../chat/types.js";
import { abortableFetch, fakeFetch, json, sse, streamResponse, type Call } from "../chat/client-test-support.js";
import { ChatApiError } from "../chat/transport.js";
import { buildChatBody, checkStrataServer, StrataClient } from "./client.js";

// The server needs no key, so the tests build the client with an empty one unless they check the header.
const KEY = "sk-or-test-secret-value";
const EVENT_STREAM = "text/event-stream; charset=utf-8";
const ENDPOINT = "http://127.0.0.1:8080/v1/chat/completions";
const MODELS_ENDPOINT = "http://127.0.0.1:8080/v1/models";

// The API's wire names are snake_case. Objects with those names are built from pairs, as the client does.
function wire(pairs: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(pairs);
}

const request: ChatRequest = {
  model: "qwen4-35b-a3b-compact",
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
  ],
  reasoningEffort: "high",
  maxOutputTokens: 32768,
  temperature: null,
  providerRouting: wire([["require_parameters", true]]),
  tools: [],
  stream: false,
};

const toolSpec = { name: "choose_action", description: "Choose one action", parameters: { type: "object" } };

function clientWith(
  answers: (Response | Error)[],
  apiKey = "",
  httpRetries = 2,
): { client: StrataClient; calls: Call[]; sleeps: number[] } {
  const { fn, calls } = fakeFetch(answers);
  const sleeps: number[] = [];
  const client = new StrataClient({
    apiKey,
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

const usageBody = wire([
  ["prompt_tokens", 100],
  ["completion_tokens", 5],
  ["prompt_tokens_details", wire([["cached_tokens", 70]])],
  ["completion_tokens_details", wire([["reasoning_tokens", 3]])],
]);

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
  ["usage", usageBody],
]);

describe("buildChatBody", () => {
  it("folds every reasoning effort onto the Strata levels and rejects any other value", () => {
    const cases: [string, string][] = [
      ["max", "xhigh"],
      ["xhigh", "xhigh"],
      ["high", "high"],
      ["medium", "high"],
      ["low", "low"],
      ["minimal", "off"],
      ["none", "off"],
    ];
    for (const [effort, wireEffort] of cases) {
      expect(buildChatBody({ ...request, reasoningEffort: effort })).toHaveProperty("reasoning_effort", wireEffort);
    }
    expect(() => buildChatBody({ ...request, reasoningEffort: "extreme" })).toThrow(/unknown reasoning effort/);
  });

  it("sends the model, the output token limit and no field the server does not take", () => {
    const body = buildChatBody(request);
    expect(body.model).toBe("qwen4-35b-a3b-compact");
    expect(body.max_tokens).toBe(32768);
    expect(Object.keys(body).sort()).toEqual(["max_tokens", "messages", "model", "reasoning_effort"]);
  });

  it("sends reasoning_content with the tools offered, and without them", () => {
    const messages = [{ role: "assistant" as const, content: "answer", reasoning: "earlier thoughts" }];
    expect(buildChatBody({ ...request, messages }).messages).toEqual([
      wire([
        ["role", "assistant"],
        ["content", "answer"],
        ["reasoning_content", "earlier thoughts"],
      ]),
    ]);
    expect(buildChatBody({ ...request, tools: [toolSpec], messages }).messages).toEqual([
      wire([
        ["role", "assistant"],
        ["content", "answer"],
        ["reasoning_content", "earlier thoughts"],
      ]),
    ]);
  });

  it("omits temperature when null and includes it when set", () => {
    expect(buildChatBody(request)).not.toHaveProperty("temperature");
    expect(buildChatBody({ ...request, temperature: 0.5 })).toHaveProperty("temperature", 0.5);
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
});

describe("StrataClient endpoint and headers", () => {
  it("posts to the local chat-completions URL with no Authorization header when the key is empty", async () => {
    const { client, calls } = clientWith([json(okBody)]);
    await client.complete(request);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(ENDPOINT);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toEqual(wire([["Content-Type", "application/json"]]));
  });

  it("sends the key as a Bearer token when one is given", async () => {
    const { client, calls } = clientWith([json(okBody)], KEY);
    await client.complete(request);
    expect(calls[0]?.init.headers).toEqual(
      wire([
        ["Authorization", `Bearer ${KEY}`],
        ["Content-Type", "application/json"],
      ]),
    );
  });

  it("returns an HTTP error message unmangled when the key is empty", async () => {
    const { client, calls } = clientWith([json({ error: { message: 'context "229376" exceeded (try again)' } }, 400)]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatApiError);
    expect((error as ChatApiError).status).toBe(400);
    expect((error as ChatApiError).message).toBe('Strata returned HTTP 400: context "229376" exceeded (try again)');
    expect(calls).toHaveLength(1);
  });
});

describe("StrataClient replies", () => {
  it("maps the usage, with the cached tokens and a cost of 0", async () => {
    const { client } = clientWith([json(okBody)]);
    const result = await client.complete(request);
    expect(result.content).toBe('{"actionId":"a"}');
    expect(result.reasoning).toBe("thinking");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      promptTokens: 100,
      completionTokens: 5,
      reasoningTokens: 3,
      cachedTokens: 70,
      costUsd: 0,
    });
    expect(result.provider).toBeNull();
    expect(result.generationId).toBe("gen-1");
    expect(result.raw).toEqual(okBody);
  });

  it("reports zero usage and a cost of 0 when the reply has no usage object", async () => {
    const { client } = clientWith([json({ id: "gen-2", choices: [{ message: { content: "x" } }] })]);
    const result = await client.complete(request);
    expect(result.usage).toEqual({ promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, costUsd: 0 });
  });

  it("names the Strata label in the error for a body with no choices", async () => {
    const { client } = clientWith([json({ unexpected: true })]);
    const error: unknown = await client.complete(request).catch((caught: unknown) => caught);
    expect((error as ChatApiError).message).toBe("Strata response has no choices");
  });
});

// The JSON body the client sent in a call.
function sentBody(call: Call | undefined): Record<string, unknown> {
  const text = typeof call?.init.body === "string" ? call.init.body : "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

const streamedUsage = wire([
  ["prompt_tokens", 210],
  ["completion_tokens", 9],
  ["prompt_tokens_details", wire([["cached_tokens", 128]])],
  ["completion_tokens_details", wire([["reasoning_tokens", 4]])],
]);

// The stream the server writes: keep-alive comments while the prompt is read, a role-only first chunk, reasoning and
// content deltas, and a last chunk with the usage and no choices.
const streamedText =
  ": keep-alive\n\n" +
  sse(
    '{"id":"gen-s","choices":[{"delta":{"role":"assistant"}}]}',
    '{"id":"gen-s","choices":[{"delta":{"reasoning_content":"Think "}}]}',
    '{"id":"gen-s","choices":[{"delta":{"content":"Hi \u{1F642}","reasoning_content":"more"}}]}',
    '{"id":"gen-s","choices":[{"delta":{},"finish_reason":"stop"}]}',
    `{"id":"gen-s","choices":[],"usage":${JSON.stringify(streamedUsage)}}`,
    "[DONE]",
  ) + "\n";

describe("StrataClient streaming", () => {
  const streamed: ChatRequest = { ...request, stream: true };

  it("assembles the reply and usage from chunks split at any byte, past the keep-alive lines", async () => {
    for (const chunkSize of [1, 3, 64]) {
      const { client } = clientWith([streamResponse(streamedText, EVENT_STREAM, chunkSize)]);
      const deltas: ChatDelta[] = [];
      const result = await client.complete(streamed, undefined, (delta) => {
        deltas.push(delta);
      });
      expect(result.content).toBe("Hi \u{1F642}");
      expect(result.reasoning).toBe("Think more");
      expect(result.finishReason).toBe("stop");
      expect(result.generationId).toBe("gen-s");
      expect(result.usage).toEqual({
        promptTokens: 210,
        completionTokens: 9,
        reasoningTokens: 4,
        cachedTokens: 128,
        costUsd: 0,
      });
      expect(deltas).toEqual([
        { httpAttempt: 1, reasoning: "Think ", content: "" },
        { httpAttempt: 1, reasoning: "more", content: "Hi \u{1F642}" },
      ]);
    }
  });

  it("assembles streamed tool calls from a name-and-id fragment and its argument pieces", async () => {
    const text = sse(
      '{"id":"gen-t","choices":[{"delta":{"role":"assistant"}}]}',
      '{"id":"gen-t","choices":[{"delta":{"reasoning_content":"Let me think"}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function",' +
        '"function":{"name":"choose_action","arguments":""}}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"actionId\\""}}]}}]}',
      '{"id":"gen-t","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":":\\"a\\"}"}}]},' +
        '"finish_reason":"tool_calls"}]}',
      `{"id":"gen-t","choices":[],"usage":${JSON.stringify(streamedUsage)}}`,
      "[DONE]",
    );
    const { client } = clientWith([streamResponse(text, EVENT_STREAM, 4)]);
    const result = await client.complete({ ...streamed, tools: [toolSpec] });
    expect(result.content).toBeNull();
    expect(result.reasoning).toBe("Let me think");
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([{ id: "call-1", name: "choose_action", arguments: '{"actionId":"a"}' }]);
    expect(result.usage.cachedTokens).toBe(128);
  });

  it("sends stream and stream_options only when the request asks for them", async () => {
    const { client, calls } = clientWith([streamResponse(streamedText, EVENT_STREAM), json(okBody)]);
    await client.complete(streamed);
    await client.complete(request);
    expect(sentBody(calls[0])).toHaveProperty("stream", true);
    expect(sentBody(calls[0])).toHaveProperty("stream_options", wire([["include_usage", true]]));
    expect(sentBody(calls[1])).not.toHaveProperty("stream");
    expect(sentBody(calls[1])).not.toHaveProperty("stream_options");
  });

  it("stops at once when the caller aborts mid-stream", async () => {
    const controller = new AbortController();
    const client = new StrataClient({
      apiKey: "",
      requestTimeoutMs: 5000,
      httpRetries: 2,
      fetchFn: abortableFetch(sse('{"choices":[{"delta":{"content":"a"}}]}'), "text/event-stream"),
      sleep: () => Promise.resolve(),
    });
    const error: unknown = await client
      .complete(streamed, controller.signal, () => {
        controller.abort();
      })
      .catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("AbortError");
    expect((error as Error).message).toBe("Strata request aborted");
  });
});

describe("checkStrataServer", () => {
  it("reads the model ids and the context size of the first model", async () => {
    const { fn, calls } = fakeFetch([
      json({ object: "list", data: [wire([["id", "qwen4-35b-a3b-compact"], ["max_model_len", 229376]])] }),
    ]);
    const info = await checkStrataServer({ timeoutMs: 1000, fetchFn: fn });
    expect(info).toEqual({ modelIds: ["qwen4-35b-a3b-compact"], contextTokens: 229376 });
    expect(calls[0]?.url).toBe(MODELS_ENDPOINT);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("falls back to context_length and then meta.n_ctx for the context size", async () => {
    const byLength = fakeFetch([json({ data: [wire([["id", "m"], ["context_length", 4096]])] })]);
    expect(await checkStrataServer({ timeoutMs: 1000, fetchFn: byLength.fn })).toEqual({
      modelIds: ["m"],
      contextTokens: 4096,
    });
    const byMeta = fakeFetch([json({ data: [wire([["id", "m"], ["meta", wire([["n_ctx", 8192]])]])] })]);
    expect(await checkStrataServer({ timeoutMs: 1000, fetchFn: byMeta.fn })).toEqual({
      modelIds: ["m"],
      contextTokens: 8192,
    });
  });

  it("accepts an empty model list, which is no model loaded, with an unknown context", async () => {
    const { fn } = fakeFetch([json({ object: "list", data: [] })]);
    expect(await checkStrataServer({ timeoutMs: 1000, fetchFn: fn })).toEqual({ modelIds: [], contextTokens: null });
  });

  it("throws with a null status when nothing answers", async () => {
    const { fn } = fakeFetch([new TypeError("fetch failed")]);
    const error: unknown = await checkStrataServer({ timeoutMs: 1000, fetchFn: fn }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatApiError);
    expect((error as ChatApiError).status).toBeNull();
    expect((error as ChatApiError).message).toBe("Strata did not answer: fetch failed");
  });

  it("throws with a null status when the server does not answer within the timeout", async () => {
    const hanging: typeof fetch = (input, init) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
        });
      });
    const error: unknown = await checkStrataServer({ timeoutMs: 20, fetchFn: hanging }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatApiError);
    expect((error as ChatApiError).status).toBeNull();
    expect((error as ChatApiError).message).toContain("Strata did not answer");
  });

  it("throws with the status when the answer is not a 200", async () => {
    const { fn } = fakeFetch([json({ error: "loading" }, 503)]);
    const error: unknown = await checkStrataServer({ timeoutMs: 1000, fetchFn: fn }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatApiError);
    expect((error as ChatApiError).status).toBe(503);
    expect((error as ChatApiError).message).toBe("Strata returned HTTP 503");
  });

  it("throws when the body is not JSON or not the models shape", async () => {
    const notJson = fakeFetch([new Response("nope", { status: 200 })]);
    const notJsonError: unknown = await checkStrataServer({ timeoutMs: 1000, fetchFn: notJson.fn }).catch(
      (caught: unknown) => caught,
    );
    expect((notJsonError as ChatApiError).message).toBe("Strata returned a body that is not JSON");
    const wrongShape = fakeFetch([json({ models: [] })]);
    const shapeError: unknown = await checkStrataServer({ timeoutMs: 1000, fetchFn: wrongShape.fn }).catch(
      (caught: unknown) => caught,
    );
    expect((shapeError as ChatApiError).message).toBe("Strata returned an unexpected response shape");
  });
});
