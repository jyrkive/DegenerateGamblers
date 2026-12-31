import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { AGENT_RUNS_DIR, LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";
import { readRunEvents } from "./replay.js";
import { ViewerHub } from "./hub.js";
import { startViewerServer, type ViewerServer } from "./server.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WEB_ROOT = join(REPO_ROOT, "dist", "viewer-web");
const DEFAULT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export interface ViewOptions {
  // The run's id in the log database (its folder name for an agent run). A path to the folder is accepted too: its
  // last part is the id.
  run: string;
  // Undefined takes viewer.port from config/agent.json.
  port: number | undefined;
}

// Serves the viewer page for a stored run, from its events and saved frames. No game and no model are used. Runs until
// Ctrl+C. Returns the exit code.
export async function runView(options: ViewOptions): Promise<number> {
  const runId = options.run.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? options.run;
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    return await serveRun(store, runId, options.port);
  } finally {
    store.close();
  }
}

async function serveRun(store: LogStore, runId: string, portOption: number | undefined): Promise<number> {
  const run = store.readRun(runId);
  if (run === null) {
    console.error(`no run ${runId} in ${LOGS_DB_PATH}; list the stored runs with: npm run cli -- runs list`);
    return 1;
  }
  const log = readRunEvents(store, runId);
  if (log.events.length === 0) {
    console.error(`run ${runId} has no events to replay`);
    return 1;
  }
  let port = portOption;
  // The speech volume is a viewer preference, not run data: replay takes it from the current config, never
  // the run's stored config. A config that fails to load only costs the preference when a port was passed.
  let speechVolume: number | undefined;
  try {
    const config = await loadAgentConfig(DEFAULT_CONFIG_PATH);
    port ??= config.viewer.port;
    speechVolume = config.speech.volume;
  } catch (error: unknown) {
    if (port === undefined) {
      console.error(errorText(error));
      return 1;
    }
  }

  // The frames are saved beside the run's folder, and the hub reads them from there.
  const hub = new ViewerHub("replay");
  hub.beginRun(run.framesDir === null ? join(AGENT_RUNS_DIR, runId) : dirname(run.framesDir));
  for (const event of log.events) {
    hub.publish(event);
  }
  let server: ViewerServer;
  try {
    server = await startViewerServer({ port, hub, webRoot: WEB_ROOT, ...(speechVolume === undefined ? {} : { speechVolume }) });
  } catch (error: unknown) {
    console.error(`${errorText(error)}; pass --port with a free port`);
    return 1;
  }
  console.log(`viewer: ${server.url} (replay of run ${runId}, ${String(log.events.length)} events)`);
  if (log.skipped > 0) {
    console.log(`warning: ${String(log.skipped)} stored event row(s) were not events and were skipped`);
  }
  console.log("Ctrl+C to stop");
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", () => {
      resolveStop();
    });
  });
  await server.close();
  return 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
