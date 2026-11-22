import type { Observation } from "../protocol/index.js";

// The encounter an observation is in, as a key, or null when it is in none: the floor, the encounter count and the foe's room.
// The card statistics and the REPL session both key encounters this way, so the key lives here.
export function encounterKeyOf(observation: Observation): string | null {
  const { run, encounter } = observation;
  if (run === null || encounter === null) {
    return null;
  }
  return `${run.floor}:${String(run.encounterCount)}:${encounter.opponent.roomId}`;
}
