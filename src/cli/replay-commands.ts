import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatModel } from "../chat/types.js";
import type { AgentConfig } from "../agent/config.js";
import { loadEnvFileIfPresent } from "../agent/env.js";
import { backendLabel, createModel } from "../agent/model.js";
import {
  buildRunStartMemoryPrompt,
  parseRunConfigRecord,
  parseTurnRecords,
  readReplaySystemPrompt,
  replayDecision,
  replayRefusal,
  systemPromptWithMemory,
  systemPromptWithoutMemory,
  type ReplayReport,
  type ReplayVariantReport,
  type RunStartMemoryPrompt,
} from "../agent/replay.js";
import { MemoryStore } from "../memory/store.js";
import { LOGS_DB_PATH, OUTPUT_DIR } from "../logs/paths.js";
import { LogStore } from "../logs/store.js";
import type { ReplayDecisionOptions } from "./args.js";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPLAY_DIR = join(OUTPUT_DIR, "replay");
// The exit code of a run that cannot be replayed at all, such as one the REPL player made.
const EXIT_USAGE = 2;

// Replays one recorded decision through the run's model, with no game and no bridge. Returns the exit code: 1 when the
// run, its config, the target or the key is missing, or when every model call failed. It returns 2 for a run that has
// script turns, which cannot be replayed.
export async function runReplayDecision(options: ReplayDecisionOptions): Promise<number> {
  const store = LogStore.open(LOGS_DB_PATH, []);
  try {
    return await replayStoredRun(store, options);
  } catch (error: unknown) {
    console.error(errorMessage(error));
    return 1;
  } finally {
    store.close();
  }
}

async function replayStoredRun(store: LogStore, options: ReplayDecisionOptions): Promise<number> {
  const run = store.readRun(options.runId);
  if (run === null) {
    console.error(`no run ${options.runId} in ${LOGS_DB_PATH}; list the stored runs with: npm run cli -- runs list`);
    return 1;
  }
  const stored = parseRunConfigRecord(run.config);
  const config = stored.config;
  const records = parseTurnRecords(store.readTurnLines(options.runId));
  const refusal = replayRefusal(records);
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_USAGE;
  }
  const promptFiles = await readReplaySystemPrompt(config, stored.promptFiles, REPO_ROOT);
  const systemPrompt = options.withMemory
    ? systemPromptWithMemory(promptFiles, readRunStartMemoryPrompt(config, run.startedAt), run.startedAt, stored.memoryCount)
    : systemPromptWithoutMemory(promptFiles, stored.memoryCount);

  let model: ChatModel | null = null;
  if (!options.dryRun) {
    // A null apiKeyEnv means no key (the local Strata server), so the model is built with "".
    let key = "";
    if (config.apiKeyEnv !== null) {
      loadEnvFileIfPresent(join(REPO_ROOT, config.envFile));
      const value = process.env[config.apiKeyEnv];
      if (value === undefined || value === "") {
        console.error(
          `the environment variable ${config.apiKeyEnv} is not set; put your ${backendLabel(config.backend)} API key in it ` +
            "(the key is never written to disk)",
        );
        return 1;
      }
      key = value;
    }
    model = createModel(config, key);
  }

  const output = await replayDecision({
    runId: options.runId,
    seq: options.seq,
    records,
    config,
    systemPrompt,
    variants: options.variants,
    repeat: options.repeat,
    dryRun: options.dryRun,
    savePrompts: options.savePrompts,
    model,
  });
  const outPath =
    options.outPath === undefined
      ? join(REPLAY_DIR, `${options.runId}-seq${String(options.seq)}.json`)
      : resolve(options.outPath);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(output.report, null, 2)}\n`);
  printReport(output.report, outPath);
  if (!options.dryRun && output.attemptedCalls > 0 && output.failedCalls === output.attemptedCalls) {
    console.error(`every model call failed (${String(output.failedCalls)} of ${String(output.attemptedCalls)}); see the report`);
    return 1;
  }
  return 0;
}

// The memory part of the system prompt as the run had it at its start: the store's memories created at or before
// run.startedAt. Only list() is called; a missing database is an error rather than a file this command creates.
function readRunStartMemoryPrompt(config: AgentConfig, startedAt: string): RunStartMemoryPrompt {
  if (!config.memory.enabled) {
    throw new Error("the run had memory off; --with-memory needs a run whose config had memory.enabled true");
  }
  const database = resolve(REPO_ROOT, config.memory.database);
  if (!existsSync(database)) {
    throw new Error(`the run's memory database ${database} is missing; --with-memory does not create it`);
  }
  const memory = MemoryStore.open(database, { maxTextChars: config.memory.maxTextChars });
  try {
    return buildRunStartMemoryPrompt(memory.list(), memory.links(), startedAt);
  } finally {
    memory.close();
  }
}

