// The memory search subagent behind the Direction agent's search_memories tool: "find all child memories of <path> which
// <criteria>". It is given the memories under the path (store.descendants), split into chunks, and asks the model once per
// chunk. The model has no tools and answers with a JSON array of the matching paths.
//
// The module does not know the model client. The caller passes a SearchModel, which sends one request over the messages,
// and records usage, cost and turns from the exchanges this module returns.
import type { ChatMessage, ChatUsage } from "../chat/types.js";
import { conditionKey } from "../memory/conditions.js";
import type { Memory } from "../memory/types.js";

// What the model returned for one request. `text` is the reply's content, "" when it gave none.
export interface SearchReply {
  text: string;
  usage: ChatUsage | null;
}

// One request with no tools: the messages in, the reply out.
export interface SearchModel {
  complete(messages: readonly ChatMessage[]): Promise<SearchReply>;
}

export interface MemorySearchOptions {
  model: SearchModel;
  // The system prompt: the text of prompts/memory-search.md.
  systemPrompt: string;
  // The most characters of rendered memories in one request (config searchChunkChars). A memory longer than this is sent
  // alone in its own request.
  chunkChars: number;
}

// One request the search made. `chunk` is the 0-based index of the chunk; `attempt` is 2 for the re-ask after a reply with
// no JSON array. `usage` is null when the provider reported none.
export interface SearchExchange {
  chunk: number;
  attempt: 1 | 2;
  messages: ChatMessage[];
  reply: string;
  usage: ChatUsage | null;
}

export interface MemorySearchResult {
  // The matching paths, each once, in the order the chunks list them. Only paths of the memories given are kept.
  paths: string[];
  // Every request made, in order. Empty when no memory had text, so nothing was asked.
  exchanges: SearchExchange[];
}

// A failed search. `exchanges` holds the requests that completed before the failure, so the caller can still record their
// usage. `cause` is the model's error, when the failure came from the model.
export class MemorySearchError extends Error {
  readonly exchanges: readonly SearchExchange[];

  constructor(message: string, exchanges: readonly SearchExchange[], cause?: unknown) {
    super(message, { cause });
    this.name = "MemorySearchError";
    this.exchanges = exchanges;
  }
}

const REASK_MESSAGE = "Reply with only the JSON array of the matching paths. No other text.";
// The text between two rendered memories in a chunk.
const SEPARATOR = "\n\n";

