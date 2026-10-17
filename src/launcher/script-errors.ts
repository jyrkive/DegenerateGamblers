// Godot writes a bridge script that fails to parse or load to the game log, and the bridge carries on without it.
// These are the log lines that say so. Pure: the caller reads the log.
const SCRIPT_ERROR_PREFIX = "SCRIPT ERROR:";
const LOAD_FAILURE_TEXT = "Failed to load script";
const SHOWN_LINES = 3;

// The log lines that report a script error, in log order. Empty when the log has none.
export function findScriptErrors(logText: string): string[] {
  return logText
    .split(/\r?\n/)
    .filter((line) => line.startsWith(SCRIPT_ERROR_PREFIX) || line.includes(LOAD_FAILURE_TEXT))
    .map((line) => line.trimEnd());
}

// The message for a launch that found script errors: the first lines, then how many more there are.
export function scriptErrorMessage(errors: readonly string[], logId: string): string {
  const shown = errors.slice(0, SHOWN_LINES).map((line) => `  ${line}`);
  const more = errors.length > SHOWN_LINES ? [`  ...and ${String(errors.length - SHOWN_LINES)} more`] : [];
  return [`the game loaded bridge scripts with errors (game log: ${logId}):`, ...shown, ...more].join("\n");
}
