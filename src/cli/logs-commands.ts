import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentConfig } from "../agent/config.js";
import { loadEnvFileIfPresent } from "../agent/env.js";
import { exportRun } from "../logs/export.js";
import { importLogs, type ImportReport } from "../logs/import.js";
import { AGENT_RUNS_DIR, EXPORT_DIR, LEGACY_GAME_LOG_DIR, LEGACY_RUNS_DIR, LOGS_DB_PATH } from "../logs/paths.js";
import { LogStore, type RunListItem } from "../logs/store.js";
import type { CliCommand } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export type LogsCommand = Extract<CliCommand, { kind: "runs-list" | "runs-export" | "import-logs" }>;

// Runs a command that reads or imports the log database. Returns the exit code.
export async function runLogsCommand(command: LogsCommand): Promise<number> {
  switch (command.kind) {
    case "runs-list":
      return listRuns();
    case "runs-export":
      return exportToFolder(command.runId, command.outDir);
    case "import-logs":
      return importFromFolders();
  }
}

function listRuns(): number {
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    const runs = store.listRuns();
    if (runs.length === 0) {
      console.log(`no runs in ${LOGS_DB_PATH}`);
      return 0;
    }
    console.log(table(["id", "kind", "started", "decisions", "outcome", "model", "continues"], runs.map(runRow)));
    return 0;
  } finally {
    store.close();
  }
}

async function exportToFolder(runId: string, outDir: string | undefined): Promise<number> {
  const folder = outDir === undefined ? join(EXPORT_DIR, runId) : resolve(outDir);
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    if (!store.hasRun(runId)) {
      console.error(`no run ${runId} in ${LOGS_DB_PATH}; list the stored runs with: npm run cli -- runs list`);
      return 1;
    }
    const written = await exportRun(store, runId, folder);
    console.log(`exported run ${runId} to ${folder}: ${written.length === 0 ? "nothing to write" : written.join(", ")}`);
    return 0;
  } finally {
    store.close();
  }
}

async function importFromFolders(): Promise<number> {
  const store = LogStore.open(LOGS_DB_PATH, await configuredSecrets(join(REPO_ROOT, "config")));
  try {
    const report = await importLogs(store, {
      agentRunsDir: AGENT_RUNS_DIR,
      runsDir: LEGACY_RUNS_DIR,
      logsDir: LEGACY_GAME_LOG_DIR,
    });
    console.log(reportText(report, LOGS_DB_PATH));
    return 0;
  } finally {
    store.close();
  }
}

// The API keys the agent configs in configDir name, read from the env file and the environment. Every *.json file in
// the folder is tried as an agent config, so a config added later is covered without a change here. A file that is not
// an agent config, one whose key is not set, or one with a null apiKeyEnv (no key), adds no key.
export async function configuredSecrets(configDir: string): Promise<string[]> {
  const secrets: string[] = [];
  for (const path of await agentConfigPaths(configDir)) {
    try {
      const config = await loadAgentConfig(path);
      if (config.apiKeyEnv !== null) {
        loadEnvFileIfPresent(join(REPO_ROOT, config.envFile));
        const key = process.env[config.apiKeyEnv];
        if (key !== undefined && key !== "") {
          secrets.push(key);
        }
      }
    } catch {
      // Nothing to scrub for a config that does not load.
    }
  }
  return secrets;
}

// The *.json files of a folder, sorted so the order does not depend on the file system.
async function agentConfigPaths(configDir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(configDir, { withFileTypes: true });
  } catch {
    // No config folder: no keys.
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => join(configDir, entry.name))
    .sort();
}

function reportText(report: ImportReport, dbPath: string): string {
  return [
    `imported into ${dbPath}`,
    `  agent runs: ${String(report.agentRuns)}`,
    `  smoke and event-test runs: ${String(report.labelledRuns)}`,
    `  game logs: ${String(report.gameLogs)}`,
    `  already in the database (left as they are): ${String(report.alreadyStored)}`,
    `  invalid lines skipped: ${String(report.invalidLines)}`,
    ...report.notes.map((note) => `  note: ${note}`),
  ].join("\n");
}

function runRow(run: RunListItem): string[] {
  return [run.id, run.kind, run.startedAt, String(run.decisions), run.outcome ?? "-", run.model ?? "-", run.continues ?? "-"];
}

function table(headers: readonly string[], rows: readonly string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const format = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [format(headers), ...rows.map(format)].join("\n");
}
