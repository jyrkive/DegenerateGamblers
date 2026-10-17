// Ids of the logged runs and game logs. The stamp is the UTC start time with the colons replaced, which is how the
// old log file names were built, so imported files keep their ids.

export function timeStamp(at: Date): string {
  return at.toISOString().replace(/:/g, "-");
}

// The id of a smoke or event-test run: smoke-<stamp> or event-test-<stamp>.
export function labelledRunId(label: "smoke" | "event-test", at: Date): string {
  return `${label}-${timeStamp(at)}`;
}

export function gameLogId(at: Date): string {
  return `game-${timeStamp(at)}`;
}
