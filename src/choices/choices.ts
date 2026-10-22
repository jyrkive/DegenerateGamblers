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
}

// A decision as the resolver needs it. The live Decision satisfies it, and so does a stored observation, so the same
// code reads both.
export interface ChoiceScreen {
  actions: readonly { id: string; label?: string | undefined }[];
  options?: readonly unknown[] | undefined;
  offers?: readonly { kind: string; id: string; name: string }[] | undefined;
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
  return null;
}

// The tracked options of a live decision, or null when the screen is not one of the tracked ones.
export function trackedDecisionChoices(decision: Decision | null): TrackedChoice[] | null {
  return decision === null ? null : trackedChoices(decision);
}

// The tracked options of a stored observation's decision, or null when the screen is not one of the tracked ones.
export function trackedObservationChoices(decision: Decision | null | undefined): TrackedChoice[] | null {
  return decision === null || decision === undefined ? null : trackedChoices(decision);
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
