// Pure helpers for the relics the viewer lists. They have no DOM or Node dependencies, so the tests run them directly.

// The game holds the difficulty chip as a relic, with ids "100" to "104" (e.g. "Play It Safe"). It is not a relic the
// player picked, so the Deck & Relics pane leaves it out. The observation still lists it in run.relics.
const DIFFICULTY_CHIP_FIRST_ID = 100;
const DIFFICULTY_CHIP_LAST_ID = 104;

// True for the difficulty chip: a relic id that is an integer from 100 to 104 inclusive.
export function isDifficultyChip(relicId: string): boolean {
  if (!/^\d+$/.test(relicId)) {
    return false;
  }
  const id = Number(relicId);
  return id >= DIFFICULTY_CHIP_FIRST_ID && id <= DIFFICULTY_CHIP_LAST_ID;
}
