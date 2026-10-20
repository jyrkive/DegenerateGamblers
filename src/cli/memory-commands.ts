import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { conditionKey } from "../memory/conditions.js";
import { MemoryStore } from "../memory/store.js";
import type { CliCommand } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AGENT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export type MemoryCommand = Extract<CliCommand, { kind: "memory-list" | "memory-clear" | "memory-delete" }>;

// Lists, deletes or clears the memory database that config/agent.json names. Returns the exit code.
export async function runMemoryCommand(command: MemoryCommand): Promise<number> {
  const config = await loadAgentConfig(AGENT_CONFIG_PATH);
  const path = resolve(REPO_ROOT, config.memory.database);
  const store = MemoryStore.open(path, { maxTextChars: config.memory.maxTextChars });
  try {
    if (command.kind === "memory-clear") {
      console.log(`cleared ${String(store.clear())} memories from ${path}`);
      return 0;
    }
    if (command.kind === "memory-delete") {
      return deleteMemories(store, command.paths);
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

// Deletes the memories at the given paths. A memory the store refuses to delete (it has children) or does not
// know is reported and counted as a failure, so the exit code says whether every path is gone.
export function deleteMemories(store: MemoryStore, paths: readonly string[]): number {
  let failed = 0;
  for (const path of paths) {
    const outcome = store.apply({ op: "delete", path }, { runId: null, model: null });
    if (outcome.ok) {
      console.log(`deleted ${path}`);
    } else {
      failed += 1;
      console.error(`not deleted ${path}: ${outcome.error}`);
    }
  }
  console.log(`${String(store.count())} memories left in the store`);
  return failed === 0 ? 0 : 1;
}
