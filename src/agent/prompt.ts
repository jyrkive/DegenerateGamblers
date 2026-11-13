import type { JsonRecord, LogEntry, Observation } from "../protocol/index.js";
import type { Memory, MemoryCondition, MemoryEntry, MemoryOpOutcome } from "../memory/types.js";
import { conditionKey, describeCondition } from "../memory/conditions.js";
import { HIDDEN_PILES, modelObservation, type ModelViewOptions } from "./model-view.js";
import type { EndedOutcome } from "./outcome.js";
import { CHOOSE_ACTION } from "./tool.js";

// Concatenates the prompt files, in config order, into the system message.
export function buildSystemPrompt(texts: readonly string[]): string {
  return texts.join("\n\n");
}

const ANSWER_INSTRUCTION = `Call ${CHOOSE_ACTION} exactly once with one of decision.actions[].id.`;

// The observation section that ends every user message that asks for a move. The view is the model view of the
// observation (model-view.ts), printed as compact JSON.
export function observationSection(view: JsonRecord): string {
  return ["## Observation", "```json", JSON.stringify(view), "```", "", ANSWER_INSTRUCTION].join("\n");
}

// The direction section: the director's direction for the player (architecture.md section 5.16).
export function directionSection(text: string): string {
  return ["## Direction", text].join("\n");
}

// The user message that asks for a move: the result of the previous move (if any), the setup the harness did (if any),
// the direction (if one is due), the memories auto-loaded for this move (if any), the choice history (when the screen
// offers a tracked choice), then the observation as the model reads it. The show options say which decks, piles and
// sleeve the view includes.
export function moveMessage(
  observation: Observation,
  previousResult: string | null,
  memories: string | null = null,
  setup: string | null = null,
  choices: string | null = null,
  show: ModelViewOptions = HIDDEN_PILES,
  direction: string | null = null,
): string {
  const section = observationSection(modelObservation(observation, show));
  const parts = [previousResult, setup, direction, memories, choices, section];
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

// The memory index the player sees: one line per top-level memory, sorted by path. The rest of the tree is reached with
// a list op, so the index stays the same while the agent saves below the top level.
export function memoryIndexSection(memories: readonly Memory[]): string {
  return indexSection(
    memories.filter((memory) => !memory.path.includes("/")),
    "Top-level notes only, as `path: title [conditions]`; sub-notes are under them.",
  );
}

// The top-level index as the director sees it: the player's index, plus the number of notes below each top-level note (at
// any depth). The counts change when a save goes below the top level, which is why the player's index, a cached prompt
// prefix, leaves them out.
export function directorIndexSection(memories: readonly Memory[]): string {
  const below = (path: string): number => memories.filter((memory) => memory.path.startsWith(`${path}/`)).length;
  return indexSection(
    memories.filter((memory) => !memory.path.includes("/")),
    "Top-level notes only, as `path: title [conditions] (notes below)`; the count covers every sub-note, at any depth.",
    (entry) => {
      const count = below(entry.path);
      return count === 0 ? indexLine(entry) : `${indexLine(entry)} (${String(count)} ${count === 1 ? "note" : "notes"} below)`;
    },
  );
}

// The memory index with every memory, at any depth: what the memory reviewer audits.
export function fullMemoryIndexSection(memories: readonly Memory[]): string {
  return indexSection(memories, "Every note, at any depth, as `path: title [conditions]`.");
}

// What an index line says for a note with no conditions. A bare "[]" read as "the memory is empty".
const NO_CONDITIONS = "no conditions";

// The index: a heading, a legend line (so a bracket is never read as an empty note) and one line per note. An empty store
// gets a plain sentence and no legend.
function indexSection(
  memories: readonly MemoryEntry[],
  scope: string,
  line: (entry: MemoryEntry) => string = indexLine,
): string {
  if (memories.length === 0) {
    return ["## Memory index", "(no memories yet)"].join("\n");
  }
  const legend = `${scope} \`${NO_CONDITIONS}\` means the note is never shown unless loaded.`;
  return ["## Memory index", legend, ...memories.map(line)].join("\n");
}

// One memory as the index and a list result show it: "path: title [conditions]".
function indexLine(entry: MemoryEntry): string {
  const conditions = entry.conditions.length === 0 ? NO_CONDITIONS : entry.conditions.map(conditionKey).join(", ");
  return `${entry.path}: ${entry.title} [${conditions}]`;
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
      case "list":
        return [listedLine(outcome), ...(outcome.entries ?? []).map((entry) => `  ${indexLine(entry)}`)];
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

// The user message that replaces an invalid answer. The error is one sentence, as parseToolAnswer returns it.
export function toolReAskMessage(error: string, legalIds: readonly string[]): string {
  return `Your answer was invalid: ${error} Valid ids: ${legalIds.join(", ")}. Call ${CHOOSE_ACTION} exactly once with one of them.`;
}

// The user message that asks the final turn once more when some of its memory ops failed. The action is the one the
// final turn offers; the errors are the failed ops' lines from the memory block.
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

// The text of a summary request: the summary prompt, then the memory prompt after a blank line when memory is on, then
// the note that asks for plain text. Every request of the run carries the tools, so the note is always given.
export function summaryRequestText(summaryPrompt: string, memoryPrompt: string | null): string {
  const base = memoryPrompt === null ? summaryPrompt : `${summaryPrompt.trimEnd()}\n\n${memoryPrompt.trim()}`;
  return `${base.trimEnd()}\n\n${SUMMARY_TOOL_NOTE}`;
}

// The single user message that opens the history after a summary: the summary, the direction section (the latest one
// given, null for none), the memory block of the ops the summary ran (null for none), the memory index when it changed
// during the run, then the pending move message.
export function summaryMessage(
  summary: string,
  pending: string,
  index: string | null = null,
  memory: string | null = null,
  direction: string | null = null,
): string {
  const parts = [`## Summary of the run so far\n\n${summary}`, direction, memory, index, pending];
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
