// Per-round statistics for the director (docs/architecture.md section 5.16).
//
// RoundStatsTracker reads each observation and each act (with its result log and odds) and builds one record per
// round. Records are persisted through a callback (RunRecorder.appendRecord, kind "round") and rebuilt from the stored
// lines with parseRoundRecords. statsReport turns the records and the current observation into text for the director;
// it is a pure function of its inputs.
//
// `odds` (ActResult.odds) is hindsight. This module is its only reader: nothing built here goes to the player, the
// history, the stored turns or the viewer.
import { z } from "zod";
import type { ActResult, EncounterState, LogEntry, Observation } from "../protocol/index.js";

// ---------------------------------------------------------------------------------------------------------------------
// Log data and record shapes. The first group is the bridge's `data` on game log entries (bridge/GameLog.gd): change
// the field names here together with the bridge. A value that does not match is ignored; a round entry that does not
// match still closes its round, with no result.
// ---------------------------------------------------------------------------------------------------------------------

const sideSchema = z.enum(["you", "foe"]);
type Side = z.infer<typeof sideSchema>;

// hp and shield entries: the side's value before and after the change. The max-HP entries of hp carry `stat`, so they
// are not changes to the current HP and are skipped.
const valueChangeDataSchema = z.object({
  side: sideSchema,
  from: z.number(),
  to: z.number(),
  stat: z.string().optional(),
});

// round entries: the result of the round. winner is null on a tie. The part amounts are absent when zero.
const roundResultSchema = z.object({
  winner: sideSchema.nullable(),
  damage: z.number(),
  blackjack: z.boolean(),
  spades: z.number().default(0),
  diamonds: z.number().default(0),
  hearts: z.number().default(0),
  everything: z.number().default(0),
  additional: z.number().default(0),
  multiplier: z.number().default(0),
  youScore: z.number(),
  foeScore: z.number(),
  youBusted: z.boolean(),
  foeBusted: z.boolean(),
});
export type RoundResult = z.infer<typeof roundResultSchema>;

// bust entries: the side that busted.
const bustDataSchema = z.object({ side: sideSchema });

// The stored round record (one line of the records table). Damage is per side, taken by that side: `you` is damage to
// you, `foe` is damage to the foe (dealt by you). Chipotle's HP cost is in advantage.hpSpent, not in either side.
const sideDamageSchema = z.object({ gross: z.number(), recovery: z.number(), net: z.number() });
const hitSchema = z.object({
  bustChance: z.number().nullable(),
  busted: z.boolean(),
  shrouded: z.boolean(),
});
const sleeveAccessSchema = z.enum(["none", "playable", "buyable", "locked"]);
const standSchema = z.object({
  score: z.number().nullable(),
  maxScore: z.number(),
  bustChance: z.number().nullable(),
  hitWouldBust: z.boolean().nullable(),
  shrouded: z.boolean(),
  sleeve: z.number(),
  sleeveAccess: sleeveAccessSchema,
});
const advantageSchema = z.object({
  plays: z.number(),
  foilPlays: z.number(),
  exploits: z.number(),
  bargaining: z.number(),
  chipotle: z.number(),
  chipsSpent: z.number(),
  hpSpent: z.number(),
});

// The round's Advantage budget: the counter before its first act (held), the Advantage the acts added to the counter
// (gained) or took from it through effects (lost), and the player's own paid spends (spent). Null on records stored
// before the budget was kept.
const budgetSchema = z.object({ held: z.number(), gained: z.number(), lost: z.number(), spent: z.number() });

// One sleeve play of the round: the player's score before it, and after the play has resolved. The score is null
// while it is hidden (moon-shrouded); `after` is also null when the play (or the choice it prompted) closed the
// round or left the encounter. A play that prompts a choice (Official Trump Card settling in encounter_choice)
// has not resolved at the play act: its value, chip cost and score change land on the following choice act, so
// `after` is taken from that act's observation, not the play's.
const sleevePlaySchema = z.object({ before: z.number().nullable(), after: z.number().nullable() });
export type SleevePlay = z.infer<typeof sleevePlaySchema>;

export const roundRecordSchema = z.object({
  kind: z.literal("round"),
  seq: z.number().int(),
  floor: z.string(),
  foe: z.string(),
  foeId: z.string(),
  encounter: z.number().int(),
  round: z.number().int(),
  maxHp: z.object({ you: z.number(), foe: z.number() }),
  hits: z.array(hitSchema),
  stands: z.array(standSchema),
  advantage: advantageSchema,
  budget: budgetSchema.nullable().default(null),
  // The Observation.seq of each act recorded in the round, in order: the global decision numbers that the director's
  // read_reasoning takes. Empty on records stored before they were kept.
  decisions: z.array(z.number().int()).default([]),
  // The player's score before and after each sleeve play of the round, in order. Empty on records stored before they were kept.
  sleevePlays: z.array(sleevePlaySchema).default([]),
  result: roundResultSchema.nullable(),
  damage: z.object({ you: sideDamageSchema, foe: sideDamageSchema }),
});
export type RoundRecord = z.infer<typeof roundRecordSchema>;
type Hit = z.infer<typeof hitSchema>;
type Stand = z.infer<typeof standSchema>;
type SleeveAccess = z.infer<typeof sleeveAccessSchema>;
type Advantage = z.infer<typeof advantageSchema>;
type SideDamage = z.infer<typeof sideDamageSchema>;

// The bridge's odds on a hit or a stand (hindsight). Absent when the act carried none.
type Odds = NonNullable<ActResult["odds"]>;

// ---------------------------------------------------------------------------------------------------------------------
// Action ids (bridge/handlers/Encounter.gd) and the relics that can be bought with Advantage.
// ---------------------------------------------------------------------------------------------------------------------

const HIT_ACTION = "hit";
const STAND_ACTION = "stand";
export const PLAY_HAND_PREFIX = "play_hand:";
const ACTIVATE_PLAY_PREFIX = "activate_play:";
const ACTIVATE_OPPONENT_PLAY_PREFIX = "activate_opponent_play:";
const ACTIVATE_RELIC_PREFIX = "activate_relic:";
const BARGAINING_CHIP_RELIC = "001";
const CHIPOTLE_PEPPER_RELIC = "002";

const BUCKETS = 10;

// ---------------------------------------------------------------------------------------------------------------------
// Parsing helpers.
// ---------------------------------------------------------------------------------------------------------------------

// What a game log entry says, read from its data. Entries that are not hp, shield, bust or round, and entries whose
// data does not match, are left out.
export type LogFact =
  | { kind: "change"; side: Side; from: number; to: number }
  | { kind: "bust"; side: Side }
  | { kind: "round"; result: RoundResult | null };

