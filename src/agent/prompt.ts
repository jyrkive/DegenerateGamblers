import type { JsonRecord, LogEntry, Observation } from "../protocol/index.js";
import type { Memory, MemoryCondition, MemoryOpOutcome } from "../memory/types.js";
import { conditionKey, describeCondition } from "../memory/conditions.js";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import type { AnswerFormat } from "./config.js";
import { HIDDEN_PILES, modelObservation, type ModelViewOptions } from "./model-view.js";
import type { EndedOutcome } from "./outcome.js";
import { CHOOSE_ACTION } from "./tool.js";

export const SCHEMA_NAME = "move";

const JSON_ANSWER_INSTRUCTION = 'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.';
const TOOL_ANSWER_INSTRUCTION = `Call ${CHOOSE_ACTION} exactly once with one of decision.actions[].id.`;

// Concatenates the prompt files, in config order, into the system message.
export function buildSystemPrompt(texts: readonly string[]): string {
  return texts.join("\n\n");
}

// The observation section that ends every user message that asks for a move. The view is the model view of the
// observation (model-view.ts), printed as compact JSON. The answer instruction that follows it depends on the answer format.
export function observationSection(view: JsonRecord, format: AnswerFormat): string {
  const instruction = format === "tool" ? TOOL_ANSWER_INSTRUCTION : JSON_ANSWER_INSTRUCTION;
  return ["## Observation", "```json", JSON.stringify(view), "```", "", instruction].join("\n");
}

// The user message that asks for a move: the result of the previous move (if any), the setup the harness did (if any),
// the memories auto-loaded for this move (if any), the choice history (when the screen offers a tracked choice), then
// the observation as the model reads it. The show options say which decks, piles and sleeve the view includes. The answer
// format is always given: a caller cannot fall back to JSON by leaving it out.
export function moveMessage(
  observation: Observation,
  previousResult: string | null,
  format: AnswerFormat,
  memories: string | null = null,
  setup: string | null = null,
  choices: string | null = null,
  show: ModelViewOptions = HIDDEN_PILES,
): string {
  const section = observationSection(modelObservation(observation, show), format);
  const parts = [previousResult, setup, memories, choices, section];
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

// The user message that replaces an invalid tool-mode answer. The error is one sentence, as parseToolAnswer returns it.
export function toolReAskMessage(error: string, legalIds: readonly string[]): string {
  return `Your answer was invalid: ${error} Valid ids: ${legalIds.join(", ")}. Call ${CHOOSE_ACTION} exactly once with one of them.`;
}

// The user message that asks the final turn once more when some of its memory ops failed, in tool mode. The action is
// the one the final turn offers; the errors are the failed ops' lines from the memory block.
export function toolMemoryReAskMessage(outcomes: readonly MemoryOpOutcome[], actionId: string): string {
  const lines = outcomes.flatMap((outcome, index): string[] => {
    if (outcome.ok) {
      return [];
    }
    return [`- error in op ${String(index + 1)}: ${outcome.error}`];
  });
  return [
    "Some of your memory operations failed:",
    ...lines,
    `Call ${CHOOSE_ACTION} again with actionId "${actionId}" and the corrected memory operations.`,
  ].join("\n");
}

// The tool result that answers a call the loop did not execute.
export function notExecutedResult(error: string): string {
  return `Not executed: ${error}`;
}

// The tool result that answers a summary's forbidden call.
export const SUMMARY_TOOL_RESULT = "No tool is available in a summary. Write the summary as plain text.";

// The note that ends a tool-mode summary request, and the shorter one that asks again after a forbidden call.
export const SUMMARY_TOOL_NOTE = "Write the summary as plain text. Do not call any tool in this request.";
export const SUMMARY_TOOL_RETRY_NOTE = "Write the summary as plain text now. Do not call any tool.";

// The tool result of an act that timed out, followed by the memory block when the answer had ops.
export const TOOL_TIMEOUT_RESULT = "## Result\nThe action timed out; waiting for the game to settle.";

// The tool result of the final turn's call: the action is recorded, but the game is not acted on.
export function finalTurnToolResult(actionId: string, label: string): string {
  return `Recorded: ${actionId} (${label}). The game is not acted on.`;
}

// The text of a summary request: the summary prompt, then the memory prompt after a blank line when memory is on. In
// tool mode the summary note follows, because every request of the run carries the tools.
export function summaryRequestText(summaryPrompt: string, memoryPrompt: string | null, toolMode: boolean): string {
  const base = memoryPrompt === null ? summaryPrompt : `${summaryPrompt.trimEnd()}\n\n${memoryPrompt.trim()}`;
  return toolMode ? `${base.trimEnd()}\n\n${SUMMARY_TOOL_NOTE}` : base;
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

// The per-decision response schema: the actionId is one of the offered ids. With memory on, the answer also carries a
// memory list (null for none) of the op shapes; with memory off, the answer is the actionId alone. Nothing else is allowed.
export function buildMoveSchema(actionIds: readonly string[], withMemory: boolean): MoveSchema {
  const memory = withMemory ? { memory: memoryOpsValueSchema() } : {};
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
