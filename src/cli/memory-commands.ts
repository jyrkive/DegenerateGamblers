import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { conditionKey } from "../memory/conditions.js";
import { MemoryStore } from "../memory/store.js";
import type { CliCommand } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const AGENT_CONFIG_PATH = join(REPO_ROOT, "config", "agent.json");

export type MemoryCommand = Extract<CliCommand, { kind: "memory-list" | "memory-clear" | "memory-delete" | "memory-link" }>;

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
    if (command.kind === "memory-link") {
      return linkMemory(store, command.path, command.target);
    }
    const memories = store.list();
    const links = store.links();
    if (memories.length === 0 && links.length === 0) {
      console.log(`no memories in ${path}`);
      return 0;
    }
    // Memories and links in path order, so a link sits among the memories it is filed under.
    const lines = [
      ...memories.map((memory) => ({
        path: memory.path,
        line: `${memory.path}: ${memory.title} [${memory.conditions.length === 0 ? "loaded by hand" : memory.conditions.map(conditionKey).join(", ")}] updated ${memory.updatedAt} by ${memory.authorModel ?? "hand"}`,
      })),
      ...links.map((link) => ({ path: link.path, line: `${link.path} -> ${link.target}: ${link.title}` })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
    for (const entry of lines) {
      console.log(entry.line);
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
      const unlinked = outcome.unlinked === undefined ? "" : `; links removed with it: ${outcome.unlinked.join(", ")}`;
      console.log(`deleted ${outcome.path}${unlinked}`);
    } else {
      failed += 1;
      console.error(`not deleted ${path}: ${outcome.error}`);
    }
  }
  console.log(`${String(store.count())} memories left in the store`);
  return failed === 0 ? 0 : 1;
}

// Links the path to the memory at the target. The parents the store had to create are printed after the link.
// Returns the exit code: a refusal goes to stderr and fails the command.
export function linkMemory(store: MemoryStore, path: string, target: string): number {
  const outcome = store.apply({ op: "link", path, target }, { runId: null, model: null });
  if (!outcome.ok) {
    console.error(`not linked ${path}: ${outcome.error}`);
    return 1;
  }
  console.log(`linked ${outcome.path} -> ${outcome.target ?? target}`);
  if (outcome.created !== undefined) {
    console.log(`created parents: ${outcome.created.join(", ")}`);
  }
  return 0;
}
