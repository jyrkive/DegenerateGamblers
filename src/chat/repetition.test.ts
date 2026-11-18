import { describe, expect, it } from "vitest";
import { mulberry32 } from "../cli/prng.js";
import {
  completeGuarded,
  repeatsAtEnd,
  RepetitionDetector,
  RepetitionError,
  serializeToolCalls,
  type DiscardedReply,
} from "./repetition.js";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult, ChatUsage, ToolCall } from "./types.js";

const LOOP = "— hmm!!! ";

// Deterministic prose: words drawn from a seeded vocabulary of a few hundred made-up words.
function prose(length: number, seed: number): string {
  const random = mulberry32(seed);
  const vocabulary: string[] = [];
  for (let index = 0; index < 400; index += 1) {
    const letters = 2 + Math.floor(random() * 8);
    let word = "";
    for (let letter = 0; letter < letters; letter += 1) {
      word += String.fromCharCode(97 + Math.floor(random() * 26));
    }
    vocabulary.push(word);
  }
  let text = "";
  while (text.length < length) {
    const word = vocabulary[Math.floor(random() * vocabulary.length)] ?? "x";
    text += `${word} `;
  }
  return text.slice(0, length);
}

// The number of characters pushed one at a time before the detector fires, or null when it never does.
function firesAt(detector: RepetitionDetector, text: string, step: number): number | null {
  for (let index = 0; index < text.length; index += step) {
    if (detector.push(text.slice(index, index + step))) {
      return Math.min(text.length, index + step);
    }
  }
  return null;
}

describe("RepetitionDetector", () => {
  it("fires within 2000 + 256 characters of a loop, and not before 2000 characters of input", () => {
    const loop = LOOP.repeat(400);
    const detector = new RepetitionDetector();
    const at = firesAt(detector, loop, 1);
    expect(at).not.toBeNull();
    expect(at).toBeGreaterThanOrEqual(2000);
    expect(at).toBeLessThanOrEqual(2000 + 256);
  });

  it("fires on a short loop of a few characters", () => {
    const detector = new RepetitionDetector();
    expect(firesAt(detector, "l' ".repeat(1000), 3)).not.toBeNull();
  });

  it("fires on a loop whose period is too long for the 2000 window and is caught by the 8000 window", () => {
    const paragraph = prose(1500, 7);
    const repeated = paragraph.repeat(8);
    const detector = new RepetitionDetector();
    const at = firesAt(detector, repeated, 1);
    expect(at).not.toBeNull();
    expect(at).toBeGreaterThanOrEqual(8000);
    expect(at).toBeLessThanOrEqual(8000 + 256);
  });

  it("never fires on a long text of varied prose", () => {
    const text = prose(50_000, 42);
    const detector = new RepetitionDetector();
    expect(firesAt(detector, text, 37)).toBeNull();
    expect(repeatsAtEnd(text)).toBe(false);
  });

  it("stays fired once it has fired", () => {
    const detector = new RepetitionDetector();
    firesAt(detector, LOOP.repeat(400), 9);
    expect(detector.push("a fresh and varied sentence about dice")).toBe(true);
  });

  it("starts again after reset: the loop has to build up its own 2000 characters", () => {
    const detector = new RepetitionDetector();
    firesAt(detector, LOOP.repeat(400), 9);
    detector.reset();
    expect(firesAt(detector, LOOP.repeat(100), 9)).toBeNull();
    expect(firesAt(detector, LOOP.repeat(400), 9)).not.toBeNull();
  });

  it("does not fire on a short text, which has no window to check", () => {
    expect(firesAt(new RepetitionDetector(), LOOP.repeat(100), 9)).toBeNull();
  });
});

describe("repeatsAtEnd", () => {
  it("is true for a complete text whose end is a loop", () => {
    expect(repeatsAtEnd(`${prose(3000, 3)}${LOOP.repeat(300)}`)).toBe(true);
  });

  it("is false for a complete text of varied prose", () => {
    expect(repeatsAtEnd(prose(3000, 5))).toBe(false);
  });

  it("is false for a loop shorter than the smallest window", () => {
    expect(repeatsAtEnd(LOOP.repeat(100))).toBe(false);
  });
});

// The fake model's behaviour for one attempt: the deltas it streams, then the result it settles with. With no result it
// waits for its abort and rejects, as a client does when the guard aborts it. ignoreAbort settles with the result even
// when aborted.
interface Attempt {
  deltas?: Partial<ChatDelta>[];
  result?: ChatResult;
  error?: Error;
  ignoreAbort?: boolean;
}

