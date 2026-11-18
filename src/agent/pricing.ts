// The cost of a request from the price table (config pricing), for the backends that report no cost. A provider's reported
// cost is always kept; the table only fills in the results whose cost is null.
import type { DiscardedReply } from "../chat/repetition.js";
import type { ChatModel, ChatRequest, ChatResult, ChatUsage } from "../chat/types.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import type { ModelPrice, Pricing } from "./config.js";

const TOKENS_PER_MILLION = 1_000_000;
// The rough size of a completion token in characters, measured on a looping reply: 196k characters came to 65,536 tokens.
const OUTPUT_CHARS_PER_TOKEN = 3;

// The price of a model in the table, or undefined when the table has none for it.
export function priceFor(pricing: Pricing, model: string): ModelPrice | undefined {
  return Object.hasOwn(pricing, model) ? pricing[model] : undefined;
}

// The usage of a reply the repetition guard threw away. A reply that completed carries its own usage. One aborted mid-stream
// has none, since a provider reports usage only at the end, so it is estimated. The prompt is the request's own estimate, all
// of it cached: the request is the identical one sent again, and its prefix is the previous turn's, which the provider's cache
// serves. The completion and reasoning tokens come from the text the reply had, at OUTPUT_CHARS_PER_TOKEN characters a token.
// The cost is priced from the table, or null when the table has no price for the model.
export function estimateDiscardedUsage(request: ChatRequest, discarded: DiscardedReply, pricing: Pricing): ChatUsage {
  if (discarded.usage !== null) {
    return discarded.usage;
  }
  const promptTokens = estimatePromptTokens(request.messages);
  const usage: ChatUsage = {
    promptTokens,
    completionTokens: outputTokensOf(discarded.reasoning.length + discarded.content.length),
    reasoningTokens: outputTokensOf(discarded.reasoning.length),
    cachedTokens: promptTokens,
    costUsd: null,
  };
  const price = priceFor(pricing, request.model);
  return price === undefined ? usage : { ...usage, costUsd: usageCostUsd(usage, price) };
}

function outputTokensOf(characters: number): number {
  return Math.ceil(characters / OUTPUT_CHARS_PER_TOKEN);
}

// The cost in USD of one request's usage at a model's price: the prompt tokens not served from the cache at the input price,
// the cached prompt tokens at the cached input price, and the completion tokens at the output price.
export function usageCostUsd(
  usage: Pick<ChatUsage, "promptTokens" | "cachedTokens" | "completionTokens">,
  price: ModelPrice,
): number {
  const uncached = Math.max(0, usage.promptTokens - usage.cachedTokens);
  const cost =
    uncached * price.inputUsdPerMTok +
    usage.cachedTokens * price.cachedInputUsdPerMTok +
    usage.completionTokens * price.outputUsdPerMTok;
  return cost / TOKENS_PER_MILLION;
}

// The chat model with its missing costs filled in. A result whose usage.costUsd is null, for a request whose model is in the
// table, gets usageCostUsd of its usage. Everything else is passed through as the inner model gives it: the arguments of
// complete, the id, and every other result.
export function withPricing(model: ChatModel, pricing: Pricing): ChatModel {
  return new PricedModel(model, pricing);
}

class PricedModel implements ChatModel {
  private readonly inner: ChatModel;
  private readonly pricing: Pricing;

  constructor(inner: ChatModel, pricing: Pricing) {
    this.inner = inner;
    this.pricing = pricing;
  }

  get id(): string {
    return this.inner.id;
  }

  async complete(...args: Parameters<ChatModel["complete"]>): Promise<ChatResult> {
    const [request] = args;
    const result = await this.inner.complete(...args);
    return priced(request, result, this.pricing);
  }
}

function priced(request: ChatRequest, result: ChatResult, pricing: Pricing): ChatResult {
  const price = priceFor(pricing, request.model);
  if (result.usage.costUsd !== null || price === undefined) {
    return result;
  }
  return { ...result, usage: { ...result.usage, costUsd: usageCostUsd(result.usage, price) } };
}
