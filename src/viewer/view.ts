import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { readRunEvents } from "./replay.js";
import { ViewerHub } from "./hub.js";
import { startViewerServer, type ViewerServer } from "./server.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WEB_ROOT = join(REPO_ROOT, "dist", "viewer-web");
const DEFAULT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export interface ViewOptions {
  // The run folder (output/agent-runs/<run>) as given.
  runDir: string;
  // Undefined takes viewer.port from config/agent.json.
  port: number | undefined;
}

// Serves the viewer page for a finished run, from its events.jsonl and frames/. No game and no model are used. Runs
// until Ctrl+C. Returns the exit code.
export async function runView(options: ViewOptions): Promise<number> {
  const runDir = resolve(options.runDir);
  try {
    await access(join(runDir, "events.jsonl"));
  } catch {
    console.error(`${runDir} has no events.jsonl; give the folder of a run made by the agent command`);
    return 1;
  }
  const log = await readRunEvents(runDir);
  let port: number;
  try {
    port = options.port ?? (await loadAgentConfig(DEFAULT_CONFIG_PATH)).viewer.port;
  } catch (error: unknown) {
    console.error(errorText(error));
    return 1;
  }

  const hub = new ViewerHub("replay");
  hub.beginRun(runDir);
  for (const event of log.events) {
    hub.publish(event);
  }
  let server: ViewerServer;
  try {
    server = await startViewerServer({ port, hub, webRoot: WEB_ROOT });
  } catch (error: unknown) {
    console.error(`${errorText(error)}; pass --port with a free port`);
    return 1;
  }
  console.log(`viewer: ${server.url} (replay of ${runDir}, ${String(log.events.length)} events)`);
  if (log.skipped > 0) {
    console.log(`warning: ${String(log.skipped)} line(s) of events.jsonl were not events and were skipped`);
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
