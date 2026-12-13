import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { MemoryStore } from "../memory/store.js";
import { startMemoryServer, type MemoryServer } from "./memory-server.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WEB_ROOT = join(REPO_ROOT, "dist", "viewer-web");
const AGENT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export interface MemoryViewOptions {
  // Undefined takes viewer.port + 1 from config/agent.json, so it never clashes with a run's live viewer.
  port: number | undefined;
}

// Serves the memory browser for the database that config/agent.json names. No game and no model are used. Runs until
// Ctrl+C. Returns the exit code.
export async function runMemoryView(options: MemoryViewOptions): Promise<number> {
  let store: MemoryStore;
  let database: string;
  let port: number;
  try {
    const config = await loadAgentConfig(AGENT_CONFIG_PATH);
    database = resolve(REPO_ROOT, config.memory.database);
    port = options.port ?? config.viewer.port + 1;
    store = MemoryStore.open(database, { maxTextChars: config.memory.maxTextChars });
  } catch (error: unknown) {
    console.error(errorText(error));
    return 1;
  }
  let server: MemoryServer;
  try {
    server = await startMemoryServer({
      port,
      list: () => store.list(),
      links: () => store.links(),
      database,
      webRoot: WEB_ROOT,
    });
  } catch (error: unknown) {
    console.error(`${errorText(error)}; pass --port with a free port`);
    store.close();
    return 1;
  }
  console.log(`memory viewer: ${server.url} (${String(store.count())} memories in ${database})`);
  console.log("Ctrl+C to stop");
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", () => {
      resolveStop();
    });
  });
  await server.close();
  store.close();
  return 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
