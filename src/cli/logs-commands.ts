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
// The agent configs that name an API key. Their keys are scrubbed from the legacy files as they are imported.
const AGENT_CONFIG_PATHS = [join(REPO_ROOT, "config", "agent.json"), join(REPO_ROOT, "config", "agent.openrouter.json")];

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
    console.log(table(["id", "kind", "started", "decisions", "outcome", "model"], runs.map(runRow)));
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
  const store = LogStore.open(LOGS_DB_PATH, await configuredSecrets());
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

// The API keys the agent configs name, read from the env file and the environment. A config that does not load adds
// no key.
async function configuredSecrets(): Promise<string[]> {
  const secrets: string[] = [];
  for (const path of AGENT_CONFIG_PATHS) {
    try {
      const config = await loadAgentConfig(path);
      loadEnvFileIfPresent(join(REPO_ROOT, config.envFile));
      const key = process.env[config.apiKeyEnv];
      if (key !== undefined && key !== "") {
        secrets.push(key);
      }
    } catch {
      // Nothing to scrub for a config that does not load.
    }
  }
  return secrets;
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
  return [run.id, run.kind, run.startedAt, String(run.decisions), run.outcome ?? "-", run.model ?? "-"];
}

function table(headers: readonly string[], rows: readonly string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const format = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [format(headers), ...rows.map(format)].join("\n");
}
