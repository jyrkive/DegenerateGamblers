import { CHOICE_NAMES, type ChoiceKind, type TrackedChoice } from "./choices.js";
import type { ChoiceHistory, ChoiceStats } from "./history.js";

// The section of the move message that tells the agent how often each offered choice has been taken before.
//
// The agent is told the counts and asked to experiment: a choice nobody has taken is worth trying, and a choice taken
// every time is worth trying less. The counts are of past runs, so they are evidence, not a rule.

export interface ChoicePromptOptions {
  // The choices on offer now, as the resolver read them.
  choices: readonly TrackedChoice[];
  // The history of every choice over the past runs.
  history: ChoiceHistory;
  // The runs the history covers. Shown so the agent knows how much evidence there is.
  runs: number;
}

// The section for a move, or null when the screen offers no tracked choice.
export function choiceHistorySection(options: ChoicePromptOptions): string | null {
  const { choices, history } = options;
  const kind = choices[0]?.kind;
  if (kind === undefined) {
    return null;
  }
  const lines: string[] = [];
  lines.push(`## Choice history (${CHOICE_NAMES[kind]})`);
  lines.push("");
  if (options.runs === 0) {
    lines.push("No past runs to learn from yet. This is the first one.");
    return lines.join("\n");
  }
  lines.push(
    `Past runs took these ${CHOICE_NAMES[kind].toLowerCase()}s this often. "Taken" counts the times a run picked it:`,
  );
  for (const choice of choices) {
    lines.push(`- ${choice.name}: ${describe(statsOf(history, choice))}`);
  }
  lines.push("");
  lines.push(
    "Experiment: prefer an option that has been taken rarely, or never. A count of 0 means no past run took it, " +
      "so you would be the first. The counts are of past runs, not of what is best for this run, so weigh them " +
      "against what the options do.",
  );
  return lines.join("\n");
}

// The counts of one choice, as the section shows them.
export function describe(stats: ChoiceStats | null): string {
  if (stats === null) {
    return "never offered before";
  }
  const offered = stats.offered === 1 ? "offered once" : `offered ${String(stats.offered)} times`;
  if (stats.taken === 0) {
    return `${offered}, never taken`;
  }
  const taken = stats.taken === 1 ? "taken once" : `taken ${String(stats.taken)} times`;
  return `${offered}, ${taken}`;
}

// The statistics of one choice, or null when it has never been offered.
export function statsOf(history: ChoiceHistory, choice: TrackedChoice): ChoiceStats | null {
  const byName = history.stats.get(choice.kind);
  if (byName === undefined) {
    return null;
  }
  return byName.get(choice.name) ?? null;
}

// The kinds of choice the history covers, for the summary the agent reads.
export function kindsOf(history: ChoiceHistory): ChoiceKind[] {
  return [...history.stats.keys()];
}
