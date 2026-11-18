import type { ChatMessage } from "./types.js";

// The rough size of a prompt token in characters, for a prompt the provider gives no count for.
const PROMPT_CHARS_PER_TOKEN = 4;

// The prompt tokens of a history, estimated from its characters: the content, the reasoning and the tool calls' names and
// arguments, at four characters a token.
export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  const characters = messages.reduce(
    (total, message) =>
      total +
      message.content.length +
      (message.reasoning?.length ?? 0) +
      (message.toolCalls ?? []).reduce((callsTotal, call) => callsTotal + call.name.length + call.arguments.length, 0),
    0,
  );
  return Math.floor(characters / PROMPT_CHARS_PER_TOKEN);
}
