// Card effect rates for the director (docs/architecture.md section 5.16): how often each card of the run's deck was
// played, how many beneficial effects its plays had, and in how many blackjack rounds it was owned, over the whole run.
//
// CardStatsTracker reads the card events of each act (ActResult.cardStats, section 3.1). A play is a player card entering
// the play pile, and a handy card counts only when it was played from the sleeve. A benefit is credited to the latest play
// of its card instance, and also to the play that created that card and the plays that created its creators, up the chain
// (a create event links a new card to its creator's latest play). A benefit caused by an exploit (exploitedBy, section 5.16)
// is also credited to the latest play of the Fingerprint Card that exploited the card, and up the chains of both cards: a
// created card made during an exploit links the exploiter too, so its later benefits reach the Fingerprint Card as well. A
// card another card transformed in place (a transform event) takes the transformer's latest play from then on, so its later
// benefits count for the transformer and its creator chain, and for the Fingerprint Card of a transform made in an exploit. A
// benefit from an instance whose latest play was not counted is dropped, with no credit at all. A round is owned by each key
// of the deck the closing act was taken on, once per key: a card id, or REGULAR_KEY for the regular cards. Each counted play
// is persisted once its encounter has ended (kind "card_play"), and each encounter's rounds owned likewise (kind
// "card_owned"). parseCardRecords rebuilds the totals from those lines. cardStatsReport turns the totals and the deck into
// the director's table; it is a pure function of its inputs.
//
// Foil: a foil copy is tracked apart from the non-foil copies of its id. Its key is the id with FOIL_SUFFIX appended, its
// records carry foil: true (a non-foil record has no foil field), and its table row is named "<name> (foil)". The regular
// cards split the same way, REGULAR_KEY for the non-foil ones and REGULAR_KEY with FOIL_SUFFIX for the foil ones, each as its
// own merged row. Card ids are three digits, so the suffix cannot collide with an id.
import { z } from "zod";
import type { CardStatEvent, CardView, Observation } from "../protocol/index.js";
import { type ActInput, readLog } from "./stats.js";

// The regular cards, as the user listed them (2026-11-13; ids from CardGroups.gd): the values -11 to 13 of spades, clubs,
// diamonds, hearts and Nothing, and the J/Q/K, but not the aces, halves, pi, 21s or special face cards. The ids are written as
// ranges: 2 to king of each suit (002-013, 015-026, 028-039, 041-064), the Nothing cards 196-206 and 269-271, the negative
// cards from -2 to -11, and the ones, zeros and negative ones.
const REGULAR_RANGES: readonly (readonly [number, number])[] = [
  [2, 13],
  [15, 26],
  [28, 39],
  [41, 64],
  [80, 89],
  [91, 100],
  [102, 111],
  [113, 122],
  [176, 179],
  [196, 206],
  [241, 248],
  [269, 271],
];
const REGULAR_IDS: ReadonlySet<string> = new Set(
  REGULAR_RANGES.flatMap(([from, to]) => {
    const ids: string[] = [];
    for (let id = from; id <= to; id += 1) {
      ids.push(String(id).padStart(3, "0"));
    }
    return ids;
  }),
);
const REGULAR_ROW = "Regular cards";
const REGULAR_FOIL_ROW = "Regular cards (foil)";
// The key of the regular cards in the totals, for the rounds they were owned in. Card ids are three digits, so it cannot collide.
const REGULAR_KEY = "regular";
// The suffix that marks a foil copy's key (and the foil regular cards' key). Card ids are three digits, so it cannot collide.
const FOIL_SUFFIX = ":foil";

// The enablers of the blackjack (CardGroups and section 5.16): each earns 1 for enabling it, whatever its value.
const ENABLER_IDS: ReadonlySet<string> = new Set(["074", "214", "069", "161", "162"]);

// The Treasure Vault (CardEffect323): when its trigger ran, its diamonds became everything, so it earns 3 more than its
// diamonds' 1.
const VAULT_ID = "323";
const VAULT_BONUS = 3;

// The record of one counted play and the benefits credited to it, written when its encounter ends.
export const cardPlayRecordSchema = z.object({
  kind: z.literal("card_play"),
  cardId: z.string(),
  benefits: z.number().int(),
  // True only for a foil copy; a record without it is a non-foil one.
  foil: z.boolean().optional(),
});
export type CardPlayRecord = z.infer<typeof cardPlayRecordSchema>;