function printReport(report: ReplayReport, outPath: string): void {
  const memory = report.systemPrompt.memory;
  console.log(
    `replay-decision: run ${report.runId}, seq ${String(report.seq)} (${report.target.kind}, ${report.target.phase}, ` +
      `turn ${String(report.target.turnNumber)})`,
  );
  console.log(`model: ${report.backend}/${report.model}; stream ${String(report.stream)}`);
  console.log(`recorded action: ${report.recordedActionId ?? "-"}`);
  console.log(
    `prompt files: ${report.systemPrompt.promptFiles
      .map((file) => `${file.path} ${file.match ? "match" : "MISMATCH"}`)
      .join(", ")}`,
  );
  console.log(
    `system prompt: ${String(report.systemPrompt.promptFileCharacters)} characters without memory` +
      (memory.included ? `, ${String(report.systemPrompt.characters)} with it` : ""),
  );
  console.log(`offered actions: ${report.offeredActions.map((action) => action.id).join(", ")}`);
  if (memory.included) {
    const recorded = memory.recordedCount === null ? "-" : String(memory.recordedCount);
    console.log(
      `memory: run-start snapshot at ${memory.snapshot}: ${String(memory.count)} memories ` +
        `(${String(memory.always)} always), recorded ${recorded}`,
    );
  } else {
    console.log("memory: not included");
  }
  console.log(`memory note: ${report.systemPrompt.memoryNote}`);
  if (memory.warning !== null) {
    console.log(`warning: ${memory.warning}`);
  }
  console.log("");
  console.log(
    table(
      ["variant", "messages", "characters", "est. tokens", "history", "result"],
      report.variants.map((variant) => [
        variant.name,
        String(variant.messageCount),
        String(variant.characterCount),
        String(variant.estimatedPromptTokens),
        historyCell(variant),
        resultCell(variant),
      ]),
    ),
  );
  for (const variant of report.variants) {
    if (variant.warning !== null) {
      console.log(`warning: ${variant.warning}`);
    }
  }
  console.log(`\nreport: ${outPath}`);
}

// The full variant's message count against the target request's historyLength, which counts the system message.
function historyCell(variant: ReplayVariantReport): string {
  if (variant.targetHistoryLength === null) {
    return "-";
  }
  const status = variant.historyLengthMatches === true ? "ok" : "MISMATCH";
  return `${String(variant.messageCount)}/${String(variant.targetHistoryLength)} ${status}`;
}

function resultCell(variant: ReplayVariantReport): string {
  if (variant.repeats.length === 0) {
    return "dry run";
  }
  return variant.repeats
    .map((repeat) => {
      if (repeat.modelError !== null) {
        return `error: ${clip(repeat.modelError)}`;
      }
      if (repeat.parseError !== null) {
        return `invalid: ${clip(repeat.parseError)}`;
      }
      const action = repeat.actionId ?? "no action";
      return repeat.matchesRecorded ? `${action} match` : `${action} no match`;
    })
    .join("; ");
}

function clip(text: string, max = 48): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function table(headers: readonly string[], rows: readonly string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const format = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [format(headers), ...rows.map(format)].join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
