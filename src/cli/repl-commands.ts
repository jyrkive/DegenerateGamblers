import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig, DEFAULT_REPL_CONFIG, type ReplConfig } from "../agent/config.js";
import { EnvStore } from "../repl/env-store.js";
import type { CliCommand } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export type ReplCommand = Extract<CliCommand, { kind: "repl-list" | "repl-show" | "repl-forget" | "repl-clear" }>;

// Lists, shows, forgets or clears the stored environment. Returns the exit code.
export async function runReplCommand(command: ReplCommand): Promise<number> {
  const settings = await replSettings(command);
  const path = resolve(REPO_ROOT, settings.database);
  const store = EnvStore.open(path, { maxEntryBytes: settings.envMaxEntryBytes, maxTotalBytes: settings.envMaxTotalBytes });
  try {
    switch (command.kind) {
      case "repl-clear":
        console.log(`cleared ${String(store.clear())} stored names from ${path}`);
        return 0;
      case "repl-forget":
        if (store.forget(command.name)) {
          console.log(`forgot ${command.name}`);
          return 0;
        }
        console.error(`not forgotten: no stored name ${command.name} in ${path}`);
        return 1;
      case "repl-show": {
        const record = store.get(command.name);
        if (record === null) {
          console.error(`no stored name ${command.name} in ${path}`);
          return 1;
        }
        console.log(describe(record));
        console.log(record.source);
        return 0;
      }
      case "repl-list": {
        const entries = store.list();
        if (entries.length === 0) {
          console.log(`no stored names in ${path}`);
          return 0;
        }
        for (const entry of entries) {
          console.log(describe(entry));
        }
        return 0;
      }
    }
  } finally {
    store.close();
  }
}

// The repl block the command reads: the one in --config, or the defaults with --database (or the default file).
async function replSettings(command: ReplCommand): Promise<ReplConfig> {
  if (command.configPath !== undefined) {
    return (await loadAgentConfig(command.configPath)).repl;
  }
  return { ...DEFAULT_REPL_CONFIG, database: command.database ?? DEFAULT_REPL_CONFIG.database };
}

// One stored name as a line: its name, kind, size, whether it is broken, and when it was last written.
function describe(entry: { name: string; kind: string; bytes: number; broken: boolean; updatedAt: string }): string {
  const broken = entry.broken ? ", broken" : "";
  return `${entry.name}: ${entry.kind}, ${String(entry.bytes)} bytes${broken}, updated ${entry.updatedAt}`;
}