// The rounds in which a card (or the regular cards, under REGULAR_KEY) was owned, counted for an encounter and written when it ends.
export const cardOwnedRecordSchema = z.object({
  kind: z.literal("card_owned"),
  cardId: z.string(),
  rounds: z.number().int().positive(),
  // True only for a foil copy (or the foil regular cards); a record without it is a non-foil one.
  foil: z.boolean().optional(),
});
export type CardOwnedRecord = z.infer<typeof cardOwnedRecordSchema>;

export type CardRecord = CardPlayRecord | CardOwnedRecord;

const cardRecordSchema = z.discriminatedUnion("kind", [cardPlayRecordSchema, cardOwnedRecordSchema]);

export interface CardTotals {
  plays: number;
  benefits: number;
  rounds: number;
}

export interface CardStatsOptions {
  // The stored records of earlier encounters, which rebuild the whole-run totals.
  records?: readonly CardRecord[];
  persist?: (record: CardRecord) => Promise<void>;
}

type CardPlayEvent = Extract<CardStatEvent, { type: "play" }>;
type BlackjackCard = Extract<CardStatEvent, { type: "blackjack" }>["cards"][number];

// A card as the totals tell it apart: its id, and whether the copy is foil. Its totals key is keyOf(card).
interface CardKey {
  cardId: string;
  foil: boolean;
}

interface OpenPlay extends CardKey {
  instance: number;
  benefits: number;
}

// The link from a created card instance to the play that created it. The exploiter is the latest play of the Fingerprint Card
// whose exploit made the creation, or null when there was none or that play was not counted.
interface Origin {
  creator: OpenPlay;
  exploiter: OpenPlay | null;
}

// The latest play of a card instance, or null when that play was not counted. For a card transformed by another card's play,
// the play is the transformer's, and exploiter is the latest play of the Fingerprint Card that exploited the transform, when it
// was counted. A play of the instance replaces the whole entry, so the transform's links end with it.
interface LatestPlay {
  play: OpenPlay | null;
  exploiter?: OpenPlay;
}

// The rounds a key was owned in, with the card it stands for, in the encounter in progress or in an ended encounter that is not
// persisted yet.
interface OwnedRounds {
  card: CardKey;
  rounds: number;
}

// Builds the whole-run card totals. Usage:
//   observe(observation) for each observation the loop reads (it notices when an encounter ends);
//   await recordAct({ observation, actionId, result }) for each act, with the observation it was taken on;
//   report(current) for the director's text, with the deck read from the observation it is given.
export class CardStatsTracker {
  // The whole-run totals by key (keyOf): a card id, the id with FOIL_SUFFIX for a foil copy, or REGULAR_KEY for the regular cards'
  // rounds.
  private readonly totals = new Map<string, CardTotals>();
  private readonly latest = new Map<number, LatestPlay>();
  // The play that created each card instance, by the created instance: the creator's latest play when the create was seen, and
  // the exploiter's latest play when the create was made during an exploit.
  private readonly origin = new Map<number, Origin>();
  private readonly persist: ((record: CardRecord) => Promise<void>) | null;
  // The counted plays of the encounter in progress, and of ended encounters that are not persisted yet.
  private open: OpenPlay[] = [];
  private ended: OpenPlay[] = [];
  // The rounds owned by each key in the encounter in progress, and those of ended encounters not persisted yet.
  private readonly owned = new Map<string, OwnedRounds>();
  private endedOwned: OwnedRounds[] = [];
  private encounter: string | null = null;

  constructor(options: CardStatsOptions = {}) {
    this.persist = options.persist ?? null;
    for (const record of options.records ?? []) {
      const total = this.totalOf(keyOf({ cardId: record.cardId, foil: record.foil === true }));
      if (record.kind === "card_play") {
        total.plays += 1;
        total.benefits += record.benefits;
      } else {
        total.rounds += record.rounds;
      }
    }
  }

  // The whole-run totals by key (see keyOf).
  get counts(): ReadonlyMap<string, CardTotals> {
    return this.totals;
  }

  // Reads an observation. An encounter ends when an observation shows another encounter, or none.
  observe(observation: Observation): void {
    const encounter = encounterKeyOf(observation);
    if (encounter !== this.encounter) {
      this.endEncounter();
      this.encounter = encounter;
    }
  }

