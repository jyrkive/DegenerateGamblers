import type { Observation, SideState } from "../protocol/observation.js";
import { formatCount } from "./format.js";

// The status strip's model: the place, then one row per side. It is built from the observation alone, so the page
// renders it as it is and the tests check it without a DOM. The text fields are already formatted. The HP and the
// score come in two parts each (the figure, then its maximum) so the renderer can put the slashes in a column of their
// own and they line up across rows.

export interface StatusRow {
  side: "you" | "foe";
  name: string;
  // The bar's figures: the current and the maximum HP as numbers.
  hp: number;
  maxHp: number;
  hpText: string;
  maxHpText: string;
  shield: string;
  advantage: string;
  // The score, then the maximum. maxScore is null when there is no maximum to show: a shrouded score, or no score.
  score: string;
  maxScore: string | null;
  chips: string;
}

export interface StatusTable {
  // "<floor> · <room name>", or the floor alone when the run has no room; null without a run.
  place: string | null;
  rows: StatusRow[];
  // The Shield and Advantage columns show only when a side has a non-zero value.
  showShield: boolean;
  showAdvantage: boolean;
}

type Numbers = Pick<SideState, "hp" | "maxHp" | "shield" | "advantage" | "chips">;

interface ScoreParts {
  score: string;
  maxScore: string | null;
}

const NO_VALUE = "–";

export function statusTable(observation: Observation | null): StatusTable {
  if (observation === null) {
    return { place: null, rows: [], showShield: false, showAdvantage: false };
  }
  const run = observation.run;
  const place = run === null ? null : run.room === null ? run.floor : `${run.floor} · ${run.room.name}`;
  const rows: StatusRow[] = [];
  const encounter = observation.encounter;
  if (encounter !== null) {
    const player = encounter.player;
    rows.push(statusRow("you", "You", player, scoreParts(player.score, player.maxScore)));
    const foe = encounter.opponentSide;
    rows.push(statusRow("foe", encounter.opponent.name, foe, scoreParts(foe.score, foe.maxScore)));
  } else if (run !== null) {
    // Outside an encounter the only side is the player's, and the run has no score.
    rows.push(
      statusRow(
        "you",
        "You",
        { hp: run.hp, maxHp: run.maxHp, shield: 0, advantage: run.advantage ?? 0, chips: run.chips },
        { score: NO_VALUE, maxScore: null },
      ),
    );
  }
  return {
    place,
    rows,
    showShield: rows.some((row) => row.shield !== NO_VALUE),
    showAdvantage: rows.some((row) => row.advantage !== NO_VALUE),
  };
}

function statusRow(side: StatusRow["side"], name: string, values: Numbers, score: ScoreParts): StatusRow {
  return {
    side,
    name,
    hp: values.hp,
    maxHp: values.maxHp,
    hpText: formatCount(values.hp),
    maxHpText: formatCount(values.maxHp),
    shield: countOrDash(values.shield),
    advantage: countOrDash(values.advantage),
    score: score.score,
    maxScore: score.maxScore,
    chips: formatCount(values.chips),
  };
}

// A shrouded score (null) shows as "?" alone, since the game does not tell the player the number.
function scoreParts(score: number | null, maxScore: number): ScoreParts {
  return score === null
    ? { score: "?", maxScore: null }
    : { score: formatCount(score), maxScore: formatCount(maxScore) };
}

function countOrDash(value: number): string {
  return value === 0 ? NO_VALUE : formatCount(value);
}
