import { z } from "zod";
import { mulberry32 } from "../cli/prng.js";
import type { ChatModel, ChatRequest, ChatResult } from "./types.js";

export const STUB_KINDS = ["first", "random"] as const;
export type StubKind = (typeof STUB_KINDS)[number];

// Never picked by the random stub unless they are the only offered ids (the agent is not asked to leave the game).
const NEVER_RANDOM = new Set(["main_menu", "try_again"]);

const actionIdEnumSchema = z.object({
  properties: z.object({
    actionId: z.object({ enum: z.array(z.string()) }),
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

  complete(req: ChatRequest, signal?: AbortSignal): Promise<ChatResult> {
    if (signal?.aborted === true) {
      return Promise.reject(new Error("stub request aborted"));
    }
    try {
      // Without a response schema the request is a summary request. Its usage reports no prompt tokens, so the loop
      // estimates them from the history.
      const content =
        req.responseSchema === null
          ? `stub summary of ${String(req.messages.length)} messages`
          : JSON.stringify({ actionId: this.pick(legalIdsOf(req)) });
      return Promise.resolve({
        content,
        reasoning: null,
        finishReason: "stop",
        usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, cachedTokens: 0, costUsd: 0 },
        latencyMs: 0,
        raw: { model: this.id, content },
      });
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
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

function legalIdsOf(req: ChatRequest): string[] {
  const parsed = actionIdEnumSchema.safeParse(req.responseSchema?.schema);
  if (!parsed.success) {
    throw new Error("the stub model needs a response schema with an actionId enum");
  }
  const ids = parsed.data.properties.actionId.enum;
  if (ids.length === 0) {
    throw new Error("the stub model has no offered actions to choose from");
  }
  return ids;
}
