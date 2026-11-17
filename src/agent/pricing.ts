// The cost of a request from the price table (config pricing), for the backends that report no cost. A provider's reported
// cost is always kept; the table only fills in the results whose cost is null.
import type { ChatModel, ChatRequest, ChatResult, ChatUsage } from "../chat/types.js";
import type { ModelPrice, Pricing } from "./config.js";

const TOKENS_PER_MILLION = 1_000_000;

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
  const price = Object.hasOwn(pricing, request.model) ? pricing[request.model] : undefined;
  if (result.usage.costUsd !== null || price === undefined) {
    return result;
  }
  return { ...result, usage: { ...result.usage, costUsd: usageCostUsd(result.usage, price) } };
}
