import type { CardView, EncounterState, HiddenCard, Observation } from "../protocol/index.js";

// The cards whose effects_list has clicked_effect: the ones that get an exploit() method. The game does not check for
// hidden cards, but the bridge does not offer exploits on them, so a hidden card has none.
export const EXPLOITABLE_CARD_IDS: readonly string[] = [
  "073", "133", "140", "149", "154", "164", "166", "168", "172", "173", "191", "212", "214", "216", "217", "221", "222",
  "223", "225", "226", "227", "228", "232", "236", "250", "253", "254", "256", "266", "272", "275", "283", "285", "291",
  "301", "302", "310", "319", "322",
];

// The relics with an activate_relic action, and the charms with an activate_charm action (the player's Genie Lamp).
export const ACTIVATABLE_RELIC_IDS: readonly string[] = ["001", "002"];
export const ACTIVATABLE_CHARM_IDS: readonly number[] = [48];

const CARD = {
  jimbo: "300",
  darkMage: "152",
  officialTrumpCard: "162",
  kingOfSpaceAndTime: "238",
  aceInTheHole: "251",
  timeCard: "172",
  lockpicking: "216",
  fakeId: "319",
} as const;

const BARGAINING_CHIP = "001";
const GENIE_LAMP = 48;

// The Jacks, for King of Space and Time.
const JACK_IDS: readonly string[] = ["011", "024", "037", "050", "075", "191", "222", "223", "224", "225", "226", "269"];

// What an action needs that a function call would not show. A request names the object: a position in the hand, a
// play pile, the relics or the charms.
export type AbilityRequest =
  | { kind: "play"; index: number }
  | { kind: "exploit"; zone: "play_pile" | "foe_play_pile"; index: number }
  | { kind: "activate_relic"; index: number }
  | { kind: "activate_charm"; index: number };

interface PileView {
  readonly cards: CardView[];
  readonly hidden: boolean;
}

// The suffix that lists the offered ids, which every ActionUnavailable ends with: "; offered: hit, stand", or "; offered: none".
export function offeredSuffix(offered: readonly string[]): string {
  return `; offered: ${offered.length > 0 ? offered.join(", ") : "none"}`;
}

// The message for an action that is not offered: the reason when the visible state shows one, else "not offered now".
// A null request is a global action, which has no reason beyond "not offered now". It ends with the offered ids.
export function unavailableReason(
  request: AbilityRequest | null,
  observation: Observation,
  offered: readonly string[],
): string {
  const reason = specificReason(request, observation) ?? "not offered now";
  return reason + offeredSuffix(offered);
}

function specificReason(request: AbilityRequest | null, observation: Observation): string | null {
  if (request === null) {
    return null;
  }
  if (observation.phase !== "encounter") {
    return `the action belongs to another phase (now ${observation.phase})`;
  }
  const encounter = observation.encounter;
  if (encounter === null) {
    return null;
  }
  switch (request.kind) {
    case "play":
      return playReason(request.index, encounter);
    case "exploit":
      return exploitReason(request.zone, request.index, encounter);
    case "activate_relic":
      return relicReason(request.index, encounter);
    case "activate_charm":
      return charmReason(request.index, encounter);
  }
}

// A sleeve card: Jimbo's block, the Advantage a non-foil card costs, then the card's own condition.
function playReason(index: number, encounter: EncounterState): string | null {
  const player = encounter.player;
  const card = player.hand[index];
  if (card === undefined) {
    return "that card is not in your hand";
  }
  const pile = visibleCards(player.playPile);
  if (player.playPile.length >= 5 && pile.cards.some(item => item.id === CARD.jimbo)) {
    return "Jimbo (300) blocks sleeve play while your play pile holds 5 or more cards";
  }
  if (!card.foil && player.advantage < 1) {
    return "a non-foil sleeve card costs 1 Advantage and you have none";
  }
  if (card.id === CARD.darkMage) {
    if (pile.cards.some(item => item.value !== null && item.value >= 7)) {
      return null;
    }
    return pile.hidden ? null : "Dark Mage needs a card of value 7 or more in your play pile";
  }
  if (card.id === CARD.officialTrumpCard && player.chips < 5) {
    return "Official Trump Card needs 5 chips";
  }
  if (card.id === CARD.kingOfSpaceAndTime) {
    if (pile.cards.some(item => JACK_IDS.includes(item.id))) {
      return null;
    }
    return pile.hidden ? null : "King of Space and Time needs a Jack in your play pile";
  }
  if (card.id === CARD.aceInTheHole && player.score !== null && Math.abs(player.maxScore - player.score) !== 1) {
    return "Ace in the Hole needs your score one below or one above the maximum";
  }
  return null;
}

// Every exploit costs 1 Advantage, then the card's own condition. A hidden target has no reason the bridge can show.
function exploitReason(
  zone: "play_pile" | "foe_play_pile",
  index: number,
  encounter: EncounterState,
): string | null {
  const side = zone === "play_pile" ? encounter.player : encounter.opponentSide;
  const target = side.playPile[index];
  if (target === undefined) {
    return "that card is not in that play pile";
  }
  if (encounter.player.advantage < 1) {
    return "exploit costs 1 Advantage and you have none";
  }
  if (isHidden(target)) {
    return null;
  }
  if (target.id === CARD.timeCard) {
    const own = visibleCards(side.playPile);
    if (own.cards.some(item => item.value === 9 || item.value === 5)) {
      return null;
    }
    return own.hidden ? null : "Time Card needs a 9 or a 5 in its owner's play pile";
  }
  if (target.id === CARD.lockpicking) {
    const both = visibleCards([...encounter.player.playPile, ...encounter.opponentSide.playPile]);
    if (both.cards.some(item => item.flags.includes("locked"))) {
      return null;
    }
    return both.hidden ? null : "Lockpicking needs a locked card in either play pile";
  }
  if (target.id === CARD.fakeId && side.chips < 21) {
    return "Fake ID needs 21 chips";
  }
  return null;
}

// Bargaining Chip costs 10 chips on the normal difficulty; the hard one costs more and is not visible, so the reason is
// named only when the chips are below 10.
function relicReason(index: number, encounter: EncounterState): string | null {
  const relic = encounter.player.relics[index];
  if (relic === undefined) {
    return "that relic is not one of yours";
  }
  if (relic.id === BARGAINING_CHIP && encounter.player.chips < 10) {
    return "Bargaining Chip needs 10 chips";
  }
  return null;
}

function charmReason(index: number, encounter: EncounterState): string | null {
  const charm = encounter.player.luckyCharms[index];
  if (charm === undefined) {
    return "that charm is not one of yours";
  }
  if (charm.id !== GENIE_LAMP) {
    return null;
  }
  if (charm.x !== null && charm.x <= 0) {
    return "Genie Lamp has no wishes left";
  }
  const drawPile = encounter.player.drawPile;
  if (drawPile !== null && drawPile.length === 0) {
    return "Genie Lamp needs a card in your draw pile";
  }
  return null;
}

function isHidden(card: CardView | HiddenCard): card is HiddenCard {
  return "hidden" in card;
}

// The visible cards of a pile, and whether it holds any hidden card.
function visibleCards(pile: readonly (CardView | HiddenCard)[]): PileView {
  const cards: CardView[] = [];
  let hidden = false;
  for (const card of pile) {
    if (isHidden(card)) {
      hidden = true;
    } else {
      cards.push(card);
    }
  }
  return { cards, hidden };
}
