import type { LogEntry, Observation } from "../protocol/index.js";
import { CONDITION_KINDS } from "../memory/types.js";
import type { Memory, MemoryCondition, MemoryOpOutcome } from "../memory/types.js";
import { conditionKey, describeCondition } from "../memory/conditions.js";
import type { EndedOutcome } from "./outcome.js";

export const SCHEMA_NAME = "move";

const ANSWER_INSTRUCTION = 'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.';

// Concatenates the prompt files, in config order, into the system message.
export function buildSystemPrompt(texts: readonly string[]): string {
  return texts.join("\n\n");
}

// The observation section that ends every user message that asks for a move. The observation is sent raw and in full.
export function observationSection(observation: Observation): string {
  return ["## Observation", "```json", JSON.stringify(observation, null, 2), "```", "", ANSWER_INSTRUCTION].join("\n");
}

// The user message that asks for a move: the result of the previous move (if any), the setup the harness did (if any),
// the memories auto-loaded for this move (if any), the choice history (when the screen offers a tracked choice), then
// the observation.
export function moveMessage(
  observation: Observation,
  previousResult: string | null,
  memories: string | null = null,
  setup: string | null = null,
  choices: string | null = null,
): string {
  const parts = [previousResult, setup, memories, choices, observationSection(observation)];
  return parts.filter((part): part is string => part !== null).join("\n\n");
}

// The setup section: the labels of the actions the harness took on the starting screens (the deck, then the difficulty).
// Null when it took none.
export function setupSection(labels: readonly string[]): string | null {
  if (labels.length === 0) {
    return null;
  }
  return ["## Setup", `The harness chose your starting deck: ${labels.join("; ")}.`].join("\n");
}

// The memory index: one line per memory, sorted by path so the tree reads top-down.
export function memoryIndexSection(memories: readonly Memory[]): string {
  const lines =
    memories.length === 0
      ? ["(no memories yet)"]
      : memories.map((memory) => `${memory.path}: ${memory.title} [${memory.conditions.map(conditionKey).join(", ")}]`);
  return ["## Memory index", ...lines].join("\n");
}

// The full text of the memories that are always shown, placed in the system prompt after the index.
export function alwaysMemoriesSection(memories: readonly Memory[]): string {
  if (memories.length === 0) {
    return "## Always memories\n\n(none)";
  }
  const blocks = memories.map((memory) => `### ${memory.path}: ${memory.title}\n\n${memory.text}`);
  return ["## Always memories", ...blocks].join("\n\n");
}

// The memories auto-loaded before a move, each with its path, title and text. The condition that fired is not shown.
export function autoLoadedSection(memories: readonly Memory[]): string {
  const blocks = memories.map((memory) => `### ${memory.path}: ${memory.title}\n\n${memory.text}`);
  return ["## Memories", ...blocks].join("\n\n");
}

export type MoveOutcome =
  | { kind: "accepted"; actionId: string; label: string }
  | { kind: "refused"; refusal: "illegal_action" | "action_rejected"; text: string };

// The result section for one act: the outcome line, then the game's log entries for it.
export function resultSection(outcome: MoveOutcome, log: readonly string[]): string {
  const headline =
    outcome.kind === "accepted"
      ? `Accepted: ${outcome.actionId} (${outcome.label})`
      : `Refused (${outcome.refusal}): ${outcome.text}`;
  // A line with newlines keeps its bullet; its continuation lines are indented under it.
  const logLines =
    log.length === 0 ? ["- (no messages)"] : log.map((line) => `- ${line.split("\n").join("\n  ")}`);
  return ["## Result", headline, ...logLines].join("\n");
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
    }
  });
  return ["## Memory", ...lines].join("\n");
}

