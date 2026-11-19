import type { CardView, HiddenCard, JsonRecord, Observation } from "../protocol/index.js";

// The model view of an observation (architecture.md section 5.15): the text the model reads of each observation. The
// bridge's observation is not changed. The view drops the values a card shows by default, and leaves the piles and the
// player's sleeve out unless a move asks for them. view_cards shows one pile, or the sleeve, when the model asks for it.

export interface ModelViewOptions {
  // Whether the decks show: run.deck and the foe's deck. Off, both are removed and nothing takes their place.
  decks: boolean;
  // Whether the piles show: each side's drawPile and discardPile. Off, all four are removed and nothing takes their
  // place. drawCount is never shown.
  piles: boolean;
  // Whether the player's sleeve shows: encounter.player.hand. Off, it is removed and nothing takes its place. The foe
  // has no sleeve, so opponentSide.hand is never removed.
  sleeve: boolean;
}

// The options of a move that shows no pile and no sleeve.
export const HIDDEN_PILES: ModelViewOptions = { decks: false, piles: false, sleeve: false };

// The piles view_cards shows. The sleeve, the encounter piles and the foe's cards are shown only during an encounter.
export const PILE_NAMES = [
  "sleeve",
  "draw_pile",
  "discard_pile",
  "deck",
  "opponent_draw_pile",
  "opponent_discard_pile",
  "opponent_deck",
] as const;
export type PileName = (typeof PILE_NAMES)[number];

// Every key of a card view (cardViewSchema). An object with all of them is a card, with or without a source.
const CARD_KEYS = ["id", "name", "suit", "value", "x", "foil", "text", "flags"];

type Loose = Record<string, unknown>;

// The observation as the model reads it, as a JSON record. The result is a copy: the observation is not changed.
export function modelObservation(observation: Observation, options: ModelViewOptions): JsonRecord {
  const view = copyCompacted(observation) as Loose;
  const runView = recordOf(view.run);
  const encounterView = recordOf(view.encounter);
  // The floor's rooms and events are for the director only (direction.ts reads the raw observation), never the player.
  if (runView !== null) {
    delete runView.floorRooms;
    delete runView.floorEvents;
  }
  if (runView !== null && !options.decks) {
    delete runView.deck;
  }
  const opponentView = recordOf(encounterView?.opponent);
  if (opponentView !== null && !options.decks) {
    delete opponentView.deck;
  }
  for (const side of [recordOf(encounterView?.player), recordOf(encounterView?.opponentSide)]) {
    if (side !== null) {
      delete side.drawCount;
      if (!options.piles) {
        delete side.drawPile;
        delete side.discardPile;
      } else if (Array.isArray(side.discardPile)) {
        // Shown in reverse of the bridge's order, like view_cards shows it.
        side.discardPile.reverse();
      }
    }
  }
  const playerView = recordOf(encounterView?.player);
  if (playerView !== null && !options.sleeve) {
    delete playerView.hand;
  }
  // The run's relics and charms are the same ones the encounter's player side lists, so the list is shown once.
  const { run, encounter } = observation;
  if (runView !== null && run !== null && encounter !== null) {
    if (sameIds(run.relics.map((relic) => relic.id), encounter.player.relics.map((relic) => relic.id))) {
      delete runView.relics;
    }
    if (sameIds(run.luckyCharms.map((charm) => charm.id), encounter.player.luckyCharms.map((charm) => charm.id))) {
      delete runView.luckyCharms;
    }
  }
  return view as JsonRecord;
}

// The text of one pile, as view_cards shows it: a heading with the card count, then the cards as one line of compact JSON.
// The pile is read from the observation given. A refusal is one sentence.
export type PileView = { ok: true; text: string; count: number } | { ok: false; error: string };

export function pileView(observation: Observation, pile: PileName): PileView {
  const source = pileCards(observation, pile);
  if (!source.ok) {
    return source;
  }
  const { cards } = source;
  // The bridge sorts the draw piles by collection order, so their order is not the order they are drawn in. Only the
  // draw piles get the sorting note and, when empty, the line about the shuffle.
  const drawn = pile === "draw_pile" || pile === "opponent_draw_pile";
  const countText = `${String(cards.length)} ${cards.length === 1 ? "card" : "cards"}`;
  const heading = `## ${pileLabel(pile)} (${countText}${drawn ? ", sorted, not in draw order" : ""})`;
  const lines = [heading, "```json", modelCardsJson(cards), "```"];
  if (drawn && cards.length === 0) {
    lines.push("A hit shuffles the discard pile into the draw pile.");
  }
  return { ok: true, text: lines.join("\n"), count: cards.length };
}

