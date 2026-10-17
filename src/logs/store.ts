import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { TurnRecord } from "../agent/loop.js";
import { compressText, decompressJson, decompressText, stringifyJson } from "../db/compress.js";
import { openDatabase, withTransaction } from "../db/database.js";
import type { GameLogStream, GameLogWriter } from "../launcher/game-log.js";
import type { ViewerEvent } from "../viewer/events.js";
import { gameLogId } from "./ids.js";
import { LOG_MIGRATIONS } from "./schema.js";

export type RunKind = "agent" | "smoke" | "event-test";

const REDACTED = "[redacted]";

export interface NewRun {
  id: string;
  kind: RunKind;
  startedAt: Date;
  model: string | null;
  framesDir: string | null;
}

// A run as stored. The JSON payloads are decoded; null when the run has none.
export interface RunRecord {
  id: string;
  kind: RunKind;
  startedAt: string;
  endedAt: string | null;
  model: string | null;
  outcome: string | null;
  framesDir: string | null;
  config: unknown;
  summary: unknown;
  debug: unknown;
}

export interface RunListItem {
  id: string;
  kind: RunKind;
  startedAt: string;
  outcome: string | null;
  model: string | null;
  // Decisions of an agent run (its observation events); the actions taken by a smoke or event-test run.
  decisions: number;
}

export interface GameLogRecord {
  id: string;
  runId: string | null;
  startedAt: string;
  exitCode: number | null;
}

export interface GameLogImport {
  id: string;
  startedAt: Date;
  text: string;
  // Unix milliseconds for the imported text's chunk.
  at: number;
}

// Rows as the queries alias their columns (see the SELECT statements below).
interface RunRow {
  id: string;
  kind: string;
  startedAt: string;
  endedAt: string | null;
  model: string | null;
  outcome: string | null;
  framesDir: string | null;
  config: Uint8Array | null;
  summary: Uint8Array | null;
  debug: Uint8Array | null;
}

interface ListRow {
  id: string;
  kind: string;
  startedAt: string;
  outcome: string | null;
  model: string | null;
  decisions: number;
}

interface GameLogRow {
  id: string;
  runId: string | null;
  startedAt: string;
  exitCode: number | null;
}

// The log database. Every payload passes through scrub() before it is stored, so no configured secret is ever written.
// Writes are synchronous (node:sqlite); callers that need promises wrap them (see RunArtifacts).
export class LogStore {
  private readonly statements = new Map<string, StatementSync>();

  private constructor(
    readonly db: DatabaseSync,
    private readonly secrets: readonly string[],
  ) {}

  // Opens the log database at path, creating it (and its folder) when missing. Empty secrets are ignored.
  static open(path: string, secrets: readonly string[]): LogStore {
    return new LogStore(
      openDatabase(path, LOG_MIGRATIONS),
      secrets.filter((secret) => secret !== ""),
    );
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  transaction<T>(action: () => T): T {
    return withTransaction(this.db, action);
  }

  createRun(run: NewRun): void {
    this.prepare("INSERT INTO runs (id, kind, started_at, model, frames_dir) VALUES (?, ?, ?, ?, ?)").run(
      run.id,
      run.kind,
      run.startedAt.toISOString(),
      run.model,
      run.framesDir,
    );
  }

  endRun(runId: string, endedAt: Date, outcome: string | null): void {
    this.prepare("UPDATE runs SET ended_at = ?, outcome = COALESCE(?, outcome) WHERE id = ?").run(
      endedAt.toISOString(),
      outcome,
      runId,
    );
  }

  writeConfig(runId: string, data: unknown): void {
    this.prepare("UPDATE runs SET config = ? WHERE id = ?").run(this.pack(data), runId);
  }

  // The summary of a finished agent run. Its outcome and endedAt fields also set the run's columns.
  writeSummary(runId: string, data: unknown): void {
    this.prepare("UPDATE runs SET summary = ?, outcome = COALESCE(?, outcome), ended_at = COALESCE(?, ended_at) WHERE id = ?").run(
      this.pack(data),
      stringField(data, "outcome"),
      stringField(data, "endedAt"),
      runId,
    );
  }

  // The debug dump of an abnormal stop. It is kept with the run and never shown to the agent.
  writeDebug(runId: string, data: unknown): void {
    this.prepare("UPDATE runs SET debug = ? WHERE id = ?").run(this.pack(data), runId);
  }

  appendTurn(runId: string, record: TurnRecord): void {
    const usage = record.usage;
    this.prepare(
      `INSERT INTO turns (run_id, n, kind, seq, phase, attempt, chosen_action_id, prompt_tokens, cached_tokens,
         completion_tokens, cost_usd, latency_ms, record)
       SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM turns WHERE run_id = ?`,
    ).run(
      runId,
      scalar(record.kind),
      scalar(record.seq),
      scalar(record.phase),
      scalar(record.attempt),
      scalar(record.chosenActionId),
      scalar(usage?.promptTokens),
      scalar(usage?.cachedTokens),
      scalar(usage?.completionTokens),
      scalar(usage?.costUsd),
      scalar(record.latencyMs),
      this.pack(record),
      runId,
    );
  }

  appendEvent(runId: string, event: ViewerEvent): void {
    this.prepare(
      "INSERT INTO events (run_id, n, t, type, seq, body) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ?, ? FROM events WHERE run_id = ?",
    ).run(runId, scalar(event.t), scalar(event.type), "seq" in event ? scalar(event.seq) : null, this.pack(event), runId);
  }

  // One line of a smoke or event-test run. The kind column is the entry's kind field, or "unknown".
  appendRecord(runId: string, entry: unknown): void {
    this.prepare(
      "INSERT INTO records (run_id, n, kind, body) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ? FROM records WHERE run_id = ?",
    ).run(runId, recordKind(entry), this.pack(entry), runId);
  }

  // Opens the log of a game process that starts now. The writer appends its chunks as they arrive and records the
  // exit code when finished. Writes after the store is closed are dropped (the game can exit after shutdown began).
  openGameLog(runId: string | null, startedAt: Date): GameLogWriter {
    const id = gameLogId(startedAt);
    this.prepare("INSERT INTO game_logs (id, run_id, started_at, exit_code) VALUES (?, ?, ?, NULL)").run(
      id,
      runId,
      startedAt.toISOString(),
    );
    return {
      id,
      append: (stream: GameLogStream, text: string): void => {
        if (this.db.isOpen) {
          this.appendGameChunk(id, stream, text, Date.now());
        }
      },
      finish: (exitCode: number | null): void => {
        if (this.db.isOpen) {
          this.prepare("UPDATE game_logs SET exit_code = ? WHERE id = ?").run(exitCode, id);
        }
      },
    };
  }

  // A game log imported from a file written before the database: one chunk holding the whole text.
  importGameLog(log: GameLogImport): void {
    this.prepare("INSERT INTO game_logs (id, run_id, started_at, exit_code) VALUES (?, NULL, ?, NULL)").run(
      log.id,
      log.startedAt.toISOString(),
    );
    if (log.text !== "") {
      this.appendGameChunk(log.id, "merged", log.text, log.at);
    }
  }

  hasRun(runId: string): boolean {
    return this.prepare("SELECT 1 FROM runs WHERE id = ?").get(runId) !== undefined;
  }

  hasGameLog(logId: string): boolean {
    return this.prepare("SELECT 1 FROM game_logs WHERE id = ?").get(logId) !== undefined;
  }

  readRun(runId: string): RunRecord | null {
    const row = this.prepare(
      "SELECT id, kind, started_at AS startedAt, ended_at AS endedAt, model, outcome, frames_dir AS framesDir, config, summary, debug FROM runs WHERE id = ?",
    ).get(runId) as RunRow | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      id: row.id,
      kind: row.kind as RunKind,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      model: row.model,
      outcome: row.outcome,
      framesDir: row.framesDir,
      config: decodeBlob(row.config),
      summary: decodeBlob(row.summary),
      debug: decodeBlob(row.debug),
    };
  }