export function readLog(log: readonly LogEntry[]): LogFact[] {
  const facts: LogFact[] = [];
  for (const entry of log) {
    if (entry.kind !== "game") {
      continue;
    }
    if (entry.event === "hp" || entry.event === "shield") {
      const change = valueChangeDataSchema.safeParse(entry.data);
      if (change.success && change.data.stat === undefined) {
        facts.push({ kind: "change", side: change.data.side, from: change.data.from, to: change.data.to });
      }
    } else if (entry.event === "bust") {
      const bust = bustDataSchema.safeParse(entry.data);
      if (bust.success) {
        facts.push({ kind: "bust", side: bust.data.side });
      }
    } else if (entry.event === "round") {
      const result = roundResultSchema.safeParse(entry.data);
      facts.push({ kind: "round", result: result.success ? result.data : null });
    }
  }
  return facts;
}

// The index in an action id such as "play_hand:2", or null when the id has another prefix or no index.
function indexAfter(actionId: string, prefix: string): number | null {
  if (!actionId.startsWith(prefix)) {
    return null;
  }
  const digits = actionId.slice(prefix.length);
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

// The id of the relic an activate_relic action clicks, read from the player's live relic list (the action's index).
function relicClicked(encounter: EncounterState, actionId: string): string | null {
  const index = indexAfter(actionId, ACTIVATE_RELIC_PREFIX);
  if (index === null) {
    return null;
  }
  return encounter.player.relics.at(index)?.id ?? null;
}

function bustChanceOf(odds: Odds | undefined): number | null {
  if (odds === undefined || odds.drawCount <= 0) {
    return null;
  }
  return odds.bustCount / odds.drawCount;
}

// Whether a Bargaining Chip or Chipotle Pepper activation is offered: Advantage can be bought on command, so a sleeve card
// can be played whatever the Advantage is.
export function advantageBuyable(encounter: EncounterState, actionIds: readonly string[]): boolean {
  return actionIds.some((id) => {
    const relic = relicClicked(encounter, id);
    return relic === BARGAINING_CHIP_RELIC || relic === CHIPOTLE_PEPPER_RELIC;
  });
}

// Advantage that could have been spent on the stand decision (architecture.md 5.16): a sleeve play was offered
// (Advantage at least 1), or a Bargaining Chip or Chipotle Pepper activation was (Advantage could be bought).
function sleeveAccessOf(encounter: EncounterState, actionIds: readonly string[], sleeve: number): SleeveAccess {
  if (sleeve === 0) {
    return "none";
  }
  if (actionIds.some((id) => id.startsWith(PLAY_HAND_PREFIX))) {
    return "playable";
  }
  return advantageBuyable(encounter, actionIds) ? "buyable" : "locked";
}

function standOf(actionIds: readonly string[], encounter: EncounterState, odds: Odds | undefined): Stand {
  const player = encounter.player;
  const sleeve = player.hand.length;
  return {
    score: odds?.score ?? player.score,
    maxScore: odds?.maxScore ?? player.maxScore,
    bustChance: bustChanceOf(odds),
    hitWouldBust: odds?.next?.busts ?? null,
    shrouded: odds?.shrouded ?? false,
    sleeve,
    sleeveAccess: sleeveAccessOf(encounter, actionIds, sleeve),
  };
}

// The Advantage the observation says the chip relic cost: the player's chips before the act less those after it.
function chipsSpent(before: EncounterState, after: Observation): number {
  const chipsAfter = after.encounter?.player.chips;
  return chipsAfter === undefined ? 0 : Math.max(0, before.player.chips - chipsAfter);
}

// ---------------------------------------------------------------------------------------------------------------------
// The tracker.
// ---------------------------------------------------------------------------------------------------------------------

// Where a round was fought, as the observation shows it.
interface Where {
  floor: string;
  encounter: number;
  foe: string;
  foeId: string;
  maxHp: { you: number; foe: number };
}

function whereOf(observation: Observation): Where | null {
  const { run, encounter } = observation;
  if (run === null || encounter === null) {
    return null;
  }
  return {
    floor: run.floor,
    encounter: run.encounterCount,
    foe: encounter.opponent.name,
    foeId: encounter.opponent.roomId,
    maxHp: { you: encounter.player.maxHp, foe: encounter.opponentSide.maxHp },
  };
}

// The part of Where that tells two encounters apart. The encounter count restarts on every floor, so the floor is part
// of the key.
interface EncounterKey {
  floor: string;
  encounter: number;
  foeId: string;
}

function sameEncounter(a: EncounterKey, b: EncounterKey): boolean {
  return a.floor === b.floor && a.encounter === b.encounter && a.foeId === b.foeId;
}

interface Totals {
  gross: number;
  recovery: number;
}

// A round that is still being played, or resolving after its decisions. Its decisions and damage accumulate here until
// a round entry closes it.
class RoundAccumulator {
  where: Where | null = null;
  readonly hits: Hit[] = [];
  readonly stands: Stand[] = [];
  readonly advantage: Advantage = {
    plays: 0,
    foilPlays: 0,
    exploits: 0,
    bargaining: 0,
    chipotle: 0,
    chipsSpent: 0,
    hpSpent: 0,
  };
  // The Advantage budget (see budgetSchema). held is set by the round's first act.
  held: number | null = null;
  // The decision numbers of the round's acts, in order (see roundRecordSchema.decisions).
  readonly decisions: number[] = [];
  // The score before and after each sleeve play, in order (see sleevePlaySchema).
  readonly sleevePlays: SleevePlay[] = [];
  // Sleeve plays settled into a choice phase, still waiting for the choice act that resolves them: the play's
  // record (shared with sleevePlays) and where it was played, so a later encounter cannot resolve it.
  pendingSleevePlays: { play: SleevePlay; from: Where }[] = [];
  readonly budget = { gained: 0, lost: 0, spent: 0 };
  readonly you: Totals = { gross: 0, recovery: 0 };
  readonly foe: Totals = { gross: 0, recovery: 0 };

  // A change to a side's HP or shield. A loss is gross damage, a gain is recovery. During a Chipotle Pepper activation
  // the player's own losses are the HP the pepper cost, kept apart from the damage either side took.
  addChange(side: Side, from: number, to: number, chipotle: boolean): void {
    if (side === "you" && chipotle) {
      if (to < from) {
        this.advantage.hpSpent += from - to;
      }
      return;
    }
    const totals = side === "you" ? this.you : this.foe;
    if (to < from) {
      totals.gross += from - to;
    } else {
      totals.recovery += to - from;
    }
  }

  addHit(hit: Hit): void {
    this.hits.push(hit);
  }

  addStand(stand: Stand): void {
    this.stands.push(stand);
  }

  addPlay(foil: boolean): void {
    this.advantage.plays += 1;
    if (foil) {
      this.advantage.foilPlays += 1;
    }
  }

  addExploit(): void {
    this.advantage.exploits += 1;
  }

  addBargaining(chips: number): void {
    this.advantage.bargaining += 1;
    this.advantage.chipsSpent += chips;
  }

  addChipotle(): void {
    this.advantage.chipotle += 1;
  }

  // An act's Advantage for the budget. `held` is the counter before the act, `spent` the player's paid spend, and
  // `moved` the act's change to the counter plus that spend (null when the act's after observation is not in the same
  // encounter, so the change does not count).
  addBudget(held: number, spent: number, moved: number | null): void {
    this.held ??= held;
    this.budget.spent += spent;
    if (moved !== null) {
      this.budget.gained += Math.max(0, moved);
      this.budget.lost += Math.max(0, -moved);
    }
  }
}

interface ClosedRound {
  accumulator: RoundAccumulator;
  result: RoundResult | null;
}

export interface ActInput {
  // The settled decision the action was taken on: the observation before the act.
  observation: Observation;
  actionId: string;
  // What the act returned: the observation after it, the log, and the odds (hindsight; see the top of this file).
  result: ActResult;
}

export interface RoundStatsOptions {
  // Stores one completed round, in order. recordAct waits for it. Optional: without it rounds stay in memory only.
  persist?: (record: RoundRecord) => Promise<void>;
  // Rounds already stored for this run (see parseRoundRecords), so the tracker carries on from them.
  rounds?: readonly RoundRecord[];
}

// Builds the round records of one run. Usage:
//   observe(observation) for each observation the loop reads (it keeps the encounter's place);
//   await recordAct({ observation, actionId, result }) for each act, with the observation it was taken on;
//   rounds for the completed records, and report(current, options) for the director's text.
// A round is complete when an act's log holds its round entry. Damage that the log reports after that entry belongs to
// the round it closed, and the round closes at the end of the act's log.
export class RoundStatsTracker {
  private readonly completed: RoundRecord[];
  private readonly persist: ((record: RoundRecord) => Promise<void>) | null;
  private open = new RoundAccumulator();
  private lastWhere: Where | null = null;

  constructor(options: RoundStatsOptions = {}) {
    this.completed = [...(options.rounds ?? [])];
    this.persist = options.persist ?? null;
  }

  // The completed rounds, in order.
  get rounds(): readonly RoundRecord[] {
    return this.completed;
  }

  // Reads an observation. Only the encounter's place is kept: an observation with no encounter keeps the last one.
  observe(observation: Observation): void {
    this.lastWhere = whereOf(observation) ?? this.lastWhere;
  }

  // Records one act. The act's decision goes into the round in progress; its log then adds damage and closes any
  // rounds it reports. Acts taken outside an encounter are not recorded.
  async recordAct(input: ActInput): Promise<void> {
    const { observation: before, actionId, result } = input;
    this.observe(before);
    const encounter = before.encounter;
    if (encounter === null) {
      return;
    }
    const facts = readLog(result.log);
    // A bust hidden by a moon shroud has no log fact; the bridge reports it as a hidden bust for these statistics.
    const youBusted =
      facts.some(
        (fact) =>
          (fact.kind === "bust" && fact.side === "you") || (fact.kind === "round" && fact.result?.youBusted === true),
      ) || result.hiddenBusts?.includes("you") === true;
    this.open.where ??= whereOf(before);
    // Every act in an encounter is one of the round's decisions, including an act that closes the round.
    this.open.decisions.push(before.seq);
    recordDecision(this.open, { before, encounter, actionId, result, youBusted });
    // The act's Advantage goes to the same round as its decision, even when the act closes that round.
    this.open.addBudget(
      encounter.player.advantage,
      advantageSpend(encounter, actionId),
      advantageMoved(before, encounter, actionId, result.observation),
    );

    const to = whereOf(result.observation);
    const openWhere = this.open.where;
    const leavesEncounter = openWhere !== null && (to === null || !sameEncounter(openWhere, to));
    const closesRound = facts.some((fact) => fact.kind === "round") || leavesEncounter;
    if (indexAfter(actionId, PLAY_HAND_PREFIX) !== null) {
      const play: SleevePlay = {
        before: encounter.player.score,
        after: result.observation.phase === "encounter" ? scoreAfter(before, result.observation, closesRound) : null,
      };
      this.open.sleevePlays.push(play);
      const from = whereOf(before);
      if (play.after === null && !closesRound && result.observation.phase !== "encounter" && from !== null) {
        this.open.pendingSleevePlays.push({ play, from });
      }
    } else if (this.open.pendingSleevePlays.length > 0) {
      // The choice act resolving a pending sleeve play: its score is the play's `after`, once the encounter is
      // back and in the same encounter. A further choice keeps the play pending; closing the round, changing
      // encounter or leaving it drops it, leaving `after` null.
      const remaining: { play: SleevePlay; from: Where }[] = [];
      for (const pending of this.open.pendingSleevePlays) {
        const same = to !== null && sameEncounter(pending.from, to);
        if (same && !closesRound && result.observation.phase === "encounter" && result.observation.encounter !== null) {
          pending.play.after = result.observation.encounter.player.score;
        } else if (same && !closesRound && result.observation.phase !== "encounter") {
          remaining.push(pending);
        }
      }
      this.open.pendingSleevePlays = remaining;
    }

    const chipotle = isChipotle(encounter, actionId);
    const closed: ClosedRound[] = [];
    let target = this.open;
    for (const fact of facts) {
      if (fact.kind === "round") {
        const accumulator = this.open;
        closed.push({ accumulator, result: fact.result });
        this.open = new RoundAccumulator();
        target = accumulator;
      } else if (fact.kind === "change") {
        target.addChange(fact.side, fact.from, fact.to, chipotle);
      }
    }
    // An encounter can end without a round entry: lethal damage from a card or exploit goes straight to the reward
    // screen, with no damage_determined signal and so no `round` fact. Close the open round with no result there,
    // rather than letting it absorb the next encounter's early acts.
    if (closed.length === 0 && leavesEncounter) {
      closed.push({ accumulator: this.open, result: null });
      this.open = new RoundAccumulator();
    }
    for (const round of closed) {
      await this.complete(round);
    }
  }

  // The director's text: the whole run, the rounds after round seq `since`, and the last digestRounds rounds.
  report(current: Observation | null, options: { since: number; digestRounds: number }): string {
    return statsReport(this.completed, { ...options, current });
  }

  private async complete(closed: ClosedRound): Promise<void> {
    const accumulator = closed.accumulator;
    const where = accumulator.where ?? this.lastWhere;
    if (where === null) {
      // Unreachable: every round is opened by a decision in an encounter, which sets where.
      return;
    }
    const record: RoundRecord = {
      kind: "round",
      seq: this.completed.length + 1,
      floor: where.floor,
      foe: where.foe,
      foeId: where.foeId,
      encounter: where.encounter,
      round: this.completed.filter((past) => past.encounter === where.encounter && past.foeId === where.foeId).length + 1,
      maxHp: where.maxHp,
      hits: [...accumulator.hits],
      stands: [...accumulator.stands],
      advantage: { ...accumulator.advantage },
      budget: accumulator.held === null ? null : { held: accumulator.held, ...accumulator.budget },
      decisions: [...accumulator.decisions],
      sleevePlays: [...accumulator.sleevePlays],
      result: closed.result,
      damage: { you: sideDamage(accumulator.you), foe: sideDamage(accumulator.foe) },
    };
    this.completed.push(record);
    if (this.persist !== null) {
      await this.persist(record);
    }
  }
}

function isChipotle(encounter: EncounterState, actionId: string): boolean {
  return relicClicked(encounter, actionId) === CHIPOTLE_PEPPER_RELIC;
}

function sideDamage(totals: Totals): SideDamage {
  return { gross: totals.gross, recovery: totals.recovery, net: totals.gross - totals.recovery };
}

interface DecisionInput {
  before: Observation;
  encounter: EncounterState;
  actionId: string;
  result: ActResult;
  youBusted: boolean;
}

// Adds the act's decision to the round: a hit, a stand, or an Advantage spend.
function recordDecision(accumulator: RoundAccumulator, input: DecisionInput): void {
  const { before, encounter, actionId, result, youBusted } = input;
  const odds = result.odds;
  if (actionId === HIT_ACTION) {
    accumulator.addHit({ bustChance: bustChanceOf(odds), busted: youBusted, shrouded: odds?.shrouded ?? false });
    return;
  }
  if (actionId === STAND_ACTION) {
    const actionIds = (before.decision?.actions ?? []).map((action) => action.id);
    accumulator.addStand(standOf(actionIds, encounter, odds));
    return;
  }
  const playIndex = indexAfter(actionId, PLAY_HAND_PREFIX);
  if (playIndex !== null) {
    accumulator.addPlay(encounter.player.hand.at(playIndex)?.foil === true);
    return;
  }
  if (actionId.startsWith(ACTIVATE_PLAY_PREFIX) || actionId.startsWith(ACTIVATE_OPPONENT_PLAY_PREFIX)) {
    accumulator.addExploit();
    return;
  }
  const relic = relicClicked(encounter, actionId);
  if (relic === BARGAINING_CHIP_RELIC) {
    accumulator.addBargaining(chipsSpent(encounter, result.observation));
  } else if (relic === CHIPOTLE_PEPPER_RELIC) {
    accumulator.addChipotle();
  }
}

// The Advantage the player pays for an act: 1 for a sleeve play of a card that is not foil (foil plays are free) and for
// an exploit, 0 for every other act. Bargaining Chip and Chipotle Pepper buy Advantage, so they spend nothing.
function advantageSpend(encounter: EncounterState, actionId: string): number {
  const playIndex = indexAfter(actionId, PLAY_HAND_PREFIX);
  if (playIndex !== null) {
    return encounter.player.hand.at(playIndex)?.foil === true ? 0 : 1;
  }
  return actionId.startsWith(ACTIVATE_PLAY_PREFIX) || actionId.startsWith(ACTIVATE_OPPONENT_PLAY_PREFIX) ? 1 : 0;
}

// The change to the Advantage counter over an act, plus the player's paid spend: what the act gained or lost apart from
// its own cost. Null when the after observation is not in the same encounter (effects of an encounter's end, or of a
// different encounter, are not counted).
function advantageMoved(
  before: Observation,
  encounter: EncounterState,
  actionId: string,
  after: Observation,
): number | null {
  const from = whereOf(before);
  const to = whereOf(after);
  if (from === null || to === null || !sameEncounter(from, to) || after.encounter === null) {
    return null;
  }
  return after.encounter.player.advantage - encounter.player.advantage + advantageSpend(encounter, actionId);
}

// The player's score after an act, for a sleeve play's record. Null when the act closed the round, or when the after
// observation is not in the same encounter.
function scoreAfter(before: Observation, after: Observation, closesRound: boolean): number | null {
  const from = whereOf(before);
  const to = whereOf(after);
  if (closesRound || from === null || to === null || !sameEncounter(from, to) || after.encounter === null) {
    return null;
  }
  return after.encounter.player.score;
}

// Parses stored round records (the lines of the records table, in order). Other kinds and malformed lines are skipped.
export function parseRoundRecords(lines: readonly string[]): RoundRecord[] {
  return lines.flatMap((line) => {
    const parsed = roundRecordSchema.safeParse(jsonOrNull(line));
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

// ---------------------------------------------------------------------------------------------------------------------
// Aggregation.
// ---------------------------------------------------------------------------------------------------------------------

export interface DamageTotals {
  gross: number;
  recovery: number;
  net: number;
}

export interface BiggestRound {
  // The decision numbers of the round (see roundRecordSchema.decisions).
  decisions: readonly number[];
  foe: string;
  gross: number;
}

// The rounds of one kind of win (a side's blackjack wins, or its other wins), with their net damage summed: taken is the
// damage to you (damage.you.net) and dealt the damage to the foe (damage.foe.net), over the rounds counted.
export interface WinTotals {
  count: number;
  taken: number;
  dealt: number;
}

// The sleeve plays whose score before them is in one band, and the score after them where it is known.
export interface SleevePlayBand {
  label: string;
  plays: number;
  after: { sum: number; count: number };
}

// Hits and stands in one bucket of bust chance (or the shrouded ones). Hindsight: a stand is hit-safe when a hit would
// not have busted.
export interface CalibrationCounts {
  hits: number;
  expected: number;
  busts: number;
  stands: number;
  // The busts the stands would have expected, had they hit instead: the sum of their bust chances.
  standExpected: number;
  hitSafe: number;
}

export interface AdvantageTotals {
  plays: number;
  foilPlays: number;
  exploits: number;
  bargaining: number;
  chipotle: number;
  chipsSpent: number;
  hpSpent: number;
}

export interface FoeTotals {
  foe: string;
  rounds: number;
  // Net damage (gross minus recovery) summed over the foe's rounds.
  taken: number;
  dealt: number;
}

export interface StatsSummary {
  rounds: number;
  wins: number;
  losses: number;
  ties: number;
  // Rounds whose round entry did not parse.
  unknown: number;
  youBusts: number;
  foeBusts: number;
  taken: DamageTotals;
  dealt: DamageTotals;
  maxHpYou: number;
  maxHpFoe: number;
  biggestTaken: BiggestRound | null;
  biggestDealt: BiggestRound | null;
  blackjacks: { you: number; foe: number };
  // The wins of each side, by kind: a blackjack win is a round won with a blackjack, any other win is not.
  blackjackWins: { you: WinTotals; foe: WinTotals };
  otherWins: { you: WinTotals; foe: WinTotals };
  // One row per bust-chance bucket of 10 points, open (not shrouded) decisions only.
  calibration: CalibrationCounts[];
  shrouded: CalibrationCounts;
  advantage: AdvantageTotals;
  sleeve: { none: number; playable: number; buyable: number; locked: number };
  // One band per score range, in ascending order, with the sleeve plays whose score before them is visible in it.
  sleevePlays: SleevePlayBand[];
  // The sleeve plays whose score before them is hidden.
  sleevePlaysHidden: number;
  // Most net damage taken first.
  foes: FoeTotals[];
}

interface CalibrationItem {
  kind: "hit" | "stand";
  chance: number;
  shrouded: boolean;
  busted: boolean;
  hitSafe: boolean;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function count<T>(items: readonly T[], test: (item: T) => boolean): number {
  return items.filter(test).length;
}

function damageTotals(damages: readonly SideDamage[]): DamageTotals {
  const gross = sum(damages.map((damage) => damage.gross));
  const recovery = sum(damages.map((damage) => damage.recovery));
  return { gross, recovery, net: gross - recovery };
}

function biggest(rounds: readonly RoundRecord[], pick: (round: RoundRecord) => SideDamage): BiggestRound | null {
  let best: BiggestRound | null = null;
  for (const round of rounds) {
    const gross = pick(round).gross;
    if (gross > 0 && (best === null || gross > best.gross)) {
      best = { decisions: [...round.decisions], foe: round.foe, gross };
    }
  }
  return best;
}

function bucketOf(chance: number): number {
  return Math.min(BUCKETS - 1, Math.floor(chance * BUCKETS));
}

// One calibration row per bust-chance bucket, from 0 up to the last bucket.
function calibrationBuckets(items: readonly CalibrationItem[]): CalibrationCounts[] {
  const buckets: CalibrationCounts[] = [];
  for (let bucket = 0; bucket < BUCKETS; bucket += 1) {
    buckets.push(calibrationOf(items.filter((item) => bucketOf(item.chance) === bucket)));
  }
  return buckets;
}

function calibrationOf(items: readonly CalibrationItem[]): CalibrationCounts {
  const hits = items.filter((item) => item.kind === "hit");
  const stands = items.filter((item) => item.kind === "stand");
  return {
    hits: hits.length,
    expected: sum(hits.map((item) => item.chance)),
    busts: count(hits, (item) => item.busted),
    stands: stands.length,
    standExpected: sum(stands.map((item) => item.chance)),
    hitSafe: count(stands, (item) => item.hitSafe),
  };
}

function advantageTotals(rounds: readonly RoundRecord[]): AdvantageTotals {
  const total = (pick: (advantage: Advantage) => number): number =>
    sum(rounds.map((round) => pick(round.advantage)));
  return {
    plays: total((advantage) => advantage.plays),
    foilPlays: total((advantage) => advantage.foilPlays),
    exploits: total((advantage) => advantage.exploits),
    bargaining: total((advantage) => advantage.bargaining),
    chipotle: total((advantage) => advantage.chipotle),
    chipsSpent: total((advantage) => advantage.chipsSpent),
    hpSpent: total((advantage) => advantage.hpSpent),
  };
}

// The Advantage budget of one encounter: the counter at its start, what it gained and lost to effects, what the player
// spent, and the counter at its end (start plus gained, less lost and spent).
export interface EncounterBudget {
  held: number;
  gained: number;
  lost: number;
  spent: number;
  end: number;
}

// The budget of an encounter in progress: no end, because the Advantage an unfinished encounter will hold at its end is
// not known.
export type OpenBudget = Omit<EncounterBudget, "end">;

export interface AdvantageBudget {
  // Averages per finished encounter, with the number of them. All zero when none is finished.
  finished: EncounterBudget & { count: number };
  // The encounter the player is in now, when its rounds have a budget; null otherwise.
  inProgress: OpenBudget | null;
}

// Consecutive rounds of one encounter, with the sums of their budgets.
interface BudgetGroup extends EncounterKey {
  // The round sequence number of the group's last round, for the "since the last direction" filter.
  lastSeq: number;
  held: number;
  gained: number;
  lost: number;
  spent: number;
}

// The groups of the rounds that have a budget (rounds without one are skipped). A group is a run of consecutive rounds
// of one encounter.
function budgetGroups(rounds: readonly RoundRecord[]): BudgetGroup[] {
  const groups: BudgetGroup[] = [];
  for (const round of rounds) {
    if (round.budget === null) {
      continue;
    }
    const { held, gained, lost, spent } = round.budget;
    const last = groups.at(-1);
    if (last !== undefined && sameEncounter(last, round)) {
      last.lastSeq = round.seq;
      last.gained += gained;
      last.lost += lost;
      last.spent += spent;
    } else {
      groups.push({ floor: round.floor, encounter: round.encounter, foeId: round.foeId, lastSeq: round.seq, held, gained, lost, spent });
    }
  }
  return groups;
}

function budgetOf(group: BudgetGroup): EncounterBudget {
  return {
    held: group.held,
    gained: group.gained,
    lost: group.lost,
    spent: group.spent,
    end: group.held + group.gained - group.lost - group.spent,
  };
}

function openBudgetOf(group: BudgetGroup): OpenBudget {
  return { held: group.held, gained: group.gained, lost: group.lost, spent: group.spent };
}

// The mean of the groups' budgets, each field on its own; all zero for no groups.
function averageBudget(groups: readonly BudgetGroup[]): EncounterBudget {
  const budgets = groups.map(budgetOf);
  const mean = (pick: (budget: EncounterBudget) => number): number =>
    budgets.length === 0 ? 0 : sum(budgets.map(pick)) / budgets.length;
  return {
    held: mean((budget) => budget.held),
    gained: mean((budget) => budget.gained),
    lost: mean((budget) => budget.lost),
    spent: mean((budget) => budget.spent),
    end: mean((budget) => budget.end),
  };
}

// The budgets of the encounters the rounds show. The last encounter is in progress when the current observation is in
// it; every other encounter is finished. With `since`, only encounters with a round after it count, but each such
// encounter is whole: a slice that starts in the middle of one still uses its true start and all its rounds, so a
// partial encounter is not reported as a new encounter with a mid-encounter "held at the start".
export function advantageBudget(rounds: readonly RoundRecord[], current: Observation | null, since = 0): AdvantageBudget {
  const groups = budgetGroups(rounds);
  const where = current === null ? null : whereOf(current);
  const last = groups.at(-1);
  const inProgress = last !== undefined && where !== null && sameEncounter(last, where) ? last : null;
  const finished = (inProgress === null ? groups : groups.slice(0, -1)).filter((group) => group.lastSeq > since);
  const ongoing = inProgress !== null && inProgress.lastSeq > since ? inProgress : null;
  return {
    finished: { count: finished.length, ...averageBudget(finished) },
    inProgress: ongoing === null ? null : openBudgetOf(ongoing),
  };
}

// The labels of the sleeve play bands by the score before the play. Each band is SLEEVE_BAND_WIDTH points wide from 0 up,
// the first one holds the negative scores and the last one all the scores from 20 on.
const SLEEVE_BAND_LABELS = ["below 0", "0-4", "5-9", "10-14", "15-19", "20 or more"];
const SLEEVE_BAND_WIDTH = 5;

function sleeveBandOf(score: number): number {
  if (score < 0) {
    return 0;
  }
  return Math.min(SLEEVE_BAND_LABELS.length - 1, Math.floor(score / SLEEVE_BAND_WIDTH) + 1);
}

// The sleeve plays of the rounds by the band of the score before them, every band listed. Plays with a hidden score
// before them are counted apart.
function sleevePlayBands(rounds: readonly RoundRecord[]): { bands: SleevePlayBand[]; hidden: number } {
  const bands: SleevePlayBand[] = SLEEVE_BAND_LABELS.map((label) => ({ label, plays: 0, after: { sum: 0, count: 0 } }));
  let hidden = 0;
  for (const play of rounds.flatMap((round) => round.sleevePlays)) {
    if (play.before === null) {
      hidden += 1;
      continue;
    }
    const band = bands[sleeveBandOf(play.before)];
    if (band === undefined) {
      continue;
    }
    band.plays += 1;
    if (play.after !== null) {
      band.after.sum += play.after;
      band.after.count += 1;
    }
  }
  return { bands, hidden };
}

// The rounds won by the given side in the given way, with the net damage to you (taken) and to the foe (dealt) in them.
function winTotals(rounds: readonly RoundRecord[], winner: Side, blackjack: boolean): WinTotals {
  const won = rounds.filter(
    (round) => round.result !== null && round.result.winner === winner && round.result.blackjack === blackjack,
  );
  return {
    count: won.length,
    taken: sum(won.map((round) => round.damage.you.net)),
    dealt: sum(won.map((round) => round.damage.foe.net)),
  };
}

function foeTotals(rounds: readonly RoundRecord[]): FoeTotals[] {
  const byFoe = new Map<string, FoeTotals>();
  for (const round of rounds) {
    const entry = byFoe.get(round.foe) ?? { foe: round.foe, rounds: 0, taken: 0, dealt: 0 };
    byFoe.set(round.foe, {
      foe: round.foe,
      rounds: entry.rounds + 1,
      taken: entry.taken + round.damage.you.net,
      dealt: entry.dealt + round.damage.foe.net,
    });
  }
  return [...byFoe.values()].sort((a, b) => b.taken - a.taken);
}

// Totals over the rounds: results, busts, damage, blackjacks, calibration, Advantage and sleeve stands, and damage by
// foe. Pure; statsReport formats it.
export function summarizeRounds(rounds: readonly RoundRecord[]): StatsSummary {
  const outcome = (round: RoundRecord): Side | null | undefined => round.result?.winner;
  const items: CalibrationItem[] = [];
  for (const round of rounds) {
    for (const hit of round.hits) {
      if (hit.bustChance !== null) {
        items.push({ kind: "hit", chance: hit.bustChance, shrouded: hit.shrouded, busted: hit.busted, hitSafe: false });
      }
    }
    for (const stand of round.stands) {
      if (stand.bustChance !== null) {
        items.push({
          kind: "stand",
          chance: stand.bustChance,
          shrouded: stand.shrouded,
          busted: false,
          hitSafe: stand.hitWouldBust === false,
        });
      }
    }
  }
  const open = items.filter((item) => !item.shrouded);
  const blackjackWins = { you: winTotals(rounds, "you", true), foe: winTotals(rounds, "foe", true) };
  const otherWins = { you: winTotals(rounds, "you", false), foe: winTotals(rounds, "foe", false) };
  const plays = sleevePlayBands(rounds);
  const sleeveStands = rounds.flatMap((round) => round.stands.map((stand) => stand.sleeveAccess));
  return {
    rounds: rounds.length,
    wins: count(rounds, (round) => outcome(round) === "you"),
    losses: count(rounds, (round) => outcome(round) === "foe"),
    ties: count(rounds, (round) => round.result !== null && round.result.winner === null),
    unknown: count(rounds, (round) => round.result === null),
    youBusts: count(rounds, (round) => round.result?.youBusted === true),
    foeBusts: count(rounds, (round) => round.result?.foeBusted === true),
    taken: damageTotals(rounds.map((round) => round.damage.you)),
    dealt: damageTotals(rounds.map((round) => round.damage.foe)),
    maxHpYou: sum(rounds.map((round) => round.maxHp.you)),
    maxHpFoe: sum(rounds.map((round) => round.maxHp.foe)),
    biggestTaken: biggest(rounds, (round) => round.damage.you),
    biggestDealt: biggest(rounds, (round) => round.damage.foe),
    blackjacks: { you: blackjackWins.you.count, foe: blackjackWins.foe.count },
    blackjackWins,
    otherWins,
    calibration: calibrationBuckets(open),
    shrouded: calibrationOf(items.filter((item) => item.shrouded)),
    advantage: advantageTotals(rounds),
    sleeve: {
      none: count(sleeveStands, (access) => access === "none"),
      playable: count(sleeveStands, (access) => access === "playable"),
      buyable: count(sleeveStands, (access) => access === "buyable"),
      locked: count(sleeveStands, (access) => access === "locked"),
    },
    sleevePlays: plays.bands,
    sleevePlaysHidden: plays.hidden,
    foes: foeTotals(rounds),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The report.
// ---------------------------------------------------------------------------------------------------------------------

export interface ReportOptions {
  // The seq of the last round before the last direction (0 when there was none). The stretch since is the rounds with
  // a larger seq.
  since: number;
  // How many of the latest rounds the digest lists.
  digestRounds: number;
  // The current observation, for the deck snapshot. Null when no run is in progress.
  current: Observation | null;
}

// The text for the director: the whole run, the stretch since the last direction (each with its Advantage per round and
// Advantage budget per encounter), a digest of the latest rounds, and a snapshot of the deck. A pure function of the
// records and the observation.
export function statsReport(rounds: readonly RoundRecord[], options: ReportOptions): string {
  const sinceRounds = rounds.filter((round) => round.seq > options.since);
  const lines: string[] = [
    "## Round statistics",
    "you = your side, foe = the foe. taken = damage to you, dealt = damage to the foe. Damage is HP plus shield; a heal or a shield gain counts as negative damage (net).",
    "",
    ...summaryLines("Whole run", rounds, options.current),
    "",
    ...summaryLines("Since the last direction", sinceRounds, options.current, rounds, options.since),
    "",
    ...digestLines(rounds, options.digestRounds),
    "",
    ...deckLines(options.current),
  ];
  return lines.join("\n");
}

function fixed(value: number): string {
  return value.toFixed(1);
}

function percent(part: number, whole: number): string {
  return whole === 0 ? "n/a" : `${String(Math.round((part / whole) * 100))}%`;
}

function perRound(total: number, rounds: number): string {
  return rounds === 0 ? "n/a" : fixed(total / rounds);
}

// Gross, recovery and net per round, each with its share of the side's max HP summed over the rounds.
function damageText(damage: DamageTotals, rounds: number, maxHp: number): string {
  const part = (label: string, value: number): string => `${label} ${perRound(value, rounds)} (${percent(value, maxHp)})`;
  return `${part("gross", damage.gross)}, ${part("recovery", damage.recovery)}, ${part("net", damage.net)} per round, share of max HP in brackets`;
}

// The decision numbers in order, with each run of consecutive numbers written as a range: #41-#49, #51. A round has no
// single decision number, so the director is shown the decisions it was made of.
function decisionNumbers(decisions: readonly number[]): string {
  const runs: { first: number; last: number }[] = [];
  for (const decision of decisions) {
    const run = runs.at(-1);
    if (run !== undefined && decision === run.last + 1) {
      run.last = decision;
    } else {
      runs.push({ first: decision, last: decision });
    }
  }
  return runs.map((run) => (run.first === run.last ? `#${String(run.first)}` : `#${String(run.first)}-#${String(run.last)}`)).join(", ");
}

// "decision #7" for one decision, "decisions #41-#49, #51" for several, and "" for none (records stored before the
// decisions were kept).
function decisionsLabel(decisions: readonly number[]): string {
  if (decisions.length === 0) {
    return "";
  }
  return `${decisions.length === 1 ? "decision" : "decisions"} ${decisionNumbers(decisions)}`;
}

function biggestText(round: BiggestRound | null): string {
  if (round === null) {
    return "none";
  }
  const label = decisionsLabel(round.decisions);
  return label === "" ? `${String(round.gross)} (vs ${round.foe})` : `${String(round.gross)} (vs ${round.foe}, ${label})`;
}

function summaryLines(
  title: string,
  rounds: readonly RoundRecord[],
  current: Observation | null,
  allRounds: readonly RoundRecord[] = rounds,
  since = 0,
): string[] {
  if (rounds.length === 0) {
    return [`### ${title}`, "No rounds."];
  }
  const s = summarizeRounds(rounds);
  const unknown = s.unknown > 0 ? `, unknown ${String(s.unknown)}` : "";
  return [
    `### ${title} (${String(s.rounds)} rounds)`,
    `Results: won ${String(s.wins)}, lost ${String(s.losses)}, tied ${String(s.ties)}${unknown}. Busts: you ${String(s.youBusts)} (${percent(s.youBusts, s.rounds)}), foe ${String(s.foeBusts)} (${percent(s.foeBusts, s.rounds)}).`,
    `Taken: ${damageText(s.taken, s.rounds, s.maxHpYou)}.`,
    `Dealt: ${damageText(s.dealt, s.rounds, s.maxHpFoe)}.`,
    `Biggest round, gross: taken ${biggestText(s.biggestTaken)}; dealt ${biggestText(s.biggestDealt)}.`,
    `Blackjacks: yours ${String(s.blackjacks.you)} (${percent(s.blackjacks.you, s.rounds)}), foe's ${String(s.blackjacks.foe)} (${percent(s.blackjacks.foe, s.rounds)}).`,
    ...netWinLines(s),
    ...calibrationLines(s),
    `Advantage per round: sleeve plays ${perRound(s.advantage.plays, s.rounds)} (${String(s.advantage.foilPlays)} foil, free), exploits ${perRound(s.advantage.exploits, s.rounds)}, Bargaining Chip ${String(s.advantage.bargaining)} (${String(s.advantage.chipsSpent)} chips), Chipotle Pepper ${String(s.advantage.chipotle)} (${String(s.advantage.hpSpent)} HP to yourself).`,
    ...advantageBudgetLines(allRounds, current, since),
    `Stands holding sleeve cards: playable ${String(s.sleeve.playable)}, buyable ${String(s.sleeve.buyable)}, locked out ${String(s.sleeve.locked)}; stands with an empty sleeve ${String(s.sleeve.none)}.`,
    ...sleevePlayLines(s),
    "Damage by foe, net per round (taken / dealt):",
    ...s.foes.map((foe) => `- ${foe.foe} (${String(foe.rounds)} rounds): ${perRound(foe.taken, foe.rounds)} / ${perRound(foe.dealt, foe.rounds)}`),
  ];
}

// The net damage per round of each kind of win that has a round: your blackjack wins, your other wins, foe's blackjack wins,
// foe's other wins. Nothing when no round was won or lost.
function netWinLines(s: StatsSummary): string[] {
  const kinds = [
    { label: "your blackjack wins", totals: s.blackjackWins.you },
    { label: "your other wins", totals: s.otherWins.you },
    { label: "foe's blackjack wins", totals: s.blackjackWins.foe },
    { label: "foe's other wins", totals: s.otherWins.foe },
  ].filter((kind) => kind.totals.count > 0);
  if (kinds.length === 0) {
    return [];
  }
  return [
    "Net damage by kind of win, per round (taken / dealt):",
    ...kinds.map(
      ({ label, totals }) =>
        `- ${label} (${String(totals.count)} ${totals.count === 1 ? "round" : "rounds"}): ${perRound(totals.taken, totals.count)} / ${perRound(totals.dealt, totals.count)}`,
    ),
  ];
}

// The sleeve plays by the score before them, one row per band with a play, and the plays whose score before is hidden. Nothing
// when there is neither. The table names no max score, 21 or blackjack.
function sleevePlayLines(s: StatsSummary): string[] {
  const lines: string[] = [];
  const bands = s.sleevePlays.filter((band) => band.plays > 0);
  if (bands.length > 0) {
    lines.push(
      "Sleeve plays by the score before them:",
      "| score before | plays | average score after |",
      "|---|---|---|",
      ...bands.map(
        (band) =>
          `| ${band.label} | ${String(band.plays)} | ${band.after.count === 0 ? "n/a" : fixed(band.after.sum / band.after.count)} |`,
      ),
    );
  }
  if (s.sleevePlaysHidden > 0) {
    lines.push(`Sleeve plays with the score hidden: ${String(s.sleevePlaysHidden)}.`);
  }
  return lines;
}

// The Advantage budget table: one row for the average finished encounter (when there is one) and one for the encounter
// in progress (when there is one). Its last cell for the encounter in progress is N/A, since its end is not known.
// Nothing when no round has a budget (records stored before the budget was kept): then there are no rows.
function advantageBudgetLines(rounds: readonly RoundRecord[], current: Observation | null, since = 0): string[] {
  const budget = advantageBudget(rounds, current, since);
  const finished = budget.finished;
  const progress = budget.inProgress;
  const rows: string[] = [];
  if (finished.count > 0) {
    rows.push(
      `| average of ${String(finished.count)} finished | ${fixed(finished.held)} | ${fixed(finished.gained)} | ${fixed(finished.lost)} | ${fixed(finished.spent)} | ${fixed(finished.end)} |`,
    );
  }
  if (progress !== null) {
    rows.push(
      `| ongoing encounter | ${String(progress.held)} | ${String(progress.gained)} | ${String(progress.lost)} | ${String(progress.spent)} | N/A |`,
    );
  }
  if (rows.length === 0) {
    return [];
  }
  return [
    "Advantage budget per encounter:",
    "| encounters | held at the start | gained | lost to effects | spent | held at the end |",
    "|---|---|---|---|---|---|",
    ...rows,
  ];
}

function calibrationLines(s: StatsSummary): string[] {
  const lines: string[] = [];
  const rows = s.calibration.flatMap((row, bucket) => (row.hits + row.stands === 0 ? [] : [{ row, bucket }]));
  if (rows.length === 0) {
    lines.push("Hit calibration: no hits or stands with odds.");
  } else {
    lines.push(
      "Hit calibration (bust chance, hits, expected busts, busts, stands, expected busts had they hit, stands where a hit was safe):",
    );
    lines.push("| bust chance | hits | expected | busts | stands | stand expected | hit safe (hindsight, unseen by player) |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const { row, bucket } of rows) {
      const label = `${String(bucket * 10)}-${String(bucket * 10 + 9)}%`;
      lines.push(
        `| ${label} | ${String(row.hits)} | ${fixed(row.expected)} | ${String(row.busts)} | ${String(row.stands)} | ${fixed(row.standExpected)} | ${String(row.hitSafe)} |`,
      );
    }
  }
  const shrouded = s.shrouded;
  if (shrouded.hits + shrouded.stands > 0) {
    lines.push(
      `Moon-shrouded (score hidden): hits ${String(shrouded.hits)}, expected ${fixed(shrouded.expected)} busts, busts ${String(shrouded.busts)}; stands ${String(shrouded.stands)}, stand expected ${fixed(shrouded.standExpected)} busts had they hit, hit safe (hindsight, unseen by player) ${String(shrouded.hitSafe)}.`,
    );
  }
  return lines;
}

function digestLines(rounds: readonly RoundRecord[], digestRounds: number): string[] {
  const latest = digestRounds > 0 ? rounds.slice(-digestRounds) : [];
  if (latest.length === 0) {
    return ["### Latest rounds", "None."];
  }
  return [`### Latest ${String(latest.length)} rounds`, ...latest.map(digestLine)];
}

function digestLine(round: RoundRecord): string {
  const result = round.result;
  let outcome = "result unknown";
  if (result !== null) {
    const verdict = result.winner === "you" ? "won" : result.winner === "foe" ? "lost" : "tied";
    const notes: string[] = [];
    if (result.blackjack) {
      notes.push("blackjack");
    }
    if (result.youBusted) {
      notes.push("you busted");
    }
    if (result.foeBusted) {
      notes.push("foe busted");
    }
    outcome = notes.length === 0 ? verdict : `${verdict} (${notes.join(", ")})`;
  }
  const hits =
    round.hits.length === 0
      ? "no hits"
      : `${String(round.hits.length)} hit${round.hits.length === 1 ? "" : "s"} (chance ${round.hits.map((hit) => (hit.bustChance === null ? "?" : `${String(Math.round(hit.bustChance * 100))}%`)).join(", ")}; ${String(count(round.hits, (hit) => hit.busted))} busted)`;
  const stands =
    round.stands.length === 0
      ? "no stand"
      : round.stands
          .map(
            (stand) =>
              `stood ${stand.score === null ? "?" : String(stand.score)}/${String(stand.maxScore)}, hit bust chance ${stand.bustChance === null ? "?" : `${String(Math.round(stand.bustChance * 100))}%`}, with sleeve ${String(stand.sleeve)} (${stand.sleeveAccess})`,
          )
          .join("; ");
  const advantage = round.advantage;
  const spent: string[] = [];
  if (advantage.plays > 0) {
    spent.push(`${String(advantage.plays)} sleeve play${advantage.plays === 1 ? "" : "s"}`);
  }
  if (advantage.exploits > 0) {
    spent.push(`${String(advantage.exploits)} exploit${advantage.exploits === 1 ? "" : "s"}`);
  }
  if (advantage.bargaining > 0) {
    spent.push(`Bargaining Chip ${String(advantage.bargaining)} (${String(advantage.chipsSpent)} chips)`);
  }
  if (advantage.chipotle > 0) {
    spent.push(`Chipotle Pepper ${String(advantage.chipotle)} (${String(advantage.hpSpent)} HP)`);
  }
  const advantageText = spent.length === 0 ? "no advantage used" : spent.join(", ");
  const label = decisionsLabel(round.decisions);
  const place = label === "" ? "" : ` (${label})`;
  return `- vs ${round.foe}, round ${String(round.round)}${place}: ${outcome}. Taken ${String(round.damage.you.net)}, dealt ${String(round.damage.foe.net)} (net). ${hits}; ${stands}; ${advantageText}.`;
}

function deckLines(current: Observation | null): string[] {
  const run = current?.run ?? null;
  if (run === null) {
    return ["### Deck", "No run in progress."];
  }
  const suits = tally(run.deck.flatMap((card) => (card.suit === null ? [] : [card.suit])));
  const values = new Map<number, number>();
  for (const card of run.deck) {
    if (card.value !== null) {
      values.set(card.value, (values.get(card.value) ?? 0) + 1);
    }
  }
  const valueList = [...values.entries()].sort(([a], [b]) => a - b);
  const valueSum = sum(valueList.map(([value, n]) => value * n));
  const valueCount = sum(valueList.map(([, n]) => n));
  const names = (list: readonly { name: string }[]): string => (list.length === 0 ? "none" : list.map((item) => item.name).join(", "));
  return [
    "### Deck",
    `HP ${String(run.hp)}/${String(run.maxHp)}, chips ${String(run.chips)}. Relics: ${names(run.relics)}. Charms: ${names(run.luckyCharms)}.`,
    `Cards: ${String(run.deck.length)}. Suits: ${suits.length === 0 ? "none" : suits.map(([suit, n]) => `${suit} ${String(n)}`).join(", ")}. Values: ${valueList.length === 0 ? "none" : valueList.map(([value, n]) => `${String(value)}x${String(n)}`).join(" ")}. Average value: ${valueCount === 0 ? "n/a" : fixed(valueSum / valueCount)}.`,
  ];
}

// Counts of each key, sorted by key.
function tally(keys: readonly string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
}
