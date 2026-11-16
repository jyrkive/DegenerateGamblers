// Card effect rates for the director (docs/architecture.md section 5.16): how often each card of the run's deck was
// played, and how many beneficial effects its plays had, over the whole run.
//
// CardStatsTracker reads the card events of each act (ActResult.cardStats, section 3.1). A play is a player card entering
// the play pile, and a handy card counts only when it was played from the sleeve. A benefit is credited to the latest play
// of its card instance, and also to the play that created that card and the plays that created its creators, up the chain
// (a create event links a new card to its creator's latest play). A benefit from an instance whose latest play was not
// counted is dropped, with no credit up the chain. Each counted play is
// persisted once its encounter has ended (kind "card_play"), and parseCardPlayRecords rebuilds the totals from those lines.
// cardStatsReport turns the totals and the deck into the director's table; it is a pure function of its inputs.
import { z } from "zod";
import type { CardStatEvent, CardView, Observation } from "../protocol/index.js";
import type { ActInput } from "./stats.js";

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
});
export type CardPlayRecord = z.infer<typeof cardPlayRecordSchema>;

export interface CardTotals {
  plays: number;
  benefits: number;
}

export interface CardStatsOptions {
  // The stored records of earlier encounters, which rebuild the whole-run totals.
  records?: readonly CardPlayRecord[];
  persist?: (record: CardPlayRecord) => Promise<void>;
}

type CardPlayEvent = Extract<CardStatEvent, { type: "play" }>;
type BlackjackCard = Extract<CardStatEvent, { type: "blackjack" }>["cards"][number];

interface OpenPlay {
  instance: number;
  cardId: string;
  benefits: number;
}

// The latest play of a card instance, or null when that play was not counted.
interface LatestPlay {
  play: OpenPlay | null;
}

// Builds the whole-run card totals. Usage:
//   observe(observation) for each observation the loop reads (it notices when an encounter ends);
//   await recordAct({ observation, actionId, result }) for each act, with the observation it was taken on;
//   report(current) for the director's text, with the deck read from the observation it is given.
export class CardStatsTracker {
  private readonly totals = new Map<string, CardTotals>();
  private readonly latest = new Map<number, LatestPlay>();
  // The play that created each card instance, by the created instance: the creator's latest play when the create was seen.
  private readonly origin = new Map<number, OpenPlay>();
  private readonly persist: ((record: CardPlayRecord) => Promise<void>) | null;
  // The counted plays of the encounter in progress, and of ended encounters that are not persisted yet.
  private open: OpenPlay[] = [];
  private ended: OpenPlay[] = [];
  private encounter: string | null = null;

  constructor(options: CardStatsOptions = {}) {
    this.persist = options.persist ?? null;
    for (const record of options.records ?? []) {
      const total = this.totalOf(record.cardId);
      total.plays += 1;
      total.benefits += record.benefits;
    }
  }

  // The whole-run totals by card id.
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
        this.credit(event.instance, 1);
        return;
      case "create":
        this.link(event.instance, event.created);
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
    const play: OpenPlay = { instance: event.instance, cardId: event.cardId, benefits: 0 };
    this.open.push(play);
    this.totalOf(event.cardId).plays += 1;
    this.latest.set(event.instance, { play });
  }

  // A card made another card. The new card's benefits are credited to the creator's latest play as well. A creator with no
  // counted play links nothing, and a new card with no link loses any link an earlier instance of its id had.
  private link(creator: number, created: number): void {
    const play = this.latest.get(creator)?.play ?? null;
    if (play === null) {
      this.origin.delete(created);
      return;
    }
    this.origin.set(created, play);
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

  // Credits a benefit to the latest play of its instance, then to the plays up its chain of creators. The chain stops at a
  // play with no origin, and at an instance already visited, which guards against a cycle.
  private credit(instance: number, amount: number): void {
    const play = this.latest.get(instance)?.play ?? null;
    if (play === null || amount <= 0) {
      return;
    }
    const chain: OpenPlay[] = [play];
    const visited = new Set<number>([instance]);
    let creator = this.origin.get(instance);
    while (creator !== undefined && !visited.has(creator.instance)) {
      visited.add(creator.instance);
      chain.push(creator);
      creator = this.origin.get(creator.instance);
    }
    for (const target of chain) {
      target.benefits += amount;
      this.totalOf(target.cardId).benefits += amount;
    }
  }

  private totalOf(cardId: string): CardTotals {
    const existing = this.totals.get(cardId);
    if (existing !== undefined) {
      return existing;
    }
    const total: CardTotals = { plays: 0, benefits: 0 };
    this.totals.set(cardId, total);
    return total;
  }

  private endEncounter(): void {
    this.ended.push(...this.open);
    this.open = [];
    this.latest.clear();
    this.origin.clear();
  }

  private async flush(): Promise<void> {
    const ended = this.ended;
    this.ended = [];
    if (this.persist === null) {
      return;
    }
    for (const play of ended) {
      await this.persist({ kind: "card_play", cardId: play.cardId, benefits: play.benefits });
    }
  }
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

// Rebuilds the totals from the stored lines. A line that does not match is skipped.
export function parseCardPlayRecords(lines: readonly string[]): CardPlayRecord[] {
  return lines.flatMap((line) => {
    const parsed = cardPlayRecordSchema.safeParse(jsonOrNull(line));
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

// The table for the director: one row per distinct card of the deck, sorted by rate from high to low (equal rates by name), then the
// cards that were never played (by name), and the regular cards merged into one row last. The rate is beneficial effects
// per play, so it can exceed 100%; a card that was never played has no rate.
export function cardStatsReport(
  totals: ReadonlyMap<string, CardTotals>,
  deck: readonly Pick<CardView, "id" | "name">[],
): string {
  const heading = [
    "### Card effect rates",
    "Whole run. Includes blackjack effects. The effects of cards created by another card are attributed to the source card, recursively.",
  ].join("\n");
  const names = new Map<string, string>();
  for (const card of deck) {
    names.set(card.id, card.name);
  }
  const rows: { name: string; total: CardTotals }[] = [];
  const regular: CardTotals = { plays: 0, benefits: 0 };
  let hasRegular = false;
  for (const [id, name] of names) {
    const total = totals.get(id) ?? { plays: 0, benefits: 0 };
    if (REGULAR_IDS.has(id)) {
      hasRegular = true;
      regular.plays += total.plays;
      regular.benefits += total.benefits;
    } else {
      rows.push({ name, total });
    }
  }
  rows.sort((a, b) => playedRank(a.total, b.total) || a.name.localeCompare(b.name));
  if (hasRegular) {
    rows.push({ name: REGULAR_ROW, total: regular });
  }
  if (rows.length === 0) {
    return [heading, "No cards in the deck."].join("\n");
  }
  return [
    heading,
    "| card | plays | beneficial effects | rate |",
    "| --- | ---: | ---: | ---: |",
    ...rows.map(({ name, total }) => `| ${name} | ${String(total.plays)} | ${String(total.benefits)} | ${rateText(total)} |`),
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
