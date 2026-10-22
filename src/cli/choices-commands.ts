import { historyFromRows, scanChoiceHistory } from "../choices/history.js";
import { CHOICE_NAMES } from "../choices/choices.js";
import { LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";

// Lists how often each offered choice has been taken in past runs. The runs that have not been counted yet are
// counted first, so the list is up to date. Returns the exit code.
export function runChoicesCommand(): number {
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    const scan = scanChoiceHistory(store);
    store.writeChoicePicks(scan.runIds, scan.picks);
    const history = historyFromRows(store.readChoicePicks(), store.listAgentRuns().length);
    if (history.runs === 0) {
      console.log(`no agent runs in ${LOGS_DB_PATH}`);
      return 0;
    }
    console.log(`choice history over ${String(history.runs)} runs:`);
    for (const kind of ["floor", "chip", "charm"] as const) {
      const byName = history.stats.get(kind);
      if (byName === undefined || byName.size === 0) {
        continue;
      }
      console.log("");
      console.log(`${CHOICE_NAMES[kind]}s:`);
      const rows = [...byName.values()].sort((a, b) => b.taken - a.taken || b.offered - a.offered || a.name.localeCompare(b.name));
      for (const row of rows) {
        const id = row.id === "" ? "" : ` (${row.id})`;
        console.log(`  ${row.name}${id}: offered ${String(row.offered)}, taken ${String(row.taken)}`);
      }
    }
    return 0;
  } finally {
    store.close();
  }
}