// The compact JSON of a list of cards, as the model reads a pile: one line, every card compacted (see compactCard).
export function modelCardsJson(cards: readonly (CardView | HiddenCard)[]): string {
  return JSON.stringify(copyCompacted(cards));
}

// The compact JSON of one card (or a hidden card), as the model reads it in a pile.
export function modelCardJson(card: CardView | HiddenCard): string {
  return JSON.stringify(copyCompacted(card));
}

type PileCards = { ok: true; cards: readonly (CardView | HiddenCard)[] } | { ok: false; error: string };

function pileCards(observation: Observation, pile: PileName): PileCards {
  const { run, encounter } = observation;
  if (pile === "deck") {
    return run === null
      ? { ok: false, error: "the deck is not shown: no run is in progress." }
      : { ok: true, cards: run.deck };
  }
  const label = pileLabel(pile).toLowerCase();
  if (encounter === null) {
    return { ok: false, error: `the ${label} is shown only during an encounter.` };
  }
  if (pile === "opponent_deck") {
    return { ok: true, cards: encounter.opponent.deck };
  }
  if (pile === "sleeve") {
    // The hand's order is the order play_hand:<i> indexes, so the sleeve is shown as the observation has it.
    return { ok: true, cards: encounter.player.hand };
  }
  if (pile === "discard_pile" || pile === "opponent_discard_pile") {
    // The bridge sends a discard pile as an array, never null, so it is never refused as hidden.
    // Both discard piles are shown in reverse of the order the bridge sends (the agent misread the viewer order).
    const discardPile = pile === "discard_pile" ? encounter.player.discardPile : encounter.opponentSide.discardPile;
    return { ok: true, cards: [...discardPile].reverse() };
  }
  const drawPile = pile === "draw_pile" ? encounter.player.drawPile : encounter.opponentSide.drawPile;
  if (drawPile === null) {
    return { ok: false, error: `the ${label} is hidden right now, so it cannot be viewed.` };
  }
  return { ok: true, cards: drawPile };
}

function pileLabel(pile: PileName): string {
  switch (pile) {
    case "sleeve":
      return "Sleeve";
    case "draw_pile":
      return "Draw pile";
    case "discard_pile":
      return "Discard pile";
    case "deck":
      return "Deck";
    case "opponent_draw_pile":
      return "Opponent draw pile";
    case "opponent_discard_pile":
      return "Opponent discard pile";
    case "opponent_deck":
      return "Opponent deck";
  }
}

// A copy of the value in which every card is compacted. Arrays and objects are copied and walked; other values are kept.
function copyCompacted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry: unknown) => copyCompacted(entry));
  }
  if (!isRecord(value)) {
    return value;
  }
  const copy: Loose = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = copyCompacted(entry);
  }
  return isCard(copy) ? compactCard(copy) : copy;
}

// A card without the values that are the default: foil false, empty text, no flags. Its id, name, suit, value and x stay.
function compactCard(card: Loose): Loose {
  return Object.fromEntries(Object.entries(card).filter(([key, value]) => !isDefaultCardValue(key, value)));
}

function isDefaultCardValue(key: string, value: unknown): boolean {
  switch (key) {
    case "foil":
      return value === false;
    case "text":
      return value === "";
    case "flags":
      return Array.isArray(value) && value.length === 0;
    default:
      return false;
  }
}

function isCard(value: Loose): boolean {
  return CARD_KEYS.every((key) => key in value);
}

// Whether two lists name the same ids, in any order. Relic ids are text and charm ids numbers; both compare as text.
function sameIds(first: readonly (string | number)[], second: readonly (string | number)[]): boolean {
  const left = first.map(String).sort();
  const right = second.map(String).sort();
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function isRecord(value: unknown): value is Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Loose | null {
  return isRecord(value) ? value : null;
}
