import type { LogEntry, Observation } from "../protocol/index.js";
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

// The user message that asks for a move: the result of the previous move (if any), then the observation.
export function moveMessage(observation: Observation, previousResult: string | null): string {
  const section = observationSection(observation);
  return previousResult === null ? section : `${previousResult}\n\n${section}`;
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

// The single user message that opens the history after a summary: the summary, then the pending move message.
export function summaryMessage(summary: string, pending: string): string {
  return `## Summary of the run so far\n\n${summary}\n\n${pending}`;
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

// The per-decision response schema: the actionId is one of the offered ids and nothing else is allowed.
export function buildMoveSchema(actionIds: readonly string[]): MoveSchema {
  return {
    name: SCHEMA_NAME,
    schema: {
      type: "object",
      properties: {
        actionId: { type: "string", enum: [...actionIds] },
      },
      required: ["actionId"],
      additionalProperties: false,
    },
  };
}
