import { z } from "zod";
import { mulberry32 } from "../cli/prng.js";
import { CHOOSE_ACTION } from "../agent/tool.js";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult, ToolCall } from "./types.js";

export const STUB_KINDS = ["first", "random"] as const;
export type StubKind = (typeof STUB_KINDS)[number];

// Never picked by the random stub unless they are the only offered ids (the agent is not asked to leave the game).
const NEVER_RANDOM = new Set(["main_menu", "try_again"]);

const STUB_TOOL_CALL_ID = "stub-call-1";

// The first line of prompts/direction.md, of prompts/memory-audit.md and of prompts/memory-search.md: the system message
// of a director request, a memory auditor request or a memory search request starts with it.
export const DIRECTOR_MARKER = "# You are the direction reviewer";
export const AUDIT_MARKER = "# You are the memory auditor";
export const MEMORY_SEARCH_MARKER = "You filter notes";
// The director's final tool (architecture.md section 5.16) and the fixed direction the stub gives, and the memory
// auditor's final tool, which the stub answers with an empty audit.
const GIVE_DIRECTION = "give_direction";
const GIVE_MEMORY_AUDIT = "give_memory_audit";
export const STUB_DIRECTION = "Stub direction: keep the current plan.";

// The observation block of a move message: the fenced JSON that follows "## Observation".
const observationFencePattern = /```json\n([\s\S]*?)\n```/;

const observationActionsSchema = z.object({
  decision: z.object({
    actions: z.array(z.object({ id: z.string() })),
  }),
});

// Local stand-in for the OpenRouter client (testing only). It answers a move with a choose_action call, as the real model
// is asked to, so the loop's parsing and artifacts run unchanged.
export class StubModel implements ChatModel {
  readonly id: string;
  private readonly kind: StubKind;
  private readonly random: () => number;

  constructor(kind: StubKind, seed: number) {
    this.id = `stub:${kind}`;
    this.kind = kind;
    this.random = mulberry32(seed);
  }

  complete(req: ChatRequest, signal?: AbortSignal, onDelta?: (delta: ChatDelta) => void): Promise<ChatResult> {
    if (signal?.aborted === true) {
      return Promise.reject(new Error("stub request aborted"));
    }
    try {
      const { content, toolCalls, finishReason, thought } = this.answer(req);
      // A streamed request shows its reasoning as two deltas, as a streaming model would, before the reply resolves.
      const reasoning = req.stream && onDelta !== undefined ? STUB_REASONING_PREFIX + thought : null;
      if (reasoning !== null) {
        deliverStubDeltas(onDelta, [STUB_REASONING_PREFIX, thought]);
      }
      return Promise.resolve({
        content,
        reasoning,
        toolCalls,
        finishReason,
        usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, costUsd: 0 },
        latencyMs: 0,
        provider: null,
        generationId: null,
        raw: { model: this.id, content, toolCalls },
      });
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private answer(req: ChatRequest): StubAnswer {
    const system = systemText(req);
    if (system.startsWith(AUDIT_MARKER)) {
      const call: ToolCall = { id: STUB_TOOL_CALL_ID, name: GIVE_MEMORY_AUDIT, arguments: JSON.stringify({ items: [] }) };
      return { content: null, toolCalls: [call], finishReason: "tool_calls", thought: "giving an audit" };
    }
    if (system.startsWith(DIRECTOR_MARKER)) {
      const args = JSON.stringify({ direction: STUB_DIRECTION });
      const call: ToolCall = { id: STUB_TOOL_CALL_ID, name: GIVE_DIRECTION, arguments: args };
      return { content: null, toolCalls: [call], finishReason: "tool_calls", thought: "giving a direction" };
    }
    if (system.startsWith(MEMORY_SEARCH_MARKER)) {
      return { content: "[]", toolCalls: [], finishReason: "stop", thought: "filtering notes" };
    }
    if (asksForMove(req)) {
      const actionId = this.pick(legalIdsFromObservation(req));
      const call: ToolCall = { id: STUB_TOOL_CALL_ID, name: CHOOSE_ACTION, arguments: JSON.stringify({ actionId }) };
      return { content: null, toolCalls: [call], finishReason: "tool_calls", thought: `picked ${actionId}` };
    }
    // A summary request. Its usage reports no prompt tokens, so the loop estimates them from the history.
    return {
      content: `stub summary of ${String(req.messages.length)} messages`,
      toolCalls: [],
      finishReason: "stop",
      thought: "writing a summary",
    };
  }

  private pick(ids: readonly string[]): string {
    if (this.kind === "first") {
      return ids[0] ?? "";
    }
    const preferred = ids.filter((id) => !NEVER_RANDOM.has(id));
    const pool = preferred.length > 0 ? preferred : ids;
    const index = Math.min(pool.length - 1, Math.floor(this.random() * pool.length));
    return pool[index] ?? "";
  }
}

const STUB_REASONING_PREFIX = "stub reasoning: ";

// One stub reply: the text, the calls it asks for, and the finish reason that matches.
interface StubAnswer {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: string;
  thought: string;
}

// Each delta is sent on its own. A listener that throws does not stop the stub.
function deliverStubDeltas(onDelta: ((delta: ChatDelta) => void) | undefined, reasoningParts: string[]): void {
  for (const reasoning of reasoningParts) {
    try {
      onDelta?.({ httpAttempt: 1, reasoning, content: "" });
    } catch {
      // Ignored, as the client ignores it.
    }
  }
}

// The text of the first system message of a request, or "" when it has none.
function systemText(req: ChatRequest): string {
  return req.messages.find((message) => message.role === "system")?.content ?? "";
}

// A move request ends with the instruction to call choose_action. The summary prompt never does: its note says "call
// any tool" in lower case, which does not match.
function asksForMove(req: ChatRequest): boolean {
  const last = req.messages.at(-1)?.content ?? "";
  return last.includes(`Call ${CHOOSE_ACTION}`);
}

// The offered ids come from the most recent observation block in the conversation: the fenced JSON after
// "## Observation" in the move message that opened the current decision.
function legalIdsFromObservation(req: ChatRequest): string[] {
  for (let index = req.messages.length - 1; index >= 0; index -= 1) {
    const content = req.messages[index]?.content ?? "";
    if (!content.includes("## Observation")) {
      continue;
    }
    const fenced = observationFencePattern.exec(content);
    if (fenced?.[1] === undefined) {
      continue;
    }
    const observation = observationActionsSchema.safeParse(tryParseJson(fenced[1]));
    if (observation.success) {
      return nonEmptyIds(observation.data.decision.actions.map((action) => action.id));
    }
  }
  throw new Error("the stub model found no observation with actions in the conversation");
}

function nonEmptyIds(ids: string[]): string[] {
  if (ids.length === 0) {
    throw new Error("the stub model has no offered actions to choose from");
  }
  return ids;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
