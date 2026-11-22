import { mulberry32 } from "../cli/prng.js";
import { SUMMARY_NUDGE } from "../agent/prompt.js";
import type { ChatDelta, ChatModel, ChatRequest, ChatResult, ToolCall } from "./types.js";

export const STUB_KINDS = ["first", "random"] as const;
export type StubKind = (typeof STUB_KINDS)[number];

const STUB_TOOL_CALL_ID = "stub-call-1";

// The tool that runs a script (architecture.md section 5.17). A request that offers it gets a run_code call.
const RUN_CODE = "run_code";
// The first line of prompts/summarize.md: a summary request's last message starts with it (the summary prompt opens it).
export const SUMMARY_MARKER = "## Summarize the run so far";
// The first stub's script: the first offered action.
const FIRST_CODE = "await act(actions[0].id);";
// The random stub draws an index below this range from its seeded generator, and takes it modulo the number of picks.
const RANDOM_INDEX_RANGE = 1000000;
// Every fifth run_code request of the random stub first tries to play the first card in hand.
const PLAY_FIRST_EVERY = 5;
// The on_choice callback of a playFirst request's act and play: it answers a picker the play or the pick opens (architecture.md
// section 5.17) with option 0, or goes back when the picker has no options.
const PICK_FIRST = "c => (c.options.length > 0 ? 0 : null)";
// The first line of every random stub script: it counts the scripts in the persistent environment, so a live run shows
// the environment carrying across runs (architecture.md section 5.17).
const COUNT_LINE = "globalThis.stub_scripts = (globalThis.stub_scripts ?? 0) + 1;";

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

// Local stand-in for the model backends (testing only), so the loop's parsing, scripts and artifacts run unchanged. A request
// that offers run_code gets one run_code call: the first stub acts on the first offered action, the random stub on a seeded
// pick. A summary request, or any other request without run_code, gets plain text. The director, the memory auditor and the
// memory search get their fixed answers.
export class StubModel implements ChatModel {
  readonly id: string;
  private readonly kind: StubKind;
  private readonly random: () => number;
  private codeRequests = 0;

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
    if (offersRunCode(req) && !isSummaryRequest(req)) {
      return this.runCode();
    }
    return textAnswer(req);
  }

  // A run_code request: one call whose code picks an action. The code reads the offered actions when it runs, so the stub
  // needs no observation for it.
  private runCode(): StubAnswer {
    this.codeRequests += 1;
    const code =
      this.kind === "first"
        ? FIRST_CODE
        : randomCode(Math.floor(this.random() * RANDOM_INDEX_RANGE), this.codeRequests % PLAY_FIRST_EVERY === 0);
    const call: ToolCall = { id: STUB_TOOL_CALL_ID, name: RUN_CODE, arguments: JSON.stringify({ code }) };
    return { content: null, toolCalls: [call], finishReason: "tool_calls", thought: "running code" };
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

// The random stub's script: the count line, then an act on the offered ids other than main_menu and try_again, at the index
// picked modulo their count. With playFirst it first tries to play the first card in hand, then reads the actions again for
// the pick. Both pass PICK_FIRST as their on_choice callback, so a picker they open is answered live; a request without
// playFirst passes none, and its pickers are answered by a separate act("choose:i") script.
function randomCode(index: number, playFirst: boolean): string {
  const pickWith = (onChoice: string): string =>
    `{ const ids = actions.map(a => a.id).filter(id => id !== "main_menu" && id !== "try_again"); if (ids.length > 0) await act(ids[${String(index)} % ids.length]${onChoice}); }`;
  const body = playFirst
    ? `try { await hand?.[0]?.play(${PICK_FIRST}); } catch {}\n${pickWith(`, ${PICK_FIRST}`)}`
    : pickWith("");
  return `${COUNT_LINE}\n${body}`;
}

function offersRunCode(req: ChatRequest): boolean {
  return req.tools.some((tool) => tool.name === RUN_CODE);
}

// A summary request opens its last message with the summary prompt's first line. The nudge that asks for its plain text,
// sent after a summary request got tool calls and no text, is the last message too.
function isSummaryRequest(req: ChatRequest): boolean {
  const last = req.messages.at(-1)?.content ?? "";
  return last.startsWith(SUMMARY_MARKER) || last === SUMMARY_NUDGE;
}

// A plain-text reply: a summary request, or a request that offers no run_code. Its usage reports no prompt tokens, so the
// loop estimates them from the history.
function textAnswer(req: ChatRequest): StubAnswer {
  return {
    content: `stub summary of ${String(req.messages.length)} messages`,
    toolCalls: [],
    finishReason: "stop",
    thought: "writing a summary",
  };
}

// The text of the first system message of a request, or "" when it has none.
function systemText(req: ChatRequest): string {
  return req.messages.find((message) => message.role === "system")?.content ?? "";
}
