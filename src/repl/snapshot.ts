import type {
  CardOptionView,
  CardView,
  EncounterState,
  HiddenCard,
  Offer,
  JsonRecord,
  LuckyCharmView,
  Observation,
  OptionView,
  RelicView,
  RoomView,
  RunState,
  SideState,
  TextOptionView,
} from "../protocol/index.js";
import { snakeKey, snakeRecord } from "./snake.js";

// What the snapshot needs beyond the observation: how many times each offer has been taken (past runs plus this run),
// keyed "kind:id". A floor, chip or charm that is missing counts as 0. The moves and the rounds are not here: the session
// serves them to the guest as globals of their own.
export interface SnapshotContext {
  readonly timesTaken: ReadonlyMap<string, number> | null;
}

// The globals a script reads, keyed by snake_case name.
export type GuestState = JsonRecord;

// The observation as guest JSON. Only the fields named here are copied, so anything the observation carries that is
// not named (odds, card statistics, the seed, the floor's rooms and events, the draw count, the debug block) never
// reaches the guest. Objects are built in camelCase and converted to snake_case on the way out.
export function buildSnapshot(observation: Observation, ctx: SnapshotContext): GuestState {
  const encounter = observation.encounter;
  const decision = observation.decision;
  const run = observation.run;
  const player = encounter?.player ?? null;
  const relics: readonly RelicView[] | null = encounter?.player.relics ?? run?.relics ?? null;
  const charms: readonly LuckyCharmView[] | null = encounter?.player.luckyCharms ?? run?.luckyCharms ?? null;
  return snakeRecord({
    phase: observation.phase,
    prompt: decision?.prompt ?? null,
    dialogue: observation.dialogue,
    eventState: observation.eventState,
    actions: (decision?.actions ?? []).map(action => ({ id: action.id, label: action.label })),
    options: decision?.options?.map(option => publicOption(option)) ?? null,
    shownCards: decision?.shownCards?.map(block => ({ label: block.label, cards: block.cards.map(card => publicCard(card)) })) ?? null,
    offers: decision?.offers?.map(offer => publicOffer(offer, ctx.timesTaken)) ?? null,
    run: run === null ? null : publicRun(run, encounter?.player.advantage ?? 0),
    deck: run?.deck.map(card => publicCard(card)) ?? null,
    relics: relics?.map(relic => publicRelic(relic)) ?? null,
    charms: charms?.map(charm => publicCharm(charm)) ?? null,
    player: player === null ? null : publicSide(player),
    foe: encounter === null ? null : publicFoe(encounter),
    hand: player?.hand.map(card => publicCard(card)) ?? null,
    playPile: player?.playPile.map(card => publicPlayCard(card)) ?? null,
    foePlayPile: encounter?.opponentSide.playPile.map(card => publicPlayCard(card)) ?? null,
    drawPile: player === null ? null : publicDrawPile(player.drawPile),
    foeDrawPile: encounter === null ? null : publicDrawPile(encounter.opponentSide.drawPile),
    discardPile: player?.discardPile.slice().reverse().map(card => publicCard(card)) ?? null,
    foeDiscardPile: encounter?.opponentSide.discardPile.slice().reverse().map(card => publicCard(card)) ?? null,
    nextDraw: player === null ? null : publicOptionalCard(player.nextDraw),
    foeNextDraw: encounter === null ? null : publicOptionalCard(encounter.opponentSide.nextDraw),
    foeDeck: encounter?.opponent.deck.map(card => publicPlayCard(card)) ?? null,
    playOrderReversed: encounter?.playOrderReversed ?? null,
  });
}

// The picker an action opens, for the guest's on_choice: the prompt, the options, the shown cards and whether back is
// offered. Null when the settled state is not a picker.
export function buildPicker(observation: Observation): JsonRecord | null {
  const decision = observation.decision;
  const pickerPhase = observation.phase === "encounter_choice" || observation.phase === "event_choice";
  if (!pickerPhase || !decision?.options) {
    return null;
  }
  return snakeRecord({
    prompt: decision.prompt,
    options: decision.options.map(option => publicOption(option)),
    shownCards: decision.shownCards?.map(block => ({ label: block.label, cards: block.cards.map(card => publicCard(card)) })) ?? null,
    canGoBack: decision.actions.some(action => action.id === "back"),
  });
}

