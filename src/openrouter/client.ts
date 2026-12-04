import {
  buildCompletionsBody,
  CompletionsClient,
  type CompletionsDialect,
  type CompletionsUsage,
} from "../chat/completions.js";
import { wireRecord, type ClientOptions } from "../chat/transport.js";
import type { ChatRequest, ChatUsage } from "../chat/types.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const HTTP_REFERER = "https://github.com/";
const DEFAULT_APP_TITLE = "DnDG Harness";

export interface OpenRouterClientOptions extends ClientOptions {
  appTitle?: string;
}

// OpenRouter counts its cache hits under prompt_tokens_details and reports the cost of each request.
function mapUsage(usage: CompletionsUsage): ChatUsage {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.completionTokensDetails?.reasoningTokens ?? 0,
    cachedTokens: usage?.promptTokensDetails?.cachedTokens ?? 0,
    costUsd: usage?.cost ?? null,
  };
}

// The dialect carries the app title, which is per client, so it is built for each client.
function openRouterDialect(appTitle: string): CompletionsDialect {
  return {
    id: "openrouter",
    label: "OpenRouter",
    url: OPENROUTER_URL,
    requiresKey: true,
    extraHeaders: () =>
      wireRecord([
        ["X-Title", appTitle],
        ["HTTP-Referer", HTTP_REFERER],
      ]),
    effortFields: (effort) => [["reasoning", wireRecord([["effort", effort]])]],
    // Usage accounting is asked for on every request, and the provider object is the routing the request carries.
    extraBodyFields: (req: ChatRequest) => [
      ["usage", wireRecord([["include", true]])],
      ["provider", req.providerRouting],
    ],
    streamUsageOption: false,
    // An assistant message's reasoning is always sent back, with or without tools.
    reasoningField: "reasoning",
    sendReasoning: () => true,
    reportsProvider: true,
    usage: mapUsage,
    retryableFinishReasons: new Set(["error"]),
  };
}

// Builds the chat-completions body for OpenRouter. Temperature is omitted when null; stream is sent only when
// requested; tools and the tool-call history are sent in the OpenAI shape.
export function buildChatBody(req: ChatRequest): Record<string, unknown> {
  return buildCompletionsBody(openRouterDialect(DEFAULT_APP_TITLE), req);
}

// OpenRouter chat-completions over Node's global fetch. Implements ChatModel.
export class OpenRouterClient extends CompletionsClient {
  constructor(options: OpenRouterClientOptions) {
    super(openRouterDialect(options.appTitle ?? DEFAULT_APP_TITLE), options);
  }
}