// Answers each request with the next attempt. It streams the deltas asynchronously and honours the signal it is given.
class AttemptModel implements ChatModel {
  readonly id = "attempts";
  readonly requests: ChatRequest[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  private readonly attempts: Attempt[];

  constructor(attempts: Attempt[]) {
    this.attempts = [...attempts];
  }

  async complete(req: ChatRequest, signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    this.requests.push(req);
    this.signals.push(signal);
    const attempt = this.attempts.shift();
    if (attempt === undefined) {
      throw new Error("no attempt left");
    }
    for (const delta of attempt.deltas ?? []) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (signal?.aborted === true && attempt.ignoreAbort !== true) {
        throw new Error("client aborted");
      }
      onDelta?.({ httpAttempt: delta.httpAttempt ?? 1, reasoning: delta.reasoning ?? "", content: delta.content ?? "" });
    }
    if (attempt.error !== undefined) {
      throw attempt.error;
    }
    if (attempt.result !== undefined) {
      return attempt.result;
    }
    return new Promise<ChatResult>((resolve, reject) => {
      const fail = (): void => {
        reject(new Error("client aborted"));
      };
      if (signal === undefined || signal.aborted) {
        fail();
      } else {
        signal.addEventListener("abort", fail, { once: true });
      }
    });
  }
}

const USAGE: ChatUsage = { promptTokens: 1234, completionTokens: 900, reasoningTokens: 800, cachedTokens: 1000, costUsd: 0.5 };

function completed(content: string, reasoning: string | null = null, usage: ChatUsage = USAGE): ChatResult {
  return {
    content,
    reasoning,
    toolCalls: [],
    finishReason: "stop",
    usage,
    latencyMs: 42,
    provider: null,
    generationId: null,
    raw: null,
  };
}

// The loop text cut into deltas of the given size.
function loopDeltas(count: number, size = 100, httpAttempt = 1): Partial<ChatDelta>[] {
  const text = LOOP.repeat(count);
  const deltas: Partial<ChatDelta>[] = [];
  for (let index = 0; index < text.length; index += size) {
    deltas.push({ httpAttempt, reasoning: text.slice(index, index + size) });
  }
  return deltas;
}

function request(): ChatRequest {
  return {
    model: "test/model",
    messages: [{ role: "system", content: "SYSTEM" }, { role: "user", content: "decide" }],
    reasoningEffort: "high",
    maxOutputTokens: 1000,
    temperature: null,
    providerRouting: {},
    tools: [],
    stream: true,
  };
}

function collector(): { discards: DiscardedReply[]; onDiscard: (discarded: DiscardedReply) => Promise<void> } {
  const discards: DiscardedReply[] = [];
  return {
    discards,
    onDiscard: (discarded) => {
      discards.push(discarded);
      return Promise.resolve();
    },
  };
}