// The " (created cards, cards/x)" note a save adds for the parents it auto-created; empty when it created none.
function createdNote(created: readonly string[] | undefined): string {
  return created === undefined || created.length === 0 ? "" : ` (created ${created.join(", ")})`;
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

export function renderLogEntry(entry: LogEntry): string {
  switch (entry.kind) {
    case "dialogue":
      return entry.text;
    case "phase":
      return `phase ${entry.from} -> ${entry.to}`;
    case "note":
      return entry.text;
    case "game":
      return entry.text;
  }
}

// The user message that replaces an invalid answer. The error is one sentence, as parseAnswer returns it.
export function reAskMessage(error: string, legalIds: readonly string[]): string {
  return `Your answer was invalid: ${error} Valid ids: ${legalIds.join(", ")}. Answer again with one JSON object.`;
}

// The user message that asks the final turn once more when some of its memory ops failed. The action is the one the
// final turn offers; the errors are the failed ops' lines from the memory block.
export function memoryReAskMessage(outcomes: readonly MemoryOpOutcome[], actionId: string): string {
  const lines = outcomes.flatMap((outcome, index): string[] => {
    if (outcome.ok) {
      return [];
    }
    return [`- error in op ${String(index + 1)}: ${outcome.error}`];
  });
  return [
    "Some of your memory operations failed:",
    ...lines,
    `Answer again with one JSON object: {"actionId": "${actionId}", "memory": [...]} with the corrected operations.`,
  ].join("\n");
}

// The text of a summary request: the summary prompt, then the memory prompt after a blank line when memory is on.
export function summaryRequestText(summaryPrompt: string, memoryPrompt: string | null): string {
  if (memoryPrompt === null) {
    return summaryPrompt;
  }
  return `${summaryPrompt.trimEnd()}\n\n${memoryPrompt.trim()}`;
}

// The single user message that opens the history after a summary: the summary, the memory block of the ops the summary
// ran (null for none), the memory index when it changed during the run, then the pending move message.
export function summaryMessage(
  summary: string,
  pending: string,
  index: string | null = null,
  memory: string | null = null,
): string {
  const parts = [`## Summary of the run so far\n\n${summary}`, memory, index, pending];
  return parts.filter((part): part is string => part !== null).join("\n\n");
}

// The one action the final turn offers: the central card of the game's end screen.
export function finalAction(outcome: EndedOutcome): { id: string; label: string } {
  return outcome === "won" ? { id: "rejoice", label: "Rejoice" } : { id: "grieve", label: "Grieve" };
}

// The final turn's prompt: the prompt file's text with its {outcome} placeholder replaced by won or lost.
export function finalPromptText(template: string, outcome: EndedOutcome): string {
  return template.replaceAll("{outcome}", outcome);
}

export interface MoveSchema {
  name: string;
  schema: object;
}

// One memory op's shape in strict mode: every property is required, and the ones an op does not use are null.
function memoryOpShape(op: string, used: Record<string, object>): object {
  const properties: Record<string, object> = {
    op: { type: "string", enum: [op] },
    path: { type: "string" },
    title: { type: "null" },
    text: { type: "null" },
    conditions: { type: "null" },
    add: { type: "null" },
    remove: { type: "null" },
    old: { type: "null" },
    new: { type: "null" },
    ...used,
  };
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const CONDITION_SHAPE = {
  type: "object",
  properties: {
    kind: { type: "string", enum: [...CONDITION_KINDS] },
    id: { type: ["string", "null"] },
  },
  required: ["kind", "id"],
  additionalProperties: false,
};

// The add and remove lists of a conditions op are optional: null when left out.
const NULLABLE_CONDITIONS = { anyOf: [{ type: "null" }, { type: "array", items: CONDITION_SHAPE }] };

const MEMORY_OP_SHAPES: readonly object[] = [
  memoryOpShape("save", {
    title: { type: "string" },
    text: { type: "string" },
    conditions: { type: "array", items: CONDITION_SHAPE },
  }),
  memoryOpShape("edit", { old: { type: "string" }, new: { type: "string" } }),
  memoryOpShape("conditions", { add: NULLABLE_CONDITIONS, remove: NULLABLE_CONDITIONS }),
  memoryOpShape("delete", {}),
  memoryOpShape("load", {}),
];

// The per-decision response schema: the actionId is one of the offered ids. With memory on, the answer also carries a
// memory list (null for none) of the op shapes; with memory off, the answer is the actionId alone. Nothing else is allowed.
export function buildMoveSchema(actionIds: readonly string[], withMemory: boolean): MoveSchema {
  const memory = withMemory
    ? { memory: { anyOf: [{ type: "null" }, { type: "array", items: { anyOf: [...MEMORY_OP_SHAPES] } }] } }
    : {};
  const properties: Record<string, object> = {
    actionId: { type: "string", enum: [...actionIds] },
    ...memory,
  };
  return {
    name: SCHEMA_NAME,
    schema: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  };
}
