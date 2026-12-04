import {
  buildCompletionsBody,
  CompletionsClient,
  type CompletionsDialect,
  type CompletionsUsage,
} from "../chat/completions.js";
import type { ClientOptions } from "../chat/transport.js";
import type { ChatRequest, ChatUsage } from "../chat/types.js";

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

// Finish reasons that mean the turn failed rather than ended, and are worth another attempt.
const RETRYABLE_FINISH_REASONS = new Set(["insufficient_system_resource", "aborted"]);

// The reasoning_effort values the DeepSeek API accepts. The harness's richer scale is folded onto it.
function wireReasoningEffort(effort: string): "max" | "high" | "low" | "none" {
  switch (effort) {
    case "max":
      return "max";
    case "xhigh":
    case "high":
    case "medium":
      return "high";
    case "low":
    case "minimal":
      return "low";
    case "none":
      return "none";
    default:
      throw new Error(`unknown reasoning effort "${effort}"`);
  }
}

// DeepSeek counts its cache hits in prompt_cache_hit_tokens, and reports no cost.
function mapUsage(usage: CompletionsUsage): ChatUsage {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.completionTokensDetails?.reasoningTokens ?? 0,
    cachedTokens: usage?.promptCacheHitTokens ?? usage?.promptTokensDetails?.cachedTokens ?? 0,
    costUsd: null,
  };
}

const DEEPSEEK_DIALECT: CompletionsDialect = {
  id: "deepseek",
  label: "DeepSeek",
  url: DEEPSEEK_URL,
  requiresKey: true,
  extraHeaders: () => ({}),
  effortFields: (effort) => [["reasoning_effort", wireReasoningEffort(effort)]],
  extraBodyFields: () => [],
  streamUsageOption: true,
  // A message's reasoning is sent back as reasoning_content only while tools are offered, which is the thinking-mode
  // rule with tool calls.
  reasoningField: "reasoning_content",
  sendReasoning: (toolsOn) => toolsOn,
  reportsProvider: false,
  usage: mapUsage,
  retryableFinishReasons: RETRYABLE_FINISH_REASONS,
};

// Builds the chat-completions body for DeepSeek.
export function buildChatBody(req: ChatRequest): Record<string, unknown> {
  return buildCompletionsBody(DEEPSEEK_DIALECT, req);
}

// DeepSeek chat-completions over Node's global fetch. Implements ChatModel.
export class DeepSeekClient extends CompletionsClient {
  constructor(options: ClientOptions) {
    super(DEEPSEEK_DIALECT, options);
  }
}
