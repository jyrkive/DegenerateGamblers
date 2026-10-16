export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  // Assistant messages only: the model's reasoning text, kept in the history when includeReasoningInHistory is set.
  reasoning?: string;
}

export interface ResponseSchemaSpec {
  name: string;
  schema: object;
}

export interface ChatRequest {
  model: string;
  messages: readonly ChatMessage[];
  reasoningEffort: string;
  maxOutputTokens: number;
  // Omitted from the wire request when null.
  temperature: number | null;
  providerRouting: Record<string, unknown>;
  // Null sends no response_format; the answer is then parsed from the text alone.
  responseSchema: ResponseSchemaSpec | null;
  // Asks for a server-sent event stream. Only the wire request changes; the result is the same.
  stream: boolean;
}

// The text that arrived in one streamed chunk. Either text may be empty. httpAttempt is 1 for the first HTTP attempt
// and goes up with each retry, so a listener can discard the partial text of a failed attempt.
export interface ChatDelta {
  httpAttempt: number;
  reasoning: string;
  content: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  // Null when the provider did not report a cost.
  costUsd: number | null;
}

export interface ChatResult {
  content: string | null;
  reasoning: string | null;
  finishReason: string | null;
  usage: ChatUsage;
  latencyMs: number;
  // The upstream provider that served the request, and the generation id, both from the response; null when absent.
  provider: string | null;
  generationId: string | null;
  raw: unknown;
}

export interface ChatModel {
  readonly id: string;
  // onDelta receives the text of each streamed chunk as it arrives. It is never called for a plain JSON reply.
  complete(req: ChatRequest, signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult>;
}
