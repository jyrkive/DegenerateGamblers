import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatUsage } from "../chat/types.js";
import type { Memory } from "../memory/types.js";
import {
  chunkMemories,
  MemorySearchError,
  parsePathArray,
  renderMemory,
  sampleMemories,
  searchMemories,
  searchUserMessage,
  type SearchModel,
  type SearchReply,
} from "./memory-search.js";

const USAGE: ChatUsage = { promptTokens: 10, completionTokens: 2, reasoningTokens: 0, cachedTokens: 0, costUsd: 0.001 };
const SYSTEM = "You search memories.";
const REASK = "Reply with only the JSON array of the matching paths. No other text.";

function memory(path: string, overrides: Partial<Memory> = {}): Memory {
  return {
    path,
    title: `Title of ${path}`,
    text: `Text of ${path}`,
    conditions: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    authorRunId: null,
    authorModel: null,
    ...overrides,
  };
}

// A model that answers from a script in order. A string is a reply; an Error is thrown. It records every request.
function scripted(script: (string | Error)[]): SearchModel & { calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  return {
    calls,
    complete(messages: readonly ChatMessage[]): Promise<SearchReply> {
      calls.push([...messages]);
      const next = script.shift();
      if (next === undefined) {
        return Promise.reject(new Error("the script has no reply left"));
      }
      if (next instanceof Error) {
        return Promise.reject(next);
      }
      return Promise.resolve({ text: next, usage: USAGE });
    },
  };
}

// The chunk size that holds exactly the two memories, side by side.
function pairSize(first: Memory | undefined, second: Memory | undefined): number {
  return renderMemory(first ?? memory("a")).length + 2 + renderMemory(second ?? memory("b")).length;
}

function options(model: SearchModel, chunkChars = 100000): { model: SearchModel; systemPrompt: string; chunkChars: number } {
  return { model, systemPrompt: SYSTEM, chunkChars };
}

describe("chunkMemories", () => {
  const a = memory("a");
  const b = memory("b");
  const c = memory("c");
  // The chunk size of two memories side by side: their rendered texts and the blank line between them.
  const pair = pairSize(a, b);

  it("gives no chunks for no memories", () => {
    expect(chunkMemories([], 100)).toEqual([]);
  });

  it("keeps memories together while their texts and the blank line between them fit exactly", () => {
    expect(chunkMemories([a, b, c], pair)).toEqual([[a, b], [c]]);
  });

  it("starts a new chunk one character too early", () => {
    expect(chunkMemories([a, b, c], pair - 1)).toEqual([[a], [b], [c]]);
  });

  it("sends a memory longer than the chunk size alone, between the chunks around it", () => {
    const big = memory("big", { text: "x".repeat(500) });
    expect(chunkMemories([a, big, b], 100)).toEqual([[a], [big], [b]]);
    expect(chunkMemories([big], 100)).toEqual([[big]]);
  });

  it("keeps the order of the memories", () => {
    expect(chunkMemories([c, a, b], 10000)).toEqual([[c, a, b]]);
  });
});

// A random number source that gives the same numbers for the same seed: the Park-Miller generator. The seed is positive.
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

// A random number source that gives the numbers in turn, then starts again.
function sequenced(numbers: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = numbers[index % numbers.length] ?? 0;
    index += 1;
    return value;
  };
}

// The rendered size of a sample as chunkMemories measures it: the texts joined by a blank line.
function sampleSize(memories: readonly Memory[]): number {
  return memories.reduce((size, item, index) => size + (index > 0 ? 2 : 0) + renderMemory(item).length, 0);
}