  // Records one act's card events in order, then persists the plays of any encounter the act ended.
  async recordAct(input: ActInput): Promise<void> {
    const { observation: before, result } = input;
    this.observe(before);
    for (const event of result.cardStats ?? []) {
      this.apply(event);
    }
    this.ownRounds(before, roundsClosedBy(input));
    this.observe(result.observation);
    await this.flush();
  }

  // The director's text: the table of the deck's cards.
  report(current: Observation | null): string {
    return cardStatsReport(this.totals, current?.run?.deck ?? []);
  }

  private apply(event: CardStatEvent): void {
    switch (event.type) {
      case "play":
        this.play(event);
        return;
      case "benefit":
        this.credit(event.instance, 1, event.exploitedBy);
        return;
      case "create":
        this.link(event.instance, event.created, event.exploitedBy);
        return;
      case "transform":
        this.transform(event.instance, event.transformed, event.exploitedBy);
        return;
      case "blackjack":
        for (const card of event.cards) {
          this.creditBlackjack(card);
        }
        return;
    }
  }

  // A handy card counts as played only from the sleeve: a drawn one bounces back to the sleeve by its own effect.
  private play(event: CardPlayEvent): void {
    if (event.handy && event.from !== "hand") {
      this.latest.set(event.instance, { play: null });
      return;
    }
    const play: OpenPlay = { instance: event.instance, cardId: event.cardId, foil: event.foil === true, benefits: 0 };
    this.open.push(play);
    this.totalOf(keyOf(play)).plays += 1;
    this.latest.set(event.instance, { play });
  }

  // A card made another card. The new card's benefits are credited to the creator's latest play as well. A creator with no
  // counted play links nothing, and a new card with no link loses any link an earlier instance of its id had. A creation
  // made during an exploit (exploitedBy) also links the exploiter's latest play, so the new card's benefits reach it too.
  private link(creator: number, created: number, exploitedBy?: number): void {
    const play = this.latest.get(creator)?.play ?? null;
    if (play === null) {
      this.origin.delete(created);
      return;
    }
    const exploiter = exploitedBy === undefined ? null : (this.latest.get(exploitedBy)?.play ?? null);
    this.origin.set(created, { creator: play, exploiter });
  }

  // A card turned another card into a new id in place (Card.transform_card): the same instance, so no create. The transformed
  // instance's benefits from now on are the transformer's: its latest play becomes the transformer's latest play, so credit walks up
  // the transformer's chain. Its old creator links belong to the old card, so they go. With exploitedBy the transform was made during
  // an exploit, and the exploiter's latest play is reached too (LatestPlay.exploiter). A transformer with no counted play leaves the
  // transformed card with none, so its benefits are dropped. The transformed card's own earlier benefits stay where they were.
  private transform(transformer: number, transformed: number, exploitedBy?: number): void {
    const play = this.latest.get(transformer)?.play ?? null;
    this.origin.delete(transformed);
    if (play === null) {
      this.latest.set(transformed, { play: null });
      return;
    }
    const exploiter = exploitedBy === undefined ? null : (this.latest.get(exploitedBy)?.play ?? null);
    this.latest.set(transformed, exploiter === null ? { play } : { play, exploiter });
  }

  // A blackjack pays each card of the play pile: an enabler 1, and a card of value above 0 its suit's benefits (1 for the
  // four suits, 4 for Everything, 0 for Nothing). The Treasure Vault that triggered earns its bonus on top.
  private creditBlackjack(card: BlackjackCard): void {
    const enabler = ENABLER_IDS.has(card.cardId) ? 1 : 0;
    const suit = card.value > 0 ? suitBenefits(card.suit) : 0;
    this.credit(card.instance, enabler + suit);
    if (card.cardId === VAULT_ID && card.vaultTriggered === true) {
      this.credit(card.instance, VAULT_BONUS);
    }
  }