// Searches the memories for the criteria. Memories with empty text (the empty parents the store creates) are left out, and
// the chunks are sent one after another. The result's paths are deduplicated in the order they first appear. A failure
// rejects with a MemorySearchError.
export async function searchMemories(
  memories: readonly Memory[],
  criteria: string,
  options: MemorySearchOptions,
): Promise<MemorySearchResult> {
  const given = memories.filter((memory) => memory.text.length > 0);
  const known = new Set(given.map((memory) => memory.path));
  const exchanges: SearchExchange[] = [];
  const paths: string[] = [];
  const seen = new Set<string>();
  try {
    const chunks = chunkMemories(given, options.chunkChars);
    for (const [index, chunk] of chunks.entries()) {
      const matched = await searchChunk(chunk, index, criteria, options, exchanges);
      for (const path of matched) {
        if (known.has(path) && !seen.has(path)) {
          seen.add(path);
          paths.push(path);
        }
      }
    }
  } catch (error: unknown) {
    if (error instanceof MemorySearchError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new MemorySearchError(message, exchanges, error);
  }
  return { paths, exchanges };
}

// Splits the memories, in order, into chunks whose rendered texts joined by a blank line fit in chunkChars. A memory longer
// than chunkChars is a chunk of its own. Each chunk is non-empty; no memories give no chunks.
export function chunkMemories(memories: readonly Memory[], chunkChars: number): Memory[][] {
  const chunks: Memory[][] = [];
  let current: Memory[] = [];
  let size = 0;
  for (const memory of memories) {
    const length = renderMemory(memory).length;
    if (current.length > 0 && size + SEPARATOR.length + length > chunkChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    size = current.length === 0 ? length : size + SEPARATOR.length + length;
    current.push(memory);
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

// A random sample of the memories with text, for a search over every memory. The memories are taken in a shuffled order,
// and each is kept while the sample's rendered size (measured as chunkMemories measures it, so a sample within maxChars
// is one chunk) stays within maxChars. A memory that would overflow is skipped and the later ones are still tried. The
// first memory taken is always kept, even when it alone exceeds maxChars. The sample keeps the order of the memories
// given. random gives numbers in [0, 1); the same numbers give the same sample.
export function sampleMemories(
  memories: readonly Memory[],
  maxChars: number,
  random: () => number = Math.random,
): Memory[] {
  const eligible = memories.filter((memory) => memory.text.length > 0);
  const taken = new Set<Memory>();
  let size = 0;
  for (const memory of shuffled(eligible, random)) {
    const length = renderMemory(memory).length;
    const grown = taken.size === 0 ? length : size + SEPARATOR.length + length;
    if (taken.size > 0 && grown > maxChars) {
      continue;
    }
    taken.add(memory);
    size = grown;
  }
  return eligible.filter((memory) => taken.has(memory));
}

// A shuffled copy of the items: each item gets a random key and they are sorted by it.
function shuffled<T>(items: readonly T[], random: () => number): T[] {
  return items
    .map((item) => ({ item, key: random() }))
    .sort((first, second) => first.key - second.key)
    .map((keyed) => keyed.item);
}

// One memory as the model reads it: its path and title, its conditions in the index's format, then its text.
export function renderMemory(memory: Memory): string {
  const conditions = memory.conditions.length === 0 ? "none" : memory.conditions.map(conditionKey).join(", ");
  return [`### ${memory.path}: ${memory.title}`, `Conditions: ${conditions}`, "", memory.text].join("\n");
}

// The user message of one request: the memories of the chunk, then the criteria. The memories come first so that the system
// prompt and the chunk are the same text in every search of that chunk, a prefix the provider can cache across searches
// with different criteria.
export function searchUserMessage(criteria: string, chunk: readonly Memory[]): string {
  return ["## Memories", chunk.map(renderMemory).join(SEPARATOR), "## Criteria", criteria].join("\n\n");
}

// Asks about one chunk. A reply with no JSON array of paths gets one re-ask, which carries the reply and asks for only the
// array. Returns the paths the chunk's reply lists.
async function searchChunk(
  chunk: readonly Memory[],
  index: number,
  criteria: string,
  options: MemorySearchOptions,
  exchanges: SearchExchange[],
): Promise<string[]> {
  const first: ChatMessage[] = [
    { role: "system", content: options.systemPrompt },
    { role: "user", content: searchUserMessage(criteria, chunk) },
  ];
  const reply = await ask(options.model, first, index, 1, exchanges);
  const paths = parsePathArray(reply);
  if (paths !== null) {
    return paths;
  }
  const second: ChatMessage[] = [
    ...first,
    { role: "assistant", content: reply },
    { role: "user", content: REASK_MESSAGE },
  ];
  const retry = await ask(options.model, second, index, 2, exchanges);
  const retried = parsePathArray(retry);
  if (retried !== null) {
    return retried;
  }
  throw new MemorySearchError(
    `memory search chunk ${String(index + 1)}: the reply has no JSON array of paths, even after a re-ask`,
    exchanges,
  );
}

// One request, recorded as an exchange before its reply is read.
async function ask(
  model: SearchModel,
  messages: ChatMessage[],
  chunk: number,
  attempt: 1 | 2,
  exchanges: SearchExchange[],
): Promise<string> {
  const reply = await model.complete(messages);
  exchanges.push({ chunk, attempt, messages: [...messages], reply: reply.text, usage: reply.usage });
  return reply.text;
}

// The first JSON array in the reply whose items are all strings, as the paths it lists. The array may sit in prose or in a
// code fence. Null when the reply has no such array.
export function parsePathArray(reply: string): string[] | null {
  let start = reply.indexOf("[");
  while (start !== -1) {
    const end = arrayEnd(reply, start);
    if (end !== -1) {
      const value = parseJson(reply.slice(start, end + 1));
      if (isPathList(value)) {
        return value;
      }
    }
    start = reply.indexOf("[", start + 1);
  }
  return null;
}

// The index of the "]" that closes the "[" at start, skipping brackets inside JSON strings; -1 when it never closes.
function arrayEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text.charAt(index);
    if (inString) {
      if (char === "\\") {
        index++;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "[") {
      depth++;
    } else if (char === "]") {
      depth--;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}
