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

// The result of chooseDifficulty. "chosen" takes choice. "not_offered" means a level is configured (1 to 4, or 0 when
// chips are offered) but no chip for it is on the screen: offered lists the difficulty:<n> ids the screen does offer (empty
// when there are no chips). "none" means the screen offers neither a chip nor confirm_deck.
export type DifficultyPick =
  | { kind: "chosen"; choice: SetupChoice }
  | { kind: "not_offered"; configured: number; offered: readonly string[] }
  | { kind: "none" };

// The difficulty the harness takes, on the screen after the deck. A configured level must be offered: it is taken if it
// is, else the result is not_offered. With none configured (null), the lowest level offered is taken. With no chips at
// all, confirm_deck is taken when the configured level is 0 or null (a fresh profile has no chips; that is Play it Safe);
// a configured level of 1 or more is not_offered.
export function chooseDifficulty(actions: readonly LegalAction[], difficulty: number | null): DifficultyPick {
  const levels = actions.flatMap((action): { action: LegalAction; level: number }[] => {
    const level = difficultyLevelOf(action.id);
    return level === null ? [] : [{ action, level }];
  });
  if (levels.length > 0) {
    if (difficulty === null) {
      const lowest = levels.reduce((best, entry) => (entry.level < best.level ? entry : best));
      return { kind: "chosen", choice: { action: lowest.action, reason: "no difficulty configured: lowest offered" } };
    }
    const configured = levels.find((entry) => entry.level === difficulty);
    if (configured === undefined) {
      return { kind: "not_offered", configured: difficulty, offered: levels.map((entry) => entry.action.id) };
    }
    return { kind: "chosen", choice: { action: configured.action, reason: "configured difficulty" } };
  }
  const confirm = actions.find((candidate) => candidate.id === "confirm_deck");
  if (confirm === undefined) {
    return { kind: "none" };
  }
  if (difficulty === null || difficulty === 0) {
    return { kind: "chosen", choice: { action: confirm, reason: "no difficulty chips: confirm the deck" } };
  }
  return { kind: "not_offered", configured: difficulty, offered: [] };
}

// The chip level of a difficulty:<n> action id, or null for any other id.
export function difficultyLevelOf(actionId: string): number | null {
  const match = /^difficulty:(\d+)$/.exec(actionId);
  if (match === null) {
    return null;
  }
  return Number(match[1]);
}
