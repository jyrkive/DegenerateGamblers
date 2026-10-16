import type { Observation, SideState } from "../protocol/observation.js";
import { formatCount } from "./format.js";

// The status strip's model: the place, then one row per side. It is built from the observation alone, so the page
// renders it as it is and the tests check it without a DOM. The text fields are already formatted.

export interface StatusRow {
  side: "you" | "foe";
  name: string;
  hp: number;
  maxHp: number;
  hpText: string;
  shield: string;
  advantage: string;
  score: string;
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
    rows.push(statusRow("you", "You", player, scoreText(player.score, player.maxScore)));
    const foe = encounter.opponentSide;
    const standsAt = encounter.opponent.standsAt;
    const stands = standsAt === null ? "" : ` · stands at ${formatCount(standsAt)}`;
    rows.push(statusRow("foe", encounter.opponent.name, foe, `${scoreText(foe.score, foe.maxScore)}${stands}`));
  } else if (run !== null) {
    // Outside an encounter the only side is the player's, and the run has no score.
    rows.push(
      statusRow("you", "You", { hp: run.hp, maxHp: run.maxHp, shield: 0, advantage: 0, chips: run.chips }, NO_VALUE),
    );
  }
  return {
    place,
    rows,
    showShield: rows.some((row) => row.shield !== NO_VALUE),
    showAdvantage: rows.some((row) => row.advantage !== NO_VALUE),
  };
}

function statusRow(side: StatusRow["side"], name: string, values: Numbers, score: string): StatusRow {
  return {
    side,
    name,
    hp: values.hp,
    maxHp: values.maxHp,
    hpText: `${formatCount(values.hp)}/${formatCount(values.maxHp)}`,
    shield: countOrDash(values.shield),
    advantage: countOrDash(values.advantage),
    score,
    chips: formatCount(values.chips),
  };
}

// A shrouded score (null) shows as "?" alone, since the game does not tell the player the number.
function scoreText(score: number | null, maxScore: number): string {
  return score === null ? "?" : `${formatCount(score)}/${formatCount(maxScore)}`;
}

function countOrDash(value: number): string {
  return value === 0 ? NO_VALUE : formatCount(value);
}