  // Credits a benefit to the latest play of its instance, then to the plays up its links: each play's creator, and its
  // exploiter when the creation was made during an exploit. With exploitedBy, the benefit was caused by that Fingerprint Card's
  // exploit of the instance, so the Fingerprint Card's latest play is credited too, and its own links are walked. Each play is
  // credited once, and each instance is walked once, which guards against a cycle. A benefit whose instance has no counted
  // latest play is dropped. An uncounted exploiter gets nothing, and the exploited card is still credited. A transformed card's
  // transform exploiter (LatestPlay.exploiter) is credited with the benefit as well.
  private credit(instance: number, amount: number, exploitedBy?: number): void {
    const latest = this.latest.get(instance);
    const play = latest?.play ?? null;
    if (play === null || amount <= 0) {
      return;
    }
    const targets: OpenPlay[] = [];
    const visited = new Set<number>();
    const walk: OpenPlay[] = [];
    const visit = (target: OpenPlay): void => {
      if (visited.has(target.instance)) {
        return;
      }
      visited.add(target.instance);
      targets.push(target);
      walk.push(target);
    };
    visit(play);
    const transformExploiter = latest?.exploiter;
    if (transformExploiter !== undefined) {
      visit(transformExploiter);
    }
    if (exploitedBy !== undefined) {
      const exploiter = this.latest.get(exploitedBy)?.play ?? null;
      if (exploiter !== null) {
        visit(exploiter);
      }
    }
    // A for-of loop also visits the plays pushed while it runs, so every link up the chains is walked.
    for (const current of walk) {
      const origin = this.origin.get(current.instance);
      if (origin !== undefined) {
        visit(origin.creator);
        if (origin.exploiter !== null) {
          visit(origin.exploiter);
        }
      }
    }
    for (const target of targets) {
      target.benefits += amount;
      this.totalOf(keyOf(target)).benefits += amount;
    }
  }

  // Each round the act closed is owned by the deck's cards as the closing act's observation shows them: once per key, however
  // many copies of the card the deck holds. A foil copy owns its own key, so a card and its foil copy both own the round.
  private ownRounds(before: Observation, closed: number): void {
    if (closed === 0) {
      return;
    }
    for (const [key, card] of ownedKeysOf(before.run?.deck ?? [])) {
      this.totalOf(key).rounds += closed;
      this.owned.set(key, { card, rounds: (this.owned.get(key)?.rounds ?? 0) + closed });
    }
  }

  private totalOf(key: string): CardTotals {
    const existing = this.totals.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const total: CardTotals = { plays: 0, benefits: 0, rounds: 0 };
    this.totals.set(key, total);
    return total;
  }

  private endEncounter(): void {
    this.ended.push(...this.open);
    this.open = [];
    this.endedOwned.push(...this.owned.values());
    this.owned.clear();
    this.latest.clear();
    this.origin.clear();
  }

  private async flush(): Promise<void> {
    const ended = this.ended;
    const endedOwned = this.endedOwned;
    this.ended = [];
    this.endedOwned = [];
    if (this.persist === null) {
      return;
    }
    for (const play of ended) {
      await this.persist({ kind: "card_play", cardId: play.cardId, benefits: play.benefits, ...foilFlag(play.foil) });
    }
    for (const owned of endedOwned) {
      await this.persist({ kind: "card_owned", cardId: owned.card.cardId, rounds: owned.rounds, ...foilFlag(owned.card.foil) });
    }
  }
}

// The rounds an act closed, counted as RoundStatsTracker counts them: one per round entry in its log, and none when the act
// was taken outside an encounter.
function roundsClosedBy(input: ActInput): number {
  if (input.observation.encounter === null) {
    return 0;
  }
  return readLog(input.result.log).filter((fact) => fact.kind === "round").length;
}

// The key of a card in the totals: its id, or its id with FOIL_SUFFIX for a foil copy. The regular cards are keyed by REGULAR_KEY
// in place of their id, as the rounds they were owned in are.
function keyOf(card: CardKey): string {
  return card.foil ? `${card.cardId}${FOIL_SUFFIX}` : card.cardId;
}

// The keys a deck owns a round by, each with the card it stands for: each card id, with the regular cards all under REGULAR_KEY,
// and a foil copy under its own key. Each key appears once, so a deck holding a card and its foil copy owns both.
function ownedKeysOf(deck: readonly Pick<CardView, "id" | "foil">[]): Map<string, CardKey> {
  const keys = new Map<string, CardKey>();
  for (const card of deck) {
    const owned: CardKey = { cardId: REGULAR_IDS.has(card.id) ? REGULAR_KEY : card.id, foil: card.foil };
    keys.set(keyOf(owned), owned);
  }
  return keys;
}

// The foil field of a record: written only for a foil copy, so a non-foil record keeps its shape.
function foilFlag(foil: boolean): { foil?: true } {
  return foil ? { foil: true } : {};
}