describe("completeGuarded", () => {
  it("passes the call straight through when retries is null, with no detection", async () => {
    const model = new AttemptModel([{ deltas: loopDeltas(30), result: completed("done") }]);
    const { discards, onDiscard } = collector();
    const forwarded: ChatDelta[] = [];
    const signal = new AbortController().signal;
    const result = await completeGuarded(model, request(), signal, (delta) => forwarded.push(delta), null, onDiscard);
    expect(result.content).toBe("done");
    expect(model.signals[0]).toBe(signal);
    expect(forwarded).toHaveLength(loopDeltas(30).length);
    expect(discards).toHaveLength(0);
  });

  it("discards a looping attempt, sends the identical request again and returns the normal reply", async () => {
    const req = request();
    const model = new AttemptModel([
      { deltas: [{ reasoning: "first thought " }, ...loopDeltas(400)] },
      { deltas: [{ reasoning: "clean" }], result: completed("Move: a", "clean") },
    ]);
    const { discards, onDiscard } = collector();
    const forwarded: ChatDelta[] = [];
    const result = await completeGuarded(model, req, undefined, (delta) => forwarded.push(delta), 3, onDiscard);

    expect(result.content).toBe("Move: a");
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]).toBe(req);
    expect(model.requests[1]).toBe(req);
    expect(model.signals[0]).toBeDefined();

    expect(discards).toHaveLength(1);
    const [discarded] = discards;
    expect(discarded?.stream).toBe("reasoning");
    expect(discarded?.usage).toBeNull();
    expect(discarded?.finishReason).toBeNull();
    expect(discarded?.content).toBe("");
    expect(discarded?.reasoning.startsWith("first thought — hmm!!! ")).toBe(true);

    // The discarded attempt stopped before its last deltas, and the retry is shown under the next HTTP attempt.
    const firstAttempt = forwarded.filter((delta) => delta.httpAttempt === 1);
    expect(firstAttempt.length).toBeLessThan(loopDeltas(400).length);
    expect(forwarded.filter((delta) => delta.httpAttempt === 2)).toEqual([{ httpAttempt: 2, reasoning: "clean", content: "" }]);
  });

  it("raises the forwarded httpAttempt of the retry by the highest HTTP attempt the discarded one reached", async () => {
    const model = new AttemptModel([
      { deltas: [{ httpAttempt: 1, content: "Partial answer" }, ...loopDeltas(400, 100, 2)] },
      { deltas: [{ httpAttempt: 1, content: "ok" }], result: completed("ok") },
    ]);
    const { discards, onDiscard } = collector();
    const forwarded: ChatDelta[] = [];
    await completeGuarded(model, request(), undefined, (delta) => forwarded.push(delta), 1, onDiscard);

    expect(forwarded.filter((delta) => delta.content === "Partial answer")).toEqual([
      { httpAttempt: 1, reasoning: "", content: "Partial answer" },
    ]);
    expect(forwarded.filter((delta) => delta.content === "ok")).toEqual([{ httpAttempt: 3, reasoning: "", content: "ok" }]);
    // The client restarted the text on its HTTP retry, so the discarded text is the second HTTP attempt's only.
    expect(discards[0]?.content).toBe("");
    expect(discards[0]?.reasoning.startsWith(LOOP)).toBe(true);
  });

  it("throws RepetitionError once every allowed attempt has repeated itself, after discarding each one", async () => {
    const req = request();
    const model = new AttemptModel([
      { deltas: loopDeltas(400) },
      { deltas: loopDeltas(400) },
      { deltas: loopDeltas(400) },
    ]);
    const { discards, onDiscard } = collector();
    const failure = completeGuarded(model, req, undefined, undefined, 2, onDiscard);
    await expect(failure).rejects.toBeInstanceOf(RepetitionError);
    await expect(failure).rejects.toThrow("the reply repeated itself on 3 attempts in a row");
    expect(discards).toHaveLength(3);
    expect(model.requests).toHaveLength(3);
    expect(model.requests.every((sent) => sent === req)).toBe(true);
  });

  it("discards a non-streamed reply whose content repeats at its end, with its exact usage and finish reason", async () => {
    const looped = completed(`${prose(3000, 9)}${LOOP.repeat(300)}`, null, USAGE);
    const finished = { ...looped, finishReason: "length" };
    const model = new AttemptModel([{ result: finished }, { result: completed("fine") }]);
    const { discards, onDiscard } = collector();
    const result = await completeGuarded(model, { ...request(), stream: false }, undefined, undefined, 2, onDiscard);

    expect(result.content).toBe("fine");
    expect(discards).toHaveLength(1);
    expect(discards[0]).toEqual({
      stream: "content",
      reasoning: "",
      content: finished.content,
      usage: USAGE,
      finishReason: "length",
      latencyMs: 42,
    });
  });

  it("discards a reply that completes after the guard fired, with its exact usage", async () => {
    const usage: ChatUsage = { ...USAGE, costUsd: null };
    const model = new AttemptModel([
      { deltas: loopDeltas(400), result: completed("late", null, usage), ignoreAbort: true },
      { result: completed("clean") },
    ]);
    const { discards, onDiscard } = collector();
    const forwarded: ChatDelta[] = [];
    const result = await completeGuarded(model, request(), undefined, (delta) => forwarded.push(delta), 1, onDiscard);

    expect(result.content).toBe("clean");
    expect(discards).toHaveLength(1);
    expect(discards[0]?.usage).toEqual(usage);
    expect(discards[0]?.finishReason).toBe("stop");
    expect(forwarded.filter((delta) => delta.httpAttempt === 1).length).toBeLessThan(loopDeltas(400).length);
  });

  it("rethrows the error unchanged, without a discard, when the outer signal is aborted", async () => {
    const outer = new AbortController();
    const model = new AttemptModel([{ deltas: loopDeltas(400) }]);
    const { discards, onDiscard } = collector();
    let delivered = 0;
    const failure = completeGuarded(model, request(), outer.signal, () => {
      delivered += 1;
      if (delivered * 100 >= 2000) {
        outer.abort();
      }
    }, 3, onDiscard);
    await expect(failure).rejects.toThrow("client aborted");
    expect(discards).toHaveLength(0);
    expect(model.requests).toHaveLength(1);
  });

  it("rethrows any other error unchanged, without a discard", async () => {
    const error = new Error("network down");
    const model = new AttemptModel([{ error }]);
    const { discards, onDiscard } = collector();
    await expect(completeGuarded(model, request(), undefined, undefined, 3, onDiscard)).rejects.toBe(error);
    expect(discards).toHaveLength(0);
    expect(model.requests).toHaveLength(1);
  });

  it("accepts an absent onDelta and still guards a reply", async () => {
    const model = new AttemptModel([{ deltas: loopDeltas(400) }, { result: completed("ok") }]);
    const { discards, onDiscard } = collector();
    const result = await completeGuarded(model, request(), undefined, undefined, 1, onDiscard);
    expect(result.content).toBe("ok");
    expect(discards).toHaveLength(1);
  });
});

