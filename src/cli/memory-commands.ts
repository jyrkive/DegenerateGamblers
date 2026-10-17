import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { conditionKey } from "../memory/conditions.js";
import { MemoryStore } from "../memory/store.js";
import type { CliCommand } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AGENT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export type MemoryCommand = Extract<CliCommand, { kind: "memory-list" | "memory-clear" }>;

// Lists or clears the memory database that config/agent.json names. Returns the exit code.
export async function runMemoryCommand(command: MemoryCommand): Promise<number> {
  const config = await loadAgentConfig(AGENT_CONFIG_PATH);
  const path = resolve(REPO_ROOT, config.memory.database);
  const store = MemoryStore.open(path, { maxTextChars: config.memory.maxTextChars });
  try {
    if (command.kind === "memory-clear") {
      console.log(`cleared ${String(store.clear())} memories from ${path}`);
      return 0;
    }
    const memories = store.list();
    if (memories.length === 0) {
      console.log(`no memories in ${path}`);
      return 0;
    }
    for (const memory of memories) {
      const conditions = memory.conditions.length === 0 ? "loaded by hand" : memory.conditions.map(conditionKey).join(", ");
      const author = memory.authorModel ?? "hand";
      console.log(`${memory.path}: ${memory.title} [${conditions}] updated ${memory.updatedAt} by ${author}`);
    }
    return 0;
  } finally {
    store.close();
  }
}