// The benefits of a card's suit in a blackjack: 1 for each of the four suits, 4 for Everything (all_suits_at_once), 0 for
// Nothing (special). Any other suit pays nothing.
function suitBenefits(suit: string): number {
  switch (suit) {
    case "spades":
    case "clubs":
    case "diamonds":
    case "hearts":
      return 1;
    case "all_suits_at_once":
      return 4;
    default:
      return 0;
  }
}

// The encounter an observation is in, as a key, or null when it is in none: the floor, the encounter count and the foe's room.
function encounterKeyOf(observation: Observation): string | null {
  const { run, encounter } = observation;
  if (run === null || encounter === null) {
    return null;
  }
  return `${run.floor}:${String(run.encounterCount)}:${encounter.opponent.roomId}`;
}

// Rebuilds the totals from the stored lines. A line that does not match either kind is skipped.
export function parseCardRecords(lines: readonly string[]): CardRecord[] {
  return lines.flatMap((line) => {
    const parsed = cardRecordSchema.safeParse(jsonOrNull(line));
    return parsed.success ? [parsed.data] : [];
  });
}

function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

// The table for the director: one row per distinct card of the deck, a foil copy apart from its non-foil copies and named
// "<name> (foil)". The rows are sorted by rate from high to low (equal rates by name), then the cards that were never played (by
// name). The regular cards are merged into two rows last, the foil one above the non-foil one, each only when the deck has such
// a card. The rate is beneficial effects per play, so it can exceed 100%; a card that was never played has no rate.
export function cardStatsReport(
  totals: ReadonlyMap<string, CardTotals>,
  deck: readonly Pick<CardView, "id" | "name" | "foil">[],
): string {
  const heading = [
    "### Card effect rates",
    "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
  ].join("\n");
  const cards = new Map<string, CardKey & { name: string }>();
  for (const card of deck) {
    const key: CardKey = { cardId: card.id, foil: card.foil };
    cards.set(keyOf(key), { ...key, name: card.foil ? `${card.name} (foil)` : card.name });
  }
  const rows: { name: string; total: CardTotals }[] = [];
  // The merged regular rows, one for the non-foil regular cards and one for the foil ones. Their rounds are counted once per round
  // in which any of them was owned, so they are read, not summed; only their plays and benefits are summed.
  const regular: Record<"plain" | "foil", CardTotals | null> = { plain: null, foil: null };
  for (const card of cards.values()) {
    const total = totals.get(keyOf(card)) ?? { plays: 0, benefits: 0, rounds: 0 };
    if (!REGULAR_IDS.has(card.cardId)) {
      rows.push({ name: card.name, total });
      continue;
    }
    const kind = card.foil ? "foil" : "plain";
    const merged = regular[kind] ?? {
      plays: 0,
      benefits: 0,
      rounds: totals.get(keyOf({ cardId: REGULAR_KEY, foil: card.foil }))?.rounds ?? 0,
    };
    merged.plays += total.plays;
    merged.benefits += total.benefits;
    regular[kind] = merged;
  }
  rows.sort((a, b) => playedRank(a.total, b.total) || a.name.localeCompare(b.name));
  if (regular.foil !== null) {
    rows.push({ name: REGULAR_FOIL_ROW, total: regular.foil });
  }
  if (regular.plain !== null) {
    rows.push({ name: REGULAR_ROW, total: regular.plain });
  }
  if (rows.length === 0) {
    return [heading, "No cards in the deck."].join("\n");
  }
  return [
    heading,
    "| card | rounds owned | plays | beneficial effects | rate |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...rows.map(
      ({ name, total }) =>
        `| ${name} | ${String(total.rounds)} | ${String(total.plays)} | ${String(total.benefits)} | ${rateText(total)} |`,
    ),
  ].join("\n");
}

// Negative when a sorts first: played cards by falling rate, then the cards that were never played.
function playedRank(a: CardTotals, b: CardTotals): number {
  if (a.plays === 0 || b.plays === 0) {
    return Number(a.plays === 0) - Number(b.plays === 0);
  }
  return b.benefits / b.plays - a.benefits / a.plays;
}

function rateText(total: CardTotals): string {
  if (total.plays === 0) {
    return "not played";
  }
  return `${((total.benefits / total.plays) * 100).toFixed(1)}%`;
}
