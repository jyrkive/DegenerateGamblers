import type { LogEntry } from "../protocol/index.js";
import type { EnvSummary } from "../repl/env-store.js";
import type { Memory, MemoryEntry, MemoryLink } from "../memory/types.js";
import { conditionKey } from "../memory/conditions.js";
import type { EndedOutcome } from "./outcome.js";
import { RUN_CODE } from "./tool.js";
import { emotionsSection } from "../voice/emotions.js";

// Concatenates the prompt files, in config order, into the system message.
export function buildSystemPrompt(texts: readonly string[]): string {
  return texts.join("\n\n");
}

// Fills the placeholders of a prompt file: {maxTextChars} with the memory text limit, {emotions} with Max's emotion ids.
export function fillPromptPlaceholders(text: string, maxTextChars: number): string {
  return text.replaceAll("{maxTextChars}", String(maxTextChars)).replaceAll("{emotions}", emotionsSection());
}

// The direction section: the director's direction for the player (architecture.md section 5.16).
export function directionSection(text: string): string {
  return ["## Direction", text].join("\n");
}

// The setup section: the labels of the actions the harness took on the starting screens (the deck, then the difficulty).
// Null when it took none.
export function setupSection(labels: readonly string[]): string | null {
  if (labels.length === 0) {
    return null;
  }
  return ["## Setup", `The harness chose your starting deck: ${labels.join("; ")}.`].join("\n");
}

// The memory index the player sees: one line per top-level memory or link, sorted by path. The rest of the tree is reached
// with a list op, so the index stays the same while the agent saves below the top level.
export function memoryIndexSection(memories: readonly Memory[], links: readonly MemoryLink[]): string {
  return indexSection(
    indexEntries(memories, links).filter((entry) => !entry.path.includes("/")),
    "Top-level notes only, as `path: title [conditions]`; sub-notes are under them.",
  );
}

// The top-level index as the director sees it: the player's index, plus the number of notes below each top-level note (at
// any depth). A link counts as a note at its own path. The counts change when a save goes below the top level, which is why
// the player's index, a cached prompt prefix, leaves them out.
export function directorIndexSection(memories: readonly Memory[], links: readonly MemoryLink[]): string {
  const entries = indexEntries(memories, links);
  const below = (path: string): number => entries.filter((entry) => entry.path.startsWith(`${path}/`)).length;
  return indexSection(
    entries.filter((entry) => !entry.path.includes("/")),
    "Top-level notes only, as `path: title [conditions] (notes below)`; the count covers every sub-note, at any depth.",
    (entry) => {
      const count = below(entry.path);
      return count === 0 ? indexLine(entry) : `${indexLine(entry)} (${String(count)} ${count === 1 ? "note" : "notes"} below)`;
    },
  );
}

// The memory index with every memory and link, at any depth: what the memory auditor audits.
export function fullMemoryIndexSection(memories: readonly Memory[], links: readonly MemoryLink[]): string {
  return indexSection(indexEntries(memories, links), "Every note, at any depth, as `path: title [conditions]`.");
}