describe("sampleMemories", () => {
  const a = memory("a");
  const b = memory("b");
  const c = memory("c");
  const big = memory("big", { text: "x".repeat(500) });

  it("keeps every memory with text, in the order given, when they all fit", () => {
    const parent = memory("cards", { text: "" });
    expect(sampleMemories([c, parent, a, b], 100000, () => 0.5)).toEqual([c, a, b]);
  });

  it("gives no memories for no memories, or for memories that all have empty text", () => {
    expect(sampleMemories([], 100, () => 0.5)).toEqual([]);
    expect(sampleMemories([memory("cards", { text: "" })], 100, () => 0.5)).toEqual([]);
  });

  it("keeps the sample within the budget, measured as chunkMemories measures it", () => {
    const memories = [a, b, c, big, memory("d"), memory("e", { text: "y".repeat(120) })];
    for (const budget of [50, 150, 300, 600, 1000]) {
      const sample = sampleMemories(memories, budget, seededRandom(budget));
      expect(sampleSize(sample)).toBeLessThanOrEqual(budget);
    }
  });

  it("takes a sample that fits its budget in one chunk of that size", () => {
    const memories = [a, b, c, memory("d"), memory("e")];
    const budget = pairSize(a, b) + 1;
    const sample = sampleMemories(memories, budget, seededRandom(7));
    expect(sample.length).toBeGreaterThan(0);
    expect(chunkMemories(sample, budget)).toHaveLength(1);
  });

  it("takes at least one memory, even one longer than the budget", () => {
    expect(sampleMemories([big], 10, () => 0.5)).toEqual([big]);
    expect(sampleMemories([a, big], 1, () => 0.5)).toHaveLength(1);
  });

  it("skips a memory that would overflow and still takes a later one that fits", () => {
    // The numbers are drawn in the order given, so the shuffled order is a, big, b. a is taken, big overflows and is
    // skipped, and b still fits within the budget of a and b side by side.
    const sample = sampleMemories([a, big, b], pairSize(a, b), sequenced([0.1, 0.2, 0.3]));
    expect(sample).toEqual([a, b]);
  });

  it("gives the same sample for the same numbers, and a fixed sample for a rng that always gives the same number", () => {
    const memories = [a, b, c, memory("d"), memory("e"), memory("f")];
    const budget = pairSize(a, b);
    expect(sampleMemories(memories, budget, seededRandom(42))).toEqual(
      sampleMemories(memories, budget, seededRandom(42)),
    );
    expect(sampleMemories(memories, budget, () => 0)).toEqual([a, b]);
  });

  it("draws from the memories in a shuffled order, so the samples differ between random numbers", () => {
    const memories = [a, b, c, memory("d"), memory("e"), memory("f")];
    const budget = pairSize(a, b);
    const samples = new Set<string>();
    for (let seed = 1; seed <= 20; seed += 1) {
      samples.add(sampleMemories(memories, budget, seededRandom(seed)).map((item) => item.path).join(","));
    }
    expect(samples.size).toBeGreaterThan(1);
  });
});

describe("parsePathArray", () => {
  it("reads a bare JSON array of paths", () => {
    expect(parsePathArray('["cards/a", "cards/b"]')).toEqual(["cards/a", "cards/b"]);
  });

  it("reads an array inside a code fence", () => {
    expect(parsePathArray('```json\n["cards/a"]\n```')).toEqual(["cards/a"]);
  });

  it("reads an array wrapped in prose, skipping a bracket that is not JSON", () => {
    expect(parsePathArray('I checked [carefully]. Matches: ["cards/a"]. Done.')).toEqual(["cards/a"]);
  });

  it("does not count a bracket inside a string", () => {
    expect(parsePathArray('["cards/a]b", "x"]')).toEqual(["cards/a]b", "x"]);
  });

  it("reads an empty array as no matches", () => {
    expect(parsePathArray("No matches: []")).toEqual([]);
  });

  it("returns null when there is no array, or the array is not a list of strings", () => {
    expect(parsePathArray("none of them match")).toBeNull();
    expect(parsePathArray('{"paths": "a"}')).toBeNull();
    expect(parsePathArray("[1, 2]")).toBeNull();
    expect(parsePathArray('["a", null]')).toBeNull();
    expect(parsePathArray('["unclosed"')).toBeNull();
  });
});

describe("searchUserMessage", () => {
  it("gives the memories of the chunk, then the criteria", () => {
    const message = searchUserMessage("mention Hearts", [memory("cards/a")]);
    expect(message).toBe(["## Memories", renderMemory(memory("cards/a")), "## Criteria", "mention Hearts"].join("\n\n"));
  });

  it("gives the same text before the criteria for every search of one chunk, so the chunk is a shared prefix", () => {
    const chunk = [memory("cards/a"), memory("cards/b")];
    const first = searchUserMessage("mention Hearts", chunk);
    const second = searchUserMessage("mention Spades", chunk);
    const prefix = first.slice(0, first.indexOf("## Criteria"));
    expect(second.startsWith(prefix)).toBe(true);
    expect(second.slice(prefix.length)).toBe("## Criteria\n\nmention Spades");
  });
});

