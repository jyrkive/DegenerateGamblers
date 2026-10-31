import { LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";
import { formatPerfReport, parsePerfLines } from "./perf.js";

// Prints the perf report of a run: the HARNESS_PERF lines of its game logs, in the order the logs were opened.
// Returns the exit code.
export function runPerfCommand(runId: string): number {
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    if (!store.hasRun(runId)) {
      console.error(`no run ${runId} in ${LOGS_DB_PATH}; list the stored runs with: npm run cli -- runs list`);
      return 1;
    }
    const logIds = store.gameLogIds(runId);
    if (logIds.length === 0) {
      console.log(`run ${runId} has no game log`);
      return 0;
    }
    const text = logIds.map((logId) => store.readGameLogText(logId)).join("\n");
    console.log(formatPerfReport(parsePerfLines(text)));
    return 0;
  } finally {
    store.close();
  }
}