function publicRun(run: RunState, advantageFallback: number): JsonRecord {
  return {
    floor: run.floor,
    encounterCount: run.encounterCount,
    hp: run.hp,
    maxHp: run.maxHp,
    chips: run.chips,
    advantage: run.advantage ?? advantageFallback,
    room: run.room === null ? null : publicRoom(run.room),
  };
}

function publicRoom(room: RoomView): JsonRecord {
  return { id: room.id, name: room.name, type: room.type };
}

function publicSide(side: SideState): JsonRecord {
  return {
    hp: side.hp,
    maxHp: side.maxHp,
    shield: side.shield,
    chips: side.chips,
    score: side.score,
    maxScore: side.maxScore,
    advantage: side.advantage,
    stood: side.stood,
    busted: side.busted,
  };
}

function publicFoe(encounter: EncounterState): JsonRecord {
  return {
    ...publicSide(encounter.opponentSide),
    name: encounter.opponent.name,
    roomId: encounter.opponent.roomId,
    standsAt: encounter.opponent.standsAt,
    charms: encounter.opponentSide.luckyCharms.map(charm => publicCharm(charm)),
  };
}

function publicRelic(relic: RelicView): JsonRecord {
  return { id: relic.id, name: relic.name, description: relic.text };
}

// A lucky charm's live state is shown only when the observation has one.
function publicCharm(charm: LuckyCharmView): JsonRecord {
  const base: JsonRecord = { id: charm.id, name: charm.name, x: charm.x, description: charm.text };
  return charm.state === undefined ? base : { ...base, state: charm.state };
}

function publicOffer(offer: Offer, timesTaken: ReadonlyMap<string, number> | null): JsonRecord {
  const counted =
    offer.kind === "card" || offer.kind === "foe" || timesTaken === null
      ? null
      : (timesTaken.get(`${offer.kind}:${offer.id}`) ?? 0);
  return { kind: offer.kind, id: offer.id, name: offer.name, timesTaken: counted };
}

// An option: a hidden card, a card (with its source when the picker gives one), a room, or a text option.
function publicOption(option: OptionView): JsonRecord {
  if ("hidden" in option) {
    return { hidden: true };
  }
  if ("flags" in option) {
    return publicCardOption(option);
  }
  if ("type" in option) {
    return publicRoom(option);
  }
  return publicTextOption(option);
}

function publicCardOption(option: CardOptionView | CardView): JsonRecord {
  const card = publicCard(option);
  const source = "source" in option ? option.source : undefined;
  if (source === undefined || source === null) {
    return card;
  }
  return {
    ...card,
    source: {
      owner: source.owner === "opponent" ? "foe" : "player",
      zone: snakeKey(source.zone),
      isOrigin: source.isOrigin,
    },
  };
}

function publicTextOption(option: TextOptionView): JsonRecord {
  const base: JsonRecord = { name: option.name, description: option.text };
  return option.cards === undefined ? base : { ...base, cards: option.cards.map(card => publicCard(card)) };
}

function publicCard(card: CardView): JsonRecord {
  return {
    hidden: false,
    id: card.id,
    name: card.name,
    suit: card.suit,
    value: card.value,
    x: card.x,
    foil: card.foil,
    description: card.text,
    flags: [...card.flags],
  };
}

function publicPlayCard(card: CardView | HiddenCard): JsonRecord {
  return "hidden" in card ? { hidden: true } : publicCard(card);
}

function publicOptionalCard(card: CardView | null): JsonRecord | null {
  return card === null ? null : publicCard(card);
}

// The draw pile is sorted, not in draw order, so the guest cannot read the order of the next draws from it.
function publicDrawPile(pile: readonly CardView[] | null): JsonRecord[] | null {
  return pile === null ? null : [...pile].sort(compareCards).map(card => publicCard(card));
}

function compareCards(a: CardView, b: CardView): number {
  return compareText(a.suit ?? "", b.suit ?? "") || (a.value ?? 0) - (b.value ?? 0) || compareText(a.id, b.id);
}

function compareText(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}