// Searches of each criteria, as the provider returns them: whole calls with their ids.
function searchCalls(criteria: string[]): ToolCall[] {
  return criteria.map((text, index) => ({
    id: `call-${String(index + 1)}`,
    name: "search_memories",
    arguments: JSON.stringify({ path: "", criteria: text }),
  }));
}

// About 300 searches alternating between two criteria, the way the looping director reply did.
function loopingCalls(): ToolCall[] {
  return searchCalls(Array.from({ length: 300 }, (item, index) => (index % 2 === 0 ? "XVIII The Moon" : "Fingerprint Card")));
}

// A completed reply with no text and the given tool calls.
function callingReply(calls: ToolCall[]): ChatResult {
  return { ...completed(""), content: null, toolCalls: calls, finishReason: "tool_calls" };
}

describe("completeGuarded: tool calls", () => {
  it("discards a completed reply whose tool calls repeat themselves, and returns the normal reply sent for the identical request", async () => {
    const req = request();
    const model = new AttemptModel([
      { result: callingReply(loopingCalls()) },
      { result: callingReply(searchCalls(["Fingerprint Card", "XVIII The Moon"])) },
    ]);
    const { discards, onDiscard } = collector();
    const result = await completeGuarded(model, req, undefined, undefined, 1, onDiscard);

    expect(result.toolCalls.map((call) => call.arguments)).toEqual([
      JSON.stringify({ path: "", criteria: "Fingerprint Card" }),
      JSON.stringify({ path: "", criteria: "XVIII The Moon" }),
    ]);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[0]).toBe(req);
    expect(model.requests[1]).toBe(req);
    expect(discards).toEqual([
      { stream: "tool_calls", reasoning: "", content: "", usage: USAGE, finishReason: "tool_calls", latencyMs: 42 },
    ]);
  });

  it("does not discard a reply of six distinct searches", async () => {
    const calls = searchCalls(Array.from({ length: 6 }, (item, index) => prose(400, index + 100)));
    const model = new AttemptModel([{ result: callingReply(calls) }]);
    const { discards, onDiscard } = collector();
    const result = await completeGuarded(model, request(), undefined, undefined, 2, onDiscard);

    expect(result.toolCalls).toHaveLength(6);
    expect(discards).toHaveLength(0);
    expect(model.requests).toHaveLength(1);
  });

  it("throws RepetitionError when every attempt's tool calls repeat themselves", async () => {
    const model = new AttemptModel([{ result: callingReply(loopingCalls()) }, { result: callingReply(loopingCalls()) }]);
    const { discards, onDiscard } = collector();
    await expect(completeGuarded(model, request(), undefined, undefined, 1, onDiscard)).rejects.toBeInstanceOf(RepetitionError);
    expect(discards.map((discarded) => discarded.stream)).toEqual(["tool_calls", "tool_calls"]);
    expect(model.requests).toHaveLength(2);
  });
});

describe("serializeToolCalls", () => {
  it("writes each call as its name and its arguments, one call a line", () => {
    expect(
      serializeToolCalls([
        { name: "search_memories", arguments: '{"path":"","criteria":"x"}' },
        { name: "read_memories", arguments: '{"paths":["a"]}' },
      ]),
    ).toBe('search_memories({"path":"","criteria":"x"})\nread_memories({"paths":["a"]})');
  });

  it("is empty for a reply with no calls", () => {
    expect(serializeToolCalls([])).toBe("");
  });
});