// The memories and the links as index entries, in path order. A link's entry is its own path with its target's title and
// conditions, and `link` names the target.
function indexEntries(memories: readonly Memory[], links: readonly MemoryLink[]): MemoryEntry[] {
  const linkEntries = links.map(
    (link): MemoryEntry => ({ path: link.path, title: link.title, conditions: link.conditions, link: link.target }),
  );
  return [...memories, ...linkEntries].sort((a, b) => (a.path < b.path ? -1 : 1));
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

// One memory as the index and a list result show it: "path: title [conditions]". A link shows its target:
// "path -> target: title [conditions]".
export function indexLine(entry: MemoryEntry): string {
  const conditions = entry.conditions.length === 0 ? NO_CONDITIONS : entry.conditions.map(conditionKey).join(", ");
  const arrow = entry.link === undefined ? "" : ` -> ${entry.link}`;
  return `${entry.path}${arrow}: ${entry.title} [${conditions}]`;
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

type MoveOutcome =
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

// The text of a summary request: the summary prompt, then the memory prompt after a blank line when memory is on.
export function summaryRequestText(summaryPrompt: string, memoryPrompt: string | null): string {
  const base = memoryPrompt === null ? summaryPrompt : `${summaryPrompt.trimEnd()}\n\n${memoryPrompt.trim()}`;
  return base.trimEnd();
}

// The one action the final turn offers: the central card of the game's end screen.
export function finalAction(outcome: EndedOutcome): { id: string; label: string } {
  return outcome === "won" ? { id: "rejoice", label: "Rejoice" } : { id: "grieve", label: "Grieve" };
}

// The final turn's prompt: the prompt file's text with its {outcome} placeholder replaced by won or lost.
export function finalPromptText(template: string, outcome: EndedOutcome): string {
  return template.replaceAll("{outcome}", outcome);
}

// The user message that opens a run's first request.
export const NEW_RUN = "New run.";

// The user message that asks for a run_code call after a reply with text and no call.
export const CALL_RUN_CODE = `Call ${RUN_CODE}.`;

// The reason given for a run_code call that is not run when the reply offers no other tool.
export const ONLY_RUN_CODE = `the only tool is ${RUN_CODE}`;

// The user message that asks for the summary as plain text when a summary reply called a tool, whatever text it carried.
export const SUMMARY_NUDGE = "Now write the summary as plain text, with no tool call.";

// The user message that reminds Max to speak after a run of decisions with no line: `decisions` accepted actions since
// the last line. It opens the next play request, so the script can speak before it acts.
export function speakNudge(decisions: number): string {
  return `You have not spoken for ${String(decisions)} decisions. Remember to call \`speak(text, emotion)\` once in a while.`;
}

// The tool message of a run_code call that was not run.
export function notRunText(reason: string): string {
  return `not run: ${reason}`;
}

// The user message that asks for the final action again, as the final turn's last reply did not make it.
export function finalReAsk(actionId: string): string {
  return `End the turn with \`${actionId}()\`.`;
}

// The most entries the restored environment lists; the rest are counted, and env.list() shows them all.
const RESTORED_ENV_LIMIT = 100;

// The environment restored at the start of a run, one line per name: its kind, size and whether it is broken.
export function restoredEnvSection(entries: readonly EnvSummary[]): string {
  if (entries.length === 0) {
    return ["## Restored environment", "Nothing is stored yet."].join("\n");
  }
  const lines = entries.slice(0, RESTORED_ENV_LIMIT).map((entry) => {
    const broken = entry.broken ? ", broken" : "";
    return `- ${entry.name}: ${entry.kind}, ${String(entry.bytes)} bytes${broken}`;
  });
  const more = entries.length - RESTORED_ENV_LIMIT;
  if (more > 0) {
    lines.push(`… and ${String(more)} more (env.list() shows all)`);
  }
  return ["## Restored environment", ...lines].join("\n");
}

// The sections joined into one message, with the null ones left out.
export function joinSections(sections: readonly (string | null)[]): string {
  return sections.filter((section): section is string => section !== null).join("\n\n");
}

// The single user message that opens the history after a summary: the summary, the last script output (null when the
// last script was a summary's), the direction section (the latest one given, null for none), the memory index when it
// changed during the run, the memories auto-loaded for this message, then the setup section (null when none).
export function resetMessage(
  summary: string,
  lastOutput: string | null,
  changedIndex: string | null,
  memories: string | null,
  direction: string | null,
  setup: string | null,
): string {
  const parts = [
    `## Summary of the run so far\n\n${summary}`,
    lastOutput === null ? null : `## Last script output\n\n${lastOutput}`,
    direction,
    changedIndex,
    memories,
    setup,
  ];
  return joinSections(parts);
}
