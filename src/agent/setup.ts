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
