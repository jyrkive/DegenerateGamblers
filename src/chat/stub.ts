import { z } from "zod";
import { mulberry32 } from "../cli/prng.js";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult } from "./types.js";

export const STUB_KINDS = ["first", "random"] as const;
export type StubKind = (typeof STUB_KINDS)[number];

// Never picked by the random stub unless they are the only offered ids (the agent is not asked to leave the game).
const NEVER_RANDOM = new Set(["main_menu", "try_again"]);

const actionIdEnumSchema = z.object({
  properties: z.object({
    actionId: z.object({ enum: z.array(z.string()) }),
  }),
});

// The observation block of a move message: the fenced JSON that follows "## Observation".
const observationFencePattern = /```json\n([\s\S]*?)\n```/;

const observationActionsSchema = z.object({
  decision: z.object({
    actions: z.array(z.object({ id: z.string() })),
  }),
});

// Local stand-in for the OpenRouter client (testing only). It answers in the same JSON text format the real model
// is asked for, so the loop's parsing and artifacts run unchanged.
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
      const { content, thought } = this.answer(req);
      // A streamed request shows its reasoning as two deltas, as a streaming model would, before the reply resolves.
      const reasoning = req.stream && onDelta !== undefined ? STUB_REASONING_PREFIX + thought : null;
      if (reasoning !== null) {
        deliverStubDeltas(onDelta, [STUB_REASONING_PREFIX, thought]);
      }
      return Promise.resolve({
        content,
        reasoning,
        finishReason: "stop",
        usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, costUsd: 0 },
        latencyMs: 0,
        provider: null,
        generationId: null,
        raw: { model: this.id, content },
      });
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private answer(req: ChatRequest): { content: string; thought: string } {
    if (req.responseSchema !== null) {
      const actionId = this.pick(legalIdsFromSchema(req.responseSchema.schema));
      return { content: JSON.stringify({ actionId }), thought: `picked ${actionId}` };
    }
    if (asksForMove(req)) {
      const actionId = this.pick(legalIdsFromObservation(req));
      return { content: JSON.stringify({ actionId }), thought: `picked ${actionId}` };
    }
    // A summary request. Its usage reports no prompt tokens, so the loop estimates them from the history.
    return {
      content: `stub summary of ${String(req.messages.length)} messages`,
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

// A move request asks for one JSON object, either in the observation's answer line or in a re-ask. The summary
// prompt never does, so this tells the two apart when no response schema is sent.
function asksForMove(req: ChatRequest): boolean {
  return req.messages.at(-1)?.content.includes("one JSON object") === true;
}

function legalIdsFromSchema(schema: object): string[] {
  const parsed = actionIdEnumSchema.safeParse(schema);
  if (!parsed.success) {
    throw new Error("the stub model needs a response schema with an actionId enum");
  }
  return nonEmptyIds(parsed.data.properties.actionId.enum);
}

// Without a schema, the offered ids come from the most recent observation block in the conversation: the fenced JSON
// after "## Observation" in the move message that opened the current decision.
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
