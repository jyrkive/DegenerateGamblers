import type { Decision } from "../protocol/observation.js";

// The kinds of offered choice the harness tracks (architecture.md section 5.10): the floor to enter next, the Unique
// Chip to take, and the Lucky Charm to take. Each has the action prefix the bridge uses on that screen and the kind
// its offers carry in decision.offers.
export const CHOICE_KINDS = ["floor", "chip", "charm"] as const;
export type ChoiceKind = (typeof CHOICE_KINDS)[number];

const ACTION_PREFIXES: Record<ChoiceKind, string> = {
  floor: "land:",
  chip: "relic:",
  charm: "charm:",
};

// The action prefix of the Secret Passage's two options, which are floors too (see passageChoices).
const EVENT_PREFIX = "event:";

const OFFER_KINDS: Record<ChoiceKind, string> = {
  floor: "floor",
  chip: "chip",
  charm: "charm",
};

// What the agent is told each kind of option is.
export const CHOICE_NAMES: Record<ChoiceKind, string> = {
  floor: "Floor",
  chip: "Unique Chip",
  charm: "Lucky Charm",
};

// One offered option of a tracked screen: the action that takes it, the stable id the history counts it by and the
// name the agent reads.
export interface TrackedChoice {
  kind: ChoiceKind;
  actionId: string;
  id: string;
  name: string;
  // False when the choice is shown with its counts but never recorded, so it does not count as offered or taken. Absent
  // means recorded. See isRecorded.
  record?: boolean;
}

// Whether a choice is counted in the history. Only the Secret Passage's Stay is not: it keeps the run on its floor.
export function isRecorded(choice: TrackedChoice): boolean {
  return choice.record !== false;
}

// A decision as the resolver needs it. The live Decision satisfies it, and so does a stored observation, so the same
// code reads both.
export interface ChoiceScreen {
  actions: readonly { id: string; label?: string | undefined }[];
  options?: readonly unknown[] | undefined;
  offers?: readonly { kind: string; id: string; name: string }[] | undefined;
  // The id of the floor the run is on now (run.floor). Only the Secret Passage needs it, to tell its Stay option apart.
  floor?: string | undefined;
}

// The tracked options of a decision, or null when the screen is not one of the tracked ones.
//
// The bridge offers the id of each option in decision.offers (architecture.md section 3.1), so the history is counted
// by stable ids rather than by the option's position. The resolver gives up (returns null) when the offers of the
// tracked kind do not line up with the tracked actions, because then an id could be attached to the wrong option.
export function trackedChoices(decision: ChoiceScreen): TrackedChoice[] | null {
  for (const kind of CHOICE_KINDS) {
    const prefix = ACTION_PREFIXES[kind];
    const actions = decision.actions.filter((action) => action.id.startsWith(prefix));
    if (actions.length === 0) {
      continue;
    }
    const offers = (decision.offers ?? []).filter((offer) => offer.kind === OFFER_KINDS[kind]);
    if (offers.length !== actions.length) {
      return null;
    }
    return actions.map((action, rank): TrackedChoice => {
      const offer = offers[rank];
      // The index in the action id points into decision.options (architecture.md section 3.1).
      const option = decision.options?.[indexOf(action.id, prefix) ?? rank];
      const name = optionName(option) ?? offer?.name ?? action.id;
      return { kind, actionId: action.id, id: offer?.id ?? "", name };
    });
  }
  return passageChoices(decision);
}

// The Secret Passage (EventChangeDirection) is a choice between two floors, and its event: actions carry the floor each
// option takes, in the offers. Split takes the other floor, and Stay keeps the run on the current one. Stay is tracked
// (so the agent sees its counts) but not recorded: only the floor that Split takes counts as offered and taken.
//
// The current floor says which offer is Stay. The screen is not tracked unless exactly one offer is the current floor,
// because otherwise the options cannot be told apart and a Stay could be recorded as a floor taken.
function passageChoices(decision: ChoiceScreen): TrackedChoice[] | null {
  const actions = decision.actions.filter((action) => action.id.startsWith(EVENT_PREFIX));
  const offers = (decision.offers ?? []).filter((offer) => offer.kind === OFFER_KINDS.floor);
  const here = decision.floor;
  if (actions.length === 0 || offers.length !== actions.length || here === undefined) {
    return null;
  }
  if (offers.filter((offer) => offer.id === here).length !== 1) {
    return null;
  }
  const choices: TrackedChoice[] = [];
  for (const [rank, action] of actions.entries()) {
    const offer = offers[rank];
    if (offer === undefined) {
      return null;
    }
    const choice: TrackedChoice = { kind: "floor", actionId: action.id, id: offer.id, name: offer.name };
    choices.push(offer.id === here ? { ...choice, record: false } : choice);
  }
  return choices;
}

// The tracked options of a live decision, or null when the screen is not one of the tracked ones. The floor is the
// run's current floor (run.floor), which the decision does not carry.
export function trackedDecisionChoices(decision: Decision | null, floor?: string): TrackedChoice[] | null {
  return decision === null ? null : trackedChoices({ ...decision, floor });
}

// The tracked options of a stored observation's decision, or null when the screen is not one of the tracked ones.
export function trackedObservationChoices(
  decision: Decision | null | undefined,
  floor?: string,
): TrackedChoice[] | null {
  return decision === null || decision === undefined ? null : trackedChoices({ ...decision, floor });
}

// The index an action id names after its prefix, or null when it names none.
function indexOf(actionId: string, prefix: string): number | null {
  const suffix = actionId.slice(prefix.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : null;
}

// The name of an option, when it has one. A hidden option has none.
export function optionName(option: unknown): string | null {
  if (typeof option !== "object" || option === null || !("name" in option)) {
    return null;
  }
  const name: unknown = option.name;
  return typeof name === "string" ? name : null;
}
