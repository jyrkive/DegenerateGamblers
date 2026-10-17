import { join } from "node:path";
import { DEFAULT_LAUNCH_CONFIG } from "../launcher/config.js";

// Everything under output/ is git-ignored. The log database holds the logs; decision frames stay files.
export const OUTPUT_DIR = DEFAULT_LAUNCH_CONFIG.outputDir;
export const LOGS_DB_PATH = join(OUTPUT_DIR, "logs.sqlite");
export const AGENT_RUNS_DIR = join(OUTPUT_DIR, "agent-runs");
// Where runs made before the log database kept their JSONL and game logs. Read by import-logs only.
export const LEGACY_RUNS_DIR = join(OUTPUT_DIR, "runs");
export const LEGACY_GAME_LOG_DIR = join(OUTPUT_DIR, "logs");
// The default folder of runs exported with `runs export`.
export const EXPORT_DIR = join(OUTPUT_DIR, "exports");
