import { describe, expect, it } from "vitest";
import type { DiscardedReply } from "../chat/repetition.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import type { ChatRequest, ChatResult, ChatUsage } from "../chat/types.js";
import type { Pricing } from "./config.js";
import { estimateDiscardedUsage, priceFor, usageCostUsd, withPricing } from "./pricing.js";
import { reply, ScriptedModel } from "./test-support.js";

const PRICE = { inputUsdPerMTok: 0.5, cachedInputUsdPerMTok: 0.05, outputUsdPerMTok: 2 };
const TABLE: Pricing = Object.fromEntries([["priced/model", PRICE]]);

const USAGE: ChatUsage = { promptTokens: 1000, completionTokens: 500, reasoningTokens: 0, cachedTokens: 400, costUsd: null };

function request(model: string): ChatRequest {
  return {
    model,
    messages: [{ role: "user", content: "hello" }],
    reasoningEffort: "high",
    maxOutputTokens: 100,
    temperature: 0.5,
    providerRouting: { order: ["a"] },
    tools: [],
    stream: false,
  };
}

// A reply with the given usage and no content.
function resultWith(usage: ChatUsage): ChatResult {
  return { ...reply("ok"), usage };
}

describe("usageCostUsd", () => {
  it("prices the uncached prompt tokens, the cached ones and the completion tokens per million", () => {
    // 600 uncached at 0.5, 400 cached at 0.05 and 500 completion at 2, per million: 300 + 20 + 1000.
    expect(usageCostUsd(USAGE, PRICE)).toBeCloseTo(0.00132, 12);
  });

  it("counts every prompt token at the input price when none is cached", () => {
    expect(usageCostUsd({ promptTokens: 2_000_000, cachedTokens: 0, completionTokens: 0 }, PRICE)).toBeCloseTo(1, 12);
  });

  it("is zero for zero tokens, and for a free model", () => {
    expect(usageCostUsd({ promptTokens: 0, cachedTokens: 0, completionTokens: 0 }, PRICE)).toBe(0);
    const free = { inputUsdPerMTok: 0, cachedInputUsdPerMTok: 0, outputUsdPerMTok: 0 };
    expect(usageCostUsd(USAGE, free)).toBe(0);
  });

  it("never counts a negative number of uncached tokens when the cached count exceeds the prompt", () => {
    // Zero uncached tokens; the 25 cached ones at 0.05 per million.
    expect(usageCostUsd({ promptTokens: 10, cachedTokens: 25, completionTokens: 0 }, PRICE)).toBeCloseTo(0.00000125, 12);
  });
});

describe("withPricing", () => {
  it("fills in the cost of a result with no reported cost, for a model in the table", async () => {
    const inner = new ScriptedModel([resultWith(USAGE)]);
    const result = await withPricing(inner, TABLE).complete(request("priced/model"));
    expect(result.usage.costUsd).toBeCloseTo(0.00132, 12);
    expect(result.usage).toEqual({ ...USAGE, costUsd: usageCostUsd(USAGE, PRICE) });
  });

  it("keeps a cost the provider reported, even when the model is in the table", async () => {
    const reported = resultWith({ ...USAGE, costUsd: 0.042 });
    const inner = new ScriptedModel([reported]);
    const result = await withPricing(inner, TABLE).complete(request("priced/model"));
    expect(result.usage.costUsd).toBe(0.042);
  });

  it("keeps a null cost for a model that is not in the table", async () => {
    const inner = new ScriptedModel([resultWith(USAGE)]);
    const result = await withPricing(inner, TABLE).complete(request("unpriced/model"));
    expect(result.usage.costUsd).toBeNull();
  });

  it("keeps a null cost when the table is empty", async () => {
    const inner = new ScriptedModel([resultWith(USAGE)]);
    const result = await withPricing(inner, {}).complete(request("priced/model"));
    expect(result.usage.costUsd).toBeNull();
  });

  it("does not take an inherited property of the table for a model's price", async () => {
    const inner = new ScriptedModel([resultWith(USAGE)]);
    const result = await withPricing(inner, TABLE).complete(request("constructor"));
    expect(result.usage.costUsd).toBeNull();
  });

  it("leaves every other field of the result as the inner model gave it", async () => {
    const full: ChatResult = {
      ...reply("text", null, 1000, "thinking"),
      toolCalls: [{ id: "c1", name: "choose_action", arguments: '{"actionId":"a"}' }],
      finishReason: "tool_calls",
      usage: USAGE,
      latencyMs: 42,
      provider: "upstream",
      generationId: "gen-1",
      raw: { kept: true },
    };
    const inner = new ScriptedModel([full]);
    const result = await withPricing(inner, TABLE).complete(request("priced/model"));
    expect(result).toEqual({ ...full, usage: { ...USAGE, costUsd: usageCostUsd(USAGE, PRICE) } });
  });

  it("sends the request, the abort signal and the delta callback to the inner model unchanged", async () => {
    const seen: unknown[][] = [];
    const inner = {
      id: "inner",
      complete: (...args: unknown[]): Promise<ChatResult> => {
        seen.push(args);
        return Promise.resolve(resultWith(USAGE));
      },
    };
    const req = request("priced/model");
    const controller = new AbortController();
    const onDelta = (): void => undefined;
    await withPricing(inner, TABLE).complete(req, controller.signal, onDelta);
    expect(seen).toEqual([[req, controller.signal, onDelta]]);
    expect(seen[0]?.[0]).toBe(req);
    expect(seen[0]?.[1]).toBe(controller.signal);
    expect(seen[0]?.[2]).toBe(onDelta);
  });

  it("keeps the inner model's id", () => {
    expect(withPricing(new ScriptedModel([]), TABLE).id).toBe("scripted");
  });

  it("rejects when the inner model rejects", async () => {
    const inner = new ScriptedModel([new Error("connection reset")]);
    await expect(withPricing(inner, TABLE).complete(request("priced/model"))).rejects.toThrow("connection reset");
  });
});

