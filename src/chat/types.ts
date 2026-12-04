export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  // The provider's call id; "" when the provider supplied none.
  id: string;
  name: string;
  // The raw JSON text of the arguments object. Ollama's native API returns an object; stringify it.
  arguments: string;
}

// One tool offered to the model, in the provider-neutral shape each client maps to its own wire format.
export interface ToolSpec {
  name: string;
  description: string;
  parameters: object;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  // Assistant messages only: the model's reasoning text, kept in the history when includeReasoningInHistory is set.
  reasoning?: string;
  // Assistant messages only: the tool calls the reply asked for.
  toolCalls?: readonly ToolCall[];
  // Tool messages only: the call this message answers, and the name of the tool it was for.
  toolCallId?: string;
  toolName?: string;
}

export interface ChatRequest {
  model: string;
  messages: readonly ChatMessage[];
  reasoningEffort: string;
  maxOutputTokens: number;
  // Omitted from the wire request when null.
  temperature: number | null;
  providerRouting: Record<string, unknown>;
  // The tools the model may call. Empty means no tools and no tool-call history.
  tools: readonly ToolSpec[];
  // Asks for a server-sent event stream. Only the wire request changes; the result is the same.
  stream: boolean;
}

// The text that arrived in one streamed chunk. Either text may be empty. httpAttempt is 1 for the first HTTP attempt
// and goes up with each retry, so a listener can discard the partial text of a failed attempt. toolCallChars is the
// characters the chunk added to the reply's tool calls (a call's name and arguments text, which are not reasoning or
// content). It is absent when the chunk added none; a chunk of tool-call text alone has empty reasoning and content.
export interface ChatDelta {
  httpAttempt: number;
  reasoning: string;
  content: string;
  toolCallChars?: number;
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
  // The tool calls the reply asked for; empty when none.
  toolCalls: readonly ToolCall[];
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
  // onDelta receives the text of each streamed chunk as it arrives. It is never called when the request does not stream.
  complete(req: ChatRequest, signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult>;
}
