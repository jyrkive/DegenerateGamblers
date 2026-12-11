import type { RoundRecord } from "../agent/stats.js";
import type { JsonRecord, LogEntry, Phase } from "../protocol/index.js";
import { renderLogEntry } from "../agent/prompt.js";
import { snakeRecord } from "./snake.js";

// One accepted act, as the run keeps it.
export interface MoveRecord {
  readonly seq: number;
  readonly phase: Phase;
  readonly actionId: string;
  readonly label: string;
  readonly log: readonly LogEntry[];
}

// How each field of a round record reaches the guest. "public" passes as it is; "filtered" passes without the hindsight
// inside it (the odds of a hit or stand, and the score of a shrouded stand); "withheld" is left out (the director's own
// statistics). The table is checked against RoundRecord by the compiler, so a new field fails typecheck until it is
// classified here.
export const ROUND_FIELD_CLASS = {
  kind: "public",
  seq: "public",
  floor: "public",
  foe: "public",
  foeId: "public",
  encounter: "public",
  round: "public",
  maxHp: "public",
  hits: "filtered",
  stands: "filtered",
  advantage: "public",
  budget: "public",
  decisions: "public",
  sleevePlays: "withheld",
  result: "public",
  damage: "public",
} satisfies Record<keyof RoundRecord, "public" | "filtered" | "withheld">;

type RoundHit = RoundRecord["hits"][number];
type RoundStand = RoundRecord["stands"][number];

// A move as the guest reads it: the log is rendered as the act entries are.
export function publicMove(move: MoveRecord): JsonRecord {
  return snakeRecord({
    seq: move.seq,
    phase: move.phase,
    actionId: move.actionId,
    label: move.label,
    log: move.log.map(entry => renderLogEntry(entry)),
  });
}

export function publicMoves(moves: readonly MoveRecord[]): JsonRecord[] {
  return moves.map(move => publicMove(move));
}

// A round record as the guest reads it. The odds (bustChance) and hitWouldBust are dropped, and a shrouded stand has no
// score.
export function publicRound(round: RoundRecord): JsonRecord {
  return snakeRecord({
    kind: round.kind,
    seq: round.seq,
    floor: round.floor,
    foe: round.foe,
    foeId: round.foeId,
    encounter: round.encounter,
    round: round.round,
    maxHp: round.maxHp,
    hits: round.hits.map(hit => publicHit(hit)),
    stands: round.stands.map(stand => publicStand(stand)),
    advantage: round.advantage,
    budget: round.budget,
    decisions: round.decisions,
    result: round.result,
    damage: round.damage,
  });
}

function publicHit(hit: RoundHit): JsonRecord {
  return { busted: hit.busted, shrouded: hit.shrouded };
}

function publicStand(stand: RoundStand): JsonRecord {
  return {
    score: stand.shrouded ? null : stand.score,
    maxScore: stand.maxScore,
    shrouded: stand.shrouded,
    sleeve: stand.sleeve,
    sleeveAccess: stand.sleeveAccess,
  };
}