describe("estimateDiscardedUsage", () => {
  // A reply with 400 characters of reasoning and 200 of content, aborted mid-stream unless given usage.
  function discardedWith(usage: ChatUsage | null): DiscardedReply {
    return { stream: "reasoning", reasoning: "r".repeat(400), content: "c".repeat(200), usage, finishReason: null, latencyMs: 9 };
  }

  it("keeps the provider usage of a reply that completed", () => {
    expect(estimateDiscardedUsage(request("priced/model"), discardedWith(USAGE), TABLE)).toBe(USAGE);
  });

  it("estimates a reply aborted mid-stream at three characters a token, and prices it from the table", () => {
    // 600 characters of text at 3 a token is 200 completion tokens; the 400 reasoning characters are 134.
    const sent = request("priced/model");
    const expected: ChatUsage = {
      promptTokens: estimatePromptTokens(sent.messages),
      completionTokens: 200,
      reasoningTokens: 134,
      cachedTokens: estimatePromptTokens(sent.messages),
      costUsd: null,
    };
    expected.costUsd = usageCostUsd(expected, PRICE);
    expect(estimateDiscardedUsage(sent, discardedWith(null), TABLE)).toEqual(expected);
  });

  it("counts the prompt as all cached, since the identical request is sent again", () => {
    const sent = request("priced/model");
    const usage = estimateDiscardedUsage(sent, discardedWith(null), TABLE);
    expect(usage.cachedTokens).toBe(usage.promptTokens);
    expect(usage.costUsd).toBeCloseTo(
      (usage.cachedTokens * PRICE.cachedInputUsdPerMTok + usage.completionTokens * PRICE.outputUsdPerMTok) / 1_000_000,
      12,
    );
  });

  it("estimates the prompt from the reasoning and tool calls of the history too, not only its content", () => {
    const sent: ChatRequest = {
      ...request("priced/model"),
      messages: [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: "",
          reasoning: "r".repeat(40),
          toolCalls: [{ id: "c1", name: "choose_action", arguments: "a".repeat(20) }],
        },
      ],
    };
    const usage = estimateDiscardedUsage(sent, discardedWith(null), TABLE);
    // 5 + 40 + 13 + 20 = 78 characters at 4 a token.
    expect(usage.promptTokens).toBe(19);
    expect(usage.cachedTokens).toBe(19);
  });

  it("leaves the cost null for a model the table does not price", () => {
    expect(estimateDiscardedUsage(request("unpriced/model"), discardedWith(null), TABLE).costUsd).toBeNull();
  });

  it("finds a model's price in the table only by its own key", () => {
    expect(priceFor(TABLE, "priced/model")).toEqual(PRICE);
    expect(priceFor(TABLE, "toString")).toBeUndefined();
  });
});
