import { z } from "zod";
import {
  buildCompletionsBody,
  CompletionsClient,
  type CompletionsDialect,
  type CompletionsUsage,
} from "../chat/completions.js";
import { camelizeKeys, ChatApiError, errorMessage, type ClientOptions } from "../chat/transport.js";
import type { ChatRequest, ChatUsage } from "../chat/types.js";

// The Strata model server on this machine (architecture.md section 5.18). The server needs no key.
export const STRATA_BASE_URL = "http://127.0.0.1:8080/v1";

// The reasoning_effort values the Strata chat template takes. The harness's scale is folded onto them, and the server
// answers 400 to any other word.
function wireReasoningEffort(effort: string): "xhigh" | "high" | "low" | "off" {
  switch (effort) {
    case "max":
    case "xhigh":
      return "xhigh";
    case "high":
    case "medium":
      return "high";
    case "low":
      return "low";
    case "minimal":
    case "none":
      return "off";
    default:
      throw new Error(`unknown reasoning effort "${effort}"`);
  }
}

// The server is local, so its replies carry no cost: the cost is 0 rather than unknown.
function mapUsage(usage: CompletionsUsage): ChatUsage {
  return {
    promptTokens: usage?.promptTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.completionTokensDetails?.reasoningTokens ?? 0,
    cachedTokens: usage?.promptTokensDetails?.cachedTokens ?? 0,
    costUsd: 0,
  };
}

const STRATA_DIALECT: CompletionsDialect = {
  id: "strata",
  label: "Strata",
  url: `${STRATA_BASE_URL}/chat/completions`,
  requiresKey: false,
  extraHeaders: () => ({}),
  effortFields: (effort) => [["reasoning_effort", wireReasoningEffort(effort)]],
  extraBodyFields: () => [],
  streamUsageOption: true,
  reasoningField: "reasoning_content",
  // Strata's template keeps earlier reasoning (preserve_thinking), so it is sent back with or without tools.
  sendReasoning: () => true,
  reportsProvider: false,
  usage: mapUsage,
  // The server has no finish reason that asks for another attempt.
  retryableFinishReasons: new Set(),
};

// Builds the chat-completions body for Strata.
export function buildChatBody(req: ChatRequest): Record<string, unknown> {
  return buildCompletionsBody(STRATA_DIALECT, req);
}

// Strata chat-completions over Node's global fetch. Implements ChatModel.
export class StrataClient extends CompletionsClient {
  constructor(options: ClientOptions) {
    super(STRATA_DIALECT, options);
  }
}

export interface StrataServerInfo {
  modelIds: string[];
  // The context size of the first model the server lists, or null when it reports none (or lists no model).
  contextTokens: number | null;
}

// The reply of GET /v1/models. Only the fields the check reads are named; the rest of each entry is ignored.
const modelsSchema = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string(),
      maxModelLen: z.number().nullish(),
      contextLength: z.number().nullish(),
      meta: z.looseObject({ nCtx: z.number().nullish() }).nullish(),
    }),
  ),
});

// Asks the server which models it serves and their context size. An empty list is an answer: no model is loaded. Throws
// a ChatApiError with a null status when nothing answers in time, and with the status when the answer is not a 200.
export async function checkStrataServer(options: {
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<StrataServerInfo> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  let response: Response;
  let text: string;
  try {
    response = await fetchFn(`${STRATA_BASE_URL}/models`, {
      method: "GET",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    text = await response.text();
  } catch (error: unknown) {
    throw new ChatApiError(`Strata did not answer: ${errorMessage(error)}`, null);
  }
  if (response.status !== 200) {
    throw new ChatApiError(`Strata returned HTTP ${String(response.status)}`, response.status);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ChatApiError("Strata returned a body that is not JSON", 200);
  }
  const parsed = modelsSchema.safeParse(camelizeKeys(json));
  if (!parsed.success) {
    throw new ChatApiError("Strata returned an unexpected response shape", 200);
  }
  const entries = parsed.data.data;
  const first = entries[0];
  return {
    modelIds: entries.map((entry) => entry.id),
    contextTokens: first?.maxModelLen ?? first?.contextLength ?? first?.meta?.nCtx ?? null,
  };
}
