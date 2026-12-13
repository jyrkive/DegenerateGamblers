import { z } from "zod";
import type { ToolCall, ToolSpec } from "../chat/types.js";
import { describeCondition } from "../memory/conditions.js";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import { parseMemoryOps } from "../memory/ops.js";
import type { MemoryCondition, MemoryEntry, MemoryOpOutcome, MemoryOpParse } from "../memory/types.js";
import { indexLine } from "./prompt.js";

// The parts of the choose_action player that replay-decision still needs for runs from before the REPL player: the tool
// specs such a run was offered, its answer parser, and the tool results it was given. The current player uses none of them.

// The one tool the model answers a move with (architecture.md section 5.12). Its definition is part of the prompt
// prefix, so it is identical on every request of a run. The valid action ids stay in the observation: an enum here
// would change with every decision and invalidate the cached prefix.
export const CHOOSE_ACTION = "choose_action";

const CHOOSE_ACTION_DESCRIPTION =
  "Choose exactly one action for the current decision. Call it exactly once per decision, with the id of the action " +
  "to take from decision.actions[].id in the latest observation.";

// The tool that shows the current contents of one pile (architecture.md section 5.15). It is offered on every request of
// a run, summaries included, so the prompt prefix does not change.
export const VIEW_CARDS = "view_cards";

const VIEW_CARDS_DESCRIPTION =
  "Show the current cards of one pile: your sleeve (your hand), the draw pile, the discard pile, your deck, or the " +
  "opponent's draw pile, discard pile or deck. The sleeve, the draw and discard piles and the opponent's cards are " +
  "shown only during an encounter.";

// The tool offered on every request of a run. With memory on, the call also carries the memory op list; with it off,
// the call has actionId alone.
export function chooseActionTool(withMemory: boolean): ToolSpec {
  const properties: Record<string, object> = {
    actionId: { type: "string", description: "One of decision.actions[].id from the latest observation." },
  };
  const required = ["actionId"];
  if (withMemory) {
    properties.memory = memoryOpsValueSchema();
    required.push("memory");
  }
  return {
    name: CHOOSE_ACTION,
    description: CHOOSE_ACTION_DESCRIPTION,
    parameters: { type: "object", properties, required, additionalProperties: false },
  };
}

// The piles view_cards shows. The sleeve, the encounter piles and the foe's cards are shown only during an encounter.
const PILE_NAMES = [
  "sleeve",
  "draw_pile",
  "discard_pile",
  "deck",
  "opponent_draw_pile",
  "opponent_discard_pile",
  "opponent_deck",
] as const;
type PileName = (typeof PILE_NAMES)[number];

// The view_cards tool: one pile name, from PILE_NAMES.
export function viewCardsTool(): ToolSpec {
  return {
    name: VIEW_CARDS,
    description: VIEW_CARDS_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        pile: { type: "string", enum: [...PILE_NAMES], description: "The pile to show." },
      },
      required: ["pile"],
      additionalProperties: false,
    },
  };
}

type AnswerParse = { ok: true; actionId: string; memory: MemoryOpParse[] } | { ok: false; error: string };

// A view_cards call: the pile it asks for, or the one-sentence reason it cannot be read. Its reply is still valid.
type ViewRequest = { call: ToolCall; pile: PileName } | { call: ToolCall; error: string };

// The answer a tool-mode reply gave, with the call that carried it and the view calls it made. A reply whose only calls
// are view calls is a views-only round: it chooses no action.
type ToolAnswerParse =
  | { ok: true; call: ToolCall; actionId: string; memory: MemoryOpParse[]; views: ViewRequest[] }
  | { ok: true; kind: "views_only"; views: ViewRequest[] }
  | { ok: false; error: string };

const SHAPE_ERROR = 'the answer must be {"actionId": string, "memory"?: [ops]} with no other keys.';

// "memory" is optional and checked op by op in parseMemoryOps, so it is taken as is here.
const answerSchema = z
  .object({
    actionId: z.string(),
    memory: z.unknown().optional(),
  })
  .strict();

// Checks an answer object: the arguments of a choose_action call. The action id must be one of the offered ids. The
// memory ops are parsed too, but a malformed op never fails the answer: it comes back as an error entry. The error is
// one sentence; the re-ask adds the ids.
function parseAnswerObject(value: unknown, legalIds: readonly string[]): AnswerParse {
  const parsed = answerSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: SHAPE_ERROR };
  }
  const { actionId } = parsed.data;
  if (!legalIds.includes(actionId)) {
    return { ok: false, error: `actionId "${actionId}" is not offered.` };
  }
  return { ok: true, actionId, memory: parseMemoryOps(parsed.data.memory) };
}

