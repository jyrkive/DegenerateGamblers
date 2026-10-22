import type { Decision } from "../protocol/index.js";

// The harness's choices on the deck_selection screen when startingDeck mode is "harness" (architecture.md section 4).
// Pure: the loop acts on what these return and never asks the model.

export type LegalAction = Decision["actions"][number];

export interface SetupChoice {
  action: LegalAction;
  // Why the harness chose this action, for the viewer and the log.
  reason: string;
}

// The deck the harness takes: the first offered priority deck, else random_deck, else the first deck offered. Null when
// the screen offers no deck at all (back is never taken).
export function chooseDeck(actions: readonly LegalAction[], priority: readonly string[]): SetupChoice | null {
  for (const deckId of priority) {
    const action = actions.find((candidate) => candidate.id === `deck:${deckId}`);
    if (action !== undefined) {
      return { action, reason: "first offered priority deck" };
    }
  }
  const random = actions.find((candidate) => candidate.id === "random_deck");
  if (random !== undefined) {
    return { action: random, reason: "no priority deck offered: random deck" };
  }
  const first = actions.find((candidate) => candidate.id.startsWith("deck:"));
  if (first !== undefined) {
    return { action: first, reason: "no priority deck offered: first deck" };
  }
  return null;
}

// The deck the harness takes in mode "weighted": drawn at random from the offered decks, each weighted 1 / (1 + times it
// was taken before), so the less used decks come up more often. counts is keyed by deck id; a deck missing from it was
// never taken. random returns a number in [0, 1). Null when the screen offers no deck at all.
export function chooseWeightedDeck(
  actions: readonly LegalAction[],
  counts: ReadonlyMap<string, number>,
  random: () => number,
): SetupChoice | null {
  const decks = actions.flatMap((action): { action: LegalAction; taken: number; weight: number }[] => {
    if (!action.id.startsWith("deck:")) {
      return [];
    }
    const taken = counts.get(action.id.slice("deck:".length)) ?? 0;
    return [{ action, taken, weight: 1 / (1 + taken) }];
  });
  if (decks.length === 0) {
    return null;
  }
  const total = decks.reduce((sum, deck) => sum + deck.weight, 0);
  let remaining = random() * total;
  for (const deck of decks) {
    remaining -= deck.weight;
    if (remaining < 0) {
      return { action: deck.action, reason: weightedReason(deck.taken, decks.length) };
    }
  }
  const last = decks[decks.length - 1];
  return last === undefined ? null : { action: last.action, reason: weightedReason(last.taken, decks.length) };
}

function weightedReason(taken: number, offered: number): string {
  return `weighted random deck (taken ${String(taken)} times before, ${String(offered)} decks offered)`;
}

// The difficulty the harness takes, on the screen after the deck: the configured level if offered, else the lowest
// level offered. With no chips, confirm_deck. Null when neither is offered.
export function chooseDifficulty(actions: readonly LegalAction[], difficulty: number | null): SetupChoice | null {
  const levels = actions.flatMap((action): { action: LegalAction; level: number }[] => {
    const level = difficultyLevelOf(action.id);
    return level === null ? [] : [{ action, level }];
  });
  if (levels.length > 0) {
    const configured = difficulty === null ? undefined : levels.find((entry) => entry.level === difficulty);
    if (configured !== undefined) {
      return { action: configured.action, reason: "configured difficulty" };
    }
    const lowest = levels.reduce((best, entry) => (entry.level < best.level ? entry : best));
    const reason = difficulty === null ? "no difficulty configured: lowest offered" : "configured difficulty not offered: lowest offered";
    return { action: lowest.action, reason };
  }
  const confirm = actions.find((candidate) => candidate.id === "confirm_deck");
  if (confirm !== undefined) {
    return { action: confirm, reason: "no difficulty chips: confirm the deck" };
  }
  return null;
}

// The chip level of a difficulty:<n> action id, or null for any other id.
export function difficultyLevelOf(actionId: string): number | null {
  const match = /^difficulty:(\d+)$/.exec(actionId);
  if (match === null) {
    return null;
  }
  return Number(match[1]);
}