  // Every run, newest first.
  listRuns(): RunListItem[] {
    const rows = this.prepare(
      `SELECT r.id AS id, r.kind AS kind, r.started_at AS startedAt, r.outcome AS outcome, r.model AS model,
         CASE WHEN r.kind = 'agent'
           THEN (SELECT COUNT(*) FROM events e WHERE e.run_id = r.id AND e.type = 'observation')
           ELSE (SELECT COUNT(*) FROM records c WHERE c.run_id = r.id AND c.kind = 'action')
         END AS decisions
       FROM runs r ORDER BY r.started_at DESC`,
    ).all() as unknown as ListRow[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as RunKind,
      startedAt: row.startedAt,
      outcome: row.outcome,
      model: row.model,
      decisions: row.decisions,
    }));
  }

  // The JSON text of each event of a run, in order, exactly as stored (scrubbed).
  readEventLines(runId: string): string[] {
    return this.readBodies("SELECT body FROM events WHERE run_id = ? ORDER BY n", runId);
  }

  readTurnLines(runId: string): string[] {
    return this.readBodies("SELECT record AS body FROM turns WHERE run_id = ? ORDER BY n", runId);
  }

  readRecordLines(runId: string): string[] {
    return this.readBodies("SELECT body FROM records WHERE run_id = ? ORDER BY n", runId);
  }

  readGameLog(logId: string): GameLogRecord | null {
    const row = this.prepare(
      "SELECT id, run_id AS runId, started_at AS startedAt, exit_code AS exitCode FROM game_logs WHERE id = ?",
    ).get(logId) as GameLogRow | undefined;
    if (row === undefined) {
      return null;
    }
    return row;
  }

  // The text of a game log: its chunks in order, concatenated.
  readGameLogText(logId: string): string {
    const rows = this.prepare("SELECT text FROM game_log_chunks WHERE log_id = ? ORDER BY n").all(logId) as {
      text: string;
    }[];
    return rows.map((row) => row.text).join("");
  }

  private appendGameChunk(logId: string, stream: GameLogStream | "merged", text: string, at: number): void {
    this.prepare(
      "INSERT INTO game_log_chunks (log_id, n, t, stream, text) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ? FROM game_log_chunks WHERE log_id = ?",
    ).run(logId, at, stream, this.scrub(text), logId);
  }

  private readBodies(sql: string, runId: string): string[] {
    const rows = this.prepare(sql).all(runId) as { body: Uint8Array }[];
    return rows.map((row) => decompressText(row.body));
  }

  // Statements are prepared once and reused.
  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private pack(value: unknown): Buffer {
    return compressText(this.scrub(stringifyJson(value)));
  }

  private scrub(text: string): string {
    let result = text;
    for (const secret of this.secrets) {
      result = result.split(secret).join(REDACTED);
    }
    return result;
  }
}

type Scalar = string | number | null;

// A value as a column takes it. A value of another type (a malformed imported field) becomes NULL instead of failing
// the write.
function scalar(value: unknown): Scalar {
  if (typeof value === "string" || typeof value === "number") {
    return value;
  }
  return null;
}

function decodeBlob(blob: Uint8Array | null): unknown {
  return blob === null ? null : decompressJson(blob);
}

function stringField(data: unknown, key: string): string | null {
  if (typeof data !== "object" || data === null || !(key in data)) {
    return null;
  }
  const value: unknown = (data as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function recordKind(entry: unknown): string {
  return stringField(entry, "kind") ?? "unknown";
}