// Parses a reply. The view_cards calls are read first; they never make the reply invalid. Of the other calls, exactly
// one choose_action call is the answer, and its arguments are checked as an answer object. A reply of view calls alone
// is a views-only round. Every error is one sentence.
export function parseToolAnswer(calls: readonly ToolCall[], legalIds: readonly string[]): ToolAnswerParse {
  if (calls.length === 0) {
    return { ok: false, error: "the answer contained no tool call." };
  }
  const views = calls.filter((entry) => entry.name === VIEW_CARDS).map((entry) => parseViewCall(entry));
  const rest = calls.filter((entry) => entry.name !== VIEW_CARDS);
  if (rest.length === 0) {
    return { ok: true, kind: "views_only", views };
  }
  if (rest.length > 1) {
    return {
      ok: false,
      error: `the answer contained ${String(rest.length)} tool calls; call ${CHOOSE_ACTION} exactly once.`,
    };
  }
  const call = rest[0];
  if (call === undefined) {
    return { ok: false, error: "the answer contained no tool call." };
  }
  if (call.name !== CHOOSE_ACTION) {
    return { ok: false, error: `the answer called "${call.name}"; call ${CHOOSE_ACTION}.` };
  }
  let argumentsValue: unknown;
  try {
    argumentsValue = JSON.parse(call.arguments);
  } catch {
    return { ok: false, error: `the ${CHOOSE_ACTION} arguments were not valid JSON.` };
  }
  if (typeof argumentsValue !== "object" || argumentsValue === null || Array.isArray(argumentsValue)) {
    return { ok: false, error: `the ${CHOOSE_ACTION} arguments were not a JSON object.` };
  }
  const parsed = parseAnswerObject(argumentsValue, legalIds);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, call, actionId: parsed.actionId, memory: parsed.memory, views };
}

// Reads one view_cards call's arguments: the pile must be one of PILE_NAMES. The error is one sentence.
export function parseViewCall(call: ToolCall): ViewRequest {
  let argumentsValue: unknown;
  try {
    argumentsValue = JSON.parse(call.arguments);
  } catch {
    return { call, error: `the ${VIEW_CARDS} arguments were not valid JSON.` };
  }
  const pile = typeof argumentsValue === "object" && argumentsValue !== null && "pile" in argumentsValue
    ? argumentsValue.pile
    : undefined;
  if (typeof pile === "string" && isPileName(pile)) {
    return { call, pile };
  }
  return { call, error: `the ${VIEW_CARDS} pile must be one of ${PILE_NAMES.join(", ")}.` };
}

function isPileName(value: string): value is PileName {
  return PILE_NAMES.some((name) => name === value);
}

// The memory block of a result: one line per op, numbered as the agent wrote them. A load shows the memory's text.
// Null when the answer had no ops.
export function memoryResultSection(outcomes: readonly MemoryOpOutcome[]): string | null {
  if (outcomes.length === 0) {
    return null;
  }
  const lines = outcomes.flatMap((outcome, index): string[] => {
    if (!outcome.ok) {
      return [`- error in op ${String(index + 1)}: ${outcome.error}`];
    }
    switch (outcome.op) {
      case "save":
        return [`- saved ${outcome.path}${createdNote(outcome.created)}`];
      case "edit":
        return [`- edited ${outcome.path}`];
      case "conditions":
        return [`- conditions ${outcome.path}: ${conditionChanges(outcome.added ?? [], outcome.removed ?? [])}`];
      case "delete":
        return [`- deleted ${outcome.path}`];
      case "load":
        return [`- loaded ${outcome.path}: ${outcome.title ?? ""}`, ...(outcome.text ?? "").split("\n").map((line) => `  ${line}`)];
      case "list":
        return [listedLine(outcome), ...(outcome.entries ?? []).map((entry) => `  ${indexLine(entry)}`)];
      case "link":
        return [
          outcome.target === undefined
            ? `- linked ${outcome.path}`
            : `- linked ${outcome.path} -> ${outcome.target}${createdNote(outcome.created)}`,
        ];
    }
  });
  return ["## Memory", ...lines].join("\n");
}

// The " (created cards, cards/x)" note a save adds for the parents it auto-created; empty when it created none.
function createdNote(created: readonly string[] | undefined): string {
  return created === undefined || created.length === 0 ? "" : ` (created ${created.join(", ")})`;
}

// The header of a list's result: "listed cards matching *knife*: 2 notes", with "(top level)" for "" and the matching
// part only when the op had a pattern.
function listedLine(outcome: { path: string; entries?: readonly MemoryEntry[]; pattern?: string }): string {
  const where = outcome.path === "" ? "(top level)" : outcome.path;
  const matching = outcome.pattern === undefined ? "" : ` matching ${outcome.pattern}`;
  if (outcome.entries === undefined) {
    // A replayed record does not keep the entries, so it states no count rather than a wrong one.
    return `- listed ${where}${matching}`;
  }
  const count = outcome.entries.length;
  return `- listed ${where}${matching}: ${String(count)} ${count === 1 ? "note" : "notes"}`;
}

// What a conditions op changed: "added card_offered 166; removed card_owned 166", or "no change" when neither list has
// an entry.
function conditionChanges(added: readonly MemoryCondition[], removed: readonly MemoryCondition[]): string {
  const parts: string[] = [];
  if (added.length > 0) {
    parts.push(`added ${added.map(describeCondition).join(", ")}`);
  }
  if (removed.length > 0) {
    parts.push(`removed ${removed.map(describeCondition).join(", ")}`);
  }
  return parts.length === 0 ? "no change" : parts.join("; ");
}

// The tool result that answers a call the loop did not execute.
export function notExecutedResult(error: string): string {
  return `Not executed: ${error}`;
}

// The tool result of an act that timed out, followed by the memory block when the answer had ops.
export const TOOL_TIMEOUT_RESULT = "## Result\nThe action timed out; waiting for the game to settle.";
