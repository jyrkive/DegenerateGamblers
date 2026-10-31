import type { LogStore, ChoicePick, ChoicePickRow } from "../logs/store.js";
import { isRecorded, trackedObservationChoices, type ChoiceKind, type TrackedChoice } from "./choices.js";

// How often each offered choice was on offer and how often it was taken, over the runs stored in the log database.
//
// The name is the identity of a choice, because every run records it: a floor's name, a chip's name, a charm's name.
// The id is the bridge's stable id, which only the runs with offers record; the name is used to join them up.
//
// A choice that was on offer but not taken still counts as offered, so the agent can tell an option nobody has ever
// taken from one that is taken every time.

export interface ChoiceStats {
  kind: ChoiceKind;
  name: string;
  id: string;
  // How many times this choice was on offer.
  offered: number;
  // How many times this choice was taken.
  taken: number;
}

// The statistics of every choice, by kind and name.
export interface ChoiceHistory {
  // The runs the counts cover.
  runs: number;
  // The statistics of each choice, by kind and by name.
  stats: Map<ChoiceKind, Map<string, ChoiceStats>>;
}

// The runs whose choices have not been counted yet, and the picks of those runs.
export interface ChoiceScan {
  runIds: string[];
  picks: ChoicePick[];
}

// Counts the choices of every agent run in the log database that has not been counted yet.
//
// The scan reads each run's stored events: an observation says which choices were on offer, and the answer that
// followed says which one was taken. Only accepted actions count: a refused action changed nothing.
export function scanChoiceHistory(store: LogStore): ChoiceScan {
  const runIds: string[] = [];
  const picks: ChoicePick[] = [];
  for (const run of store.listAgentRuns()) {
    if (store.hasScannedChoices(run.id)) {
      continue;
    }
    runIds.push(run.id);
    picks.push(...picksOfRun(store, run.id));
  }
  return { runIds, picks };
}

// The picks of one run: one row per offered choice, with the taken one marked.
export function picksOfRun(store: LogStore, runId: string): ChoicePick[] {
  const rows: ChoicePick[] = [];
  for (const screen of screensOfRun(store, runId)) {
    for (const [rank, choice] of screen.choices.entries()) {
      // A choice that is not recorded (the Secret Passage's Stay) leaves no row, so it counts as neither offered nor taken.
      if (!isRecorded(choice)) {
        continue;
      }
      rows.push({
        runId,
        kind: choice.kind,
        name: choice.name,
        id: choice.id,
        offered: true,
        taken: screen.takenRank === rank,
      });
    }
  }
  return rows;
}

// The tracked screens of one run, with the choice that was taken on each.
interface TrackedScreen {
  choices: TrackedChoice[];
  // The rank of the chosen option among the tracked actions, or null when the screen's choice was not one of them.
  takenRank: number | null;
}

function screensOfRun(store: LogStore, runId: string): TrackedScreen[] {
  const screens: TrackedScreen[] = [];
  const offered = new Map<number, TrackedChoice[]>();
  const answers = new Map<number, string>();
  const accepted = new Set<number>();
  for (const event of store.readRunChoiceEvents(runId)) {
    switch (event.type) {
      case "observation": {
        const choices = trackedObservationChoices(event.observation.decision, event.observation.run?.floor);
        if (choices !== null) {
          offered.set(event.seq, choices);
        }
        break;
      }
      case "answer": {
        if (event.invalid === null && event.actionId !== null) {
          answers.set(event.seq, event.actionId);
        }
        break;
      }
      case "act_result": {
        if (event.accepted) {
          accepted.add(event.seq);
        }
        break;
      }
    }
  }
  for (const [seq, choices] of offered) {
    const answer = answers.get(seq);
    const rank = answer === undefined || !accepted.has(seq) ? -1 : choices.findIndex((choice) => choice.actionId === answer);
    screens.push({ choices, takenRank: rank < 0 ? null : rank });
  }
  return screens;
}

// The history of every choice, from the rows of the database. The rows are one per run and choice, and each holds
// how many times that run offered the choice and took it, so the totals are the times it was offered and taken.
export function historyFromRows(rows: readonly ChoicePickRow[], runs: number): ChoiceHistory {
  const stats = new Map<ChoiceKind, Map<string, ChoiceStats>>();
  for (const row of rows) {
    const kind = asChoiceKind(row.kind);
    if (kind === null) {
      continue;
    }
    const entry = statsOf(stats, kind, row.name);
    // A later row may know the id of a choice an earlier row did not.
    if (entry.id === "" && row.id !== "") {
      entry.id = row.id;
    }
    entry.offered += row.offered;
    entry.taken += row.taken;
  }
  return { runs, stats };
}

// Counts one choice of the run now playing, so the agent sees its own picks as it goes. The same choice taken again
// later in the run counts again, because the screen comes up once per floor.
export function countPick(history: ChoiceHistory, pick: ChoicePick): void {
  const entry = statsOf(history.stats, pick.kind, pick.name);
  if (pick.offered) {
    entry.offered += 1;
  }
  if (pick.taken) {
    entry.taken += 1;
  }
}

// The statistics of one choice in a map of them, creating the entry when it is new.
function statsOf(
  stats: Map<ChoiceKind, Map<string, ChoiceStats>>,
  kind: ChoiceKind,
  name: string,
): ChoiceStats {
  let byName = stats.get(kind);
  if (byName === undefined) {
    byName = new Map();
    stats.set(kind, byName);
  }
  let entry = byName.get(name);
  if (entry === undefined) {
    entry = { kind, name, id: "", offered: 0, taken: 0 };
    byName.set(name, entry);
  }
  return entry;
}

// The kind a row names, or null when it names a kind the harness does not track.
export function asChoiceKind(kind: string): ChoiceKind | null {
  switch (kind) {
    case "floor":
    case "chip":
    case "charm":
      return kind;
    default:
      return null;
  }
}