describe("searchMemories", () => {
  it("makes no request for an empty subtree", async () => {
    const model = scripted([]);
    expect(await searchMemories([], "match anything", options(model))).toEqual({ paths: [], exchanges: [] });
    expect(model.calls).toEqual([]);
  });

  it("makes no request when no memory has text, and leaves the empty parents out", async () => {
    const model = scripted([]);
    const parents = [memory("cards", { text: "" }), memory("cards/sub", { text: "" })];
    expect(await searchMemories(parents, "match anything", options(model))).toEqual({ paths: [], exchanges: [] });
    expect(model.calls).toEqual([]);
  });

  it("sends the system prompt and a user message with the criteria and each memory's path, title, conditions and text", async () => {
    const model = scripted(['["cards/a"]']);
    const cards = [
      memory("cards", { text: "" }),
      memory("cards/a", { conditions: [{ kind: "card_owned", id: "185" }, { kind: "always", id: null }] }),
    ];
    const result = await searchMemories(cards, "mention Hearts", options(model));

    expect(result.paths).toEqual(["cards/a"]);
    expect(model.calls).toHaveLength(1);
    const [system, user] = model.calls[0] ?? [];
    expect(system).toEqual({ role: "system", content: SYSTEM });
    expect(user?.role).toBe("user");
    expect(user?.content).toContain("mention Hearts");
    expect(user?.content).toContain("### cards/a: Title of cards/a\nConditions: card_owned:185, always\n\nText of cards/a");
    expect(user?.content).not.toContain("### cards:");
  });

  it("records one exchange per request, with the messages, the reply and the usage", async () => {
    const model = scripted(['["a"]']);
    const result = await searchMemories([memory("a")], "criteria", options(model));
    expect(result.exchanges).toEqual([
      { chunk: 0, attempt: 1, messages: model.calls[0], reply: '["a"]', usage: USAGE },
    ]);
  });

  it("splits the memories into one request per chunk and merges the results, deduplicated in order", async () => {
    const memories = [memory("a"), memory("b"), memory("c")];
    const model = scripted(['["b", "a"]', '["a", "c"]']);
    const result = await searchMemories(memories, "criteria", options(model, pairSize(memories[0], memories[1])));

    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]?.[1]?.content).toContain("### a:");
    expect(model.calls[0]?.[1]?.content).toContain("### b:");
    expect(model.calls[0]?.[1]?.content).not.toContain("### c:");
    expect(model.calls[1]?.[1]?.content).toContain("### c:");
    expect(result.paths).toEqual(["b", "a", "c"]);
    expect(result.exchanges.map((exchange) => exchange.chunk)).toEqual([0, 1]);
  });

  it("drops paths that are not among the memories given", async () => {
    const model = scripted(['["a", "ghost", "cards", "a/child"]']);
    const memories = [memory("a"), memory("cards", { text: "" })];
    const result = await searchMemories(memories, "criteria", options(model));
    expect(result.paths).toEqual(["a"]);
  });

  it("re-asks once with the reply and a request for only the JSON array, then takes the answer", async () => {
    const model = scripted(["I think the first one.", '["a"]']);
    const result = await searchMemories([memory("a")], "criteria", options(model));

    expect(result.paths).toEqual(["a"]);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1]).toEqual([
      ...(model.calls[0] ?? []),
      { role: "assistant", content: "I think the first one." },
      { role: "user", content: REASK },
    ]);
    expect(result.exchanges.map((exchange) => exchange.attempt)).toEqual([1, 2]);
    expect(result.exchanges[1]?.messages).toEqual(model.calls[1]);
  });

  it("fails with a MemorySearchError after a second reply with no array, and keeps the exchanges", async () => {
    const model = scripted(["no array", "still none"]);
    const error = await searchMemories([memory("a")], "criteria", options(model)).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MemorySearchError);
    expect((error as MemorySearchError).message).toContain("chunk 1");
    expect(model.calls).toHaveLength(2);
    expect((error as MemorySearchError).exchanges.map((exchange) => exchange.reply)).toEqual(["no array", "still none"]);
  });

  it("keeps the exchanges of the chunks that finished before a later chunk failed", async () => {
    const memories = [memory("a"), memory("b")];
    const model = scripted(['["a"]', "garbage", "garbage"]);
    const error = await searchMemories(memories, "criteria", options(model, pairSize(memories[0], memories[1]) - 1)).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(MemorySearchError);
    expect((error as MemorySearchError).message).toContain("chunk 2");
    expect((error as MemorySearchError).exchanges.map((exchange) => [exchange.chunk, exchange.attempt])).toEqual([
      [0, 1],
      [1, 1],
      [1, 2],
    ]);
  });

  it("wraps a model error in a MemorySearchError with the model's error as its cause", async () => {
    const failure = new Error("network down");
    const model = scripted(['["a"]', failure]);
    const memories = [memory("a"), memory("b")];
    const error = await searchMemories(memories, "criteria", options(model, pairSize(memories[0], memories[1]) - 1)).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(MemorySearchError);
    expect((error as MemorySearchError).message).toBe("network down");
    expect((error as MemorySearchError).cause).toBe(failure);
    expect((error as MemorySearchError).exchanges).toHaveLength(1);
  });

  it("sends a memory longer than the chunk size alone, in its own request", async () => {
    const big = memory("big", { text: "x".repeat(400) });
    const model = scripted(['["big"]']);
    const result = await searchMemories([big], "criteria", options(model, 100));
    expect(model.calls).toHaveLength(1);
    expect(result.paths).toEqual(["big"]);
  });

  it("records usage as null when the provider reported none", async () => {
    const model: SearchModel = {
      complete: (): Promise<SearchReply> => Promise.resolve({ text: "[]", usage: null }),
    };
    const result = await searchMemories([memory("a")], "criteria", options(model));
    expect(result.exchanges[0]?.usage).toBeNull();
    expect(result.paths).toEqual([]);
  });
});
