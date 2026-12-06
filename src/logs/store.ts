import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { TurnRecord } from "../agent/loop.js";
import type { ChoiceKind } from "../choices/choices.js";
import { observationSchema, type Observation } from "../protocol/observation.js";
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
  // The split run this run carries on from (agent --continue), when it is a continuation.
  continues?: string | null;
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
  continues: string | null;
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
  // The split run this run continues, when it is a continuation.
  continues: string | null;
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

// One offered choice of one run: how often it was on offer, and how often it was taken. The name is the identity; the
// id is the bridge's stable id, empty when the run had no offers.
export interface ChoicePick {
  runId: string;
  kind: ChoiceKind;
  name: string;
  id: string;
  offered: boolean;
  taken: boolean;
  // The action that takes the choice. It is what the run's own counting matches the take against, and it is not
  // stored.
  actionId?: string;
}

// A choice pick as the database holds it.
export interface ChoicePickRow {
  kind: string;
  name: string;
  id: string;
  offered: number;
  taken: number;
}

// The events of a run that the choice scan reads: the observation that offered the choices, the answer that picked
// one, and the result of the act that took it.
export type ChoiceScanEvent =
  | { type: "observation"; seq: number; observation: Observation }
  | { type: "answer"; seq: number; actionId: string | null; invalid: string | null }
  | { type: "act_result"; seq: number; accepted: boolean };

// How often the model picked each deck itself (startingDeck mode model), counted from the accepted `deck:<id>` answers
// stored on 2026-10-22. Fixed: the model no longer picks the deck, so these never grow.
const MANUAL_DECK_PICKS: readonly (readonly [string, number])[] = [
  ["hearts", 23],
  ["hearts_signature", 9],
];

// The action id of a stored `setup` event, or null when the text is not one.
function setupActionId(text: string): string | null {
  try {
    const value = JSON.parse(text) as { actionId?: unknown } | null;
    return typeof value?.actionId === "string" ? value.actionId : null;
  } catch {
    return null;
  }
}

// A stored event of the scan's three kinds, or null when the row is not one of them.
function parseStoredEvent(text: string): ChoiceScanEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const event = value as Record<string, unknown>;
  const seq = typeof event.seq === "number" ? event.seq : null;
  if (seq === null) {
    return null;
  }
  switch (event.type) {
    case "observation": {
      const parsed = observationSchema.safeParse(event.observation);
      return parsed.success ? { type: "observation", seq, observation: parsed.data } : null;
    }
    case "answer": {
      const actionId = event.actionId;
      const invalid = event.invalid;
      return {
        type: "answer",
        seq,
        actionId: typeof actionId === "string" ? actionId : null,
        invalid: typeof invalid === "string" ? invalid : null,
      };
    }
    case "act_result": {
      return { type: "act_result", seq, accepted: event.accepted === true };
    }
    default:
      return null;
  }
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
  continues: string | null;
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
  continues: string | null;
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
    this.prepare("INSERT INTO runs (id, kind, started_at, model, frames_dir, continues) VALUES (?, ?, ?, ?, ?, ?)").run(
      run.id,
      run.kind,
      run.startedAt.toISOString(),
      run.model,
      run.framesDir,
      run.continues ?? null,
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
      "SELECT id, kind, started_at AS startedAt, ended_at AS endedAt, model, outcome, frames_dir AS framesDir, continues, config, summary, debug FROM runs WHERE id = ?",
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
      continues: row.continues,
      config: decodeBlob(row.config),
      summary: decodeBlob(row.summary),
      debug: decodeBlob(row.debug),
    };
  }

  // Every run, newest first.
  listRuns(): RunListItem[] {
    const rows = this.prepare(
      `SELECT r.id AS id, r.kind AS kind, r.started_at AS startedAt, r.outcome AS outcome, r.model AS model,
         r.continues AS continues,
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
      continues: row.continues,
      decisions: row.decisions,
    }));
  }

  // Whether some run continues the given run.
  hasContinuation(runId: string): boolean {
    return this.prepare("SELECT 1 FROM runs WHERE continues = ?").get(runId) !== undefined;
  }

  // The newest agent run that stopped at a split and that no run has continued yet, or null when there is none.
  latestOpenSplitRun(): { id: string } | null {
    const row = this.prepare(
      `SELECT r.id AS id FROM runs r
       WHERE r.kind = 'agent' AND r.outcome = 'split'
         AND NOT EXISTS (SELECT 1 FROM runs c WHERE c.continues = r.id)
       ORDER BY r.started_at DESC LIMIT 1`,
    ).get() as { id: string } | undefined;
    return row ?? null;
  }

  // The body of the split record a run wrote when it stopped at a split (the last one, when there are several), or null.
  readSplitRecord(runId: string): unknown {
    const row = this.prepare("SELECT body FROM records WHERE run_id = ? AND kind = 'split' ORDER BY n DESC LIMIT 1").get(
      runId,
    ) as { body: Uint8Array } | undefined;
    return row === undefined ? null : decompressJson(row.body);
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

  // The ids of the game logs a run opened, oldest first.
  gameLogIds(runId: string): string[] {
    const rows = this.prepare("SELECT id FROM game_logs WHERE run_id = ? ORDER BY started_at, id").all(runId) as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }

  private appendGameChunk(logId: string, stream: GameLogStream | "merged", text: string, at: number): void {
    this.prepare(
      "INSERT INTO game_log_chunks (log_id, n, t, stream, text) SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ? FROM game_log_chunks WHERE log_id = ?",
    ).run(logId, at, stream, this.scrub(text), logId);
  }

  // The choice picks of every run, as `kind name id offered taken`. Each row is one run's count of one choice.
  readChoicePicks(): ChoicePickRow[] {
    const rows = this.prepare(
      `SELECT kind AS kind, name AS name, id AS id, offered AS offered, taken AS taken
         FROM choice_picks ORDER BY kind, name`,
    ).all() as unknown as ChoicePickRow[];
    return rows;
  }

  // The ids of the agent runs, oldest first. A continuation is not listed: it is the same game as the run it continues.
  listAgentRuns(): { id: string }[] {
    return this.prepare("SELECT id FROM runs WHERE kind = 'agent' AND continues IS NULL ORDER BY started_at").all() as {
      id: string;
    }[];
  }

  // How many times each starting deck was taken in agent runs, by deck id. A deck counts once per `setup` event that took
  // `deck:<id>` (startingDeck modes harness and weighted), plus MANUAL_DECK_PICKS: the decks the model chose itself in
  // the runs before the harness chose them, which left no `setup` event.
  readDeckCounts(): Map<string, number> {
    const rows = this.prepare(
      "SELECT e.body AS body FROM events e JOIN runs r ON r.id = e.run_id WHERE e.type = 'setup' AND r.kind = 'agent'",
    ).all() as { body: Uint8Array }[];
    const counts = new Map<string, number>(MANUAL_DECK_PICKS);
    for (const row of rows) {
      const actionId = setupActionId(decompressText(row.body));
      if (actionId?.startsWith("deck:") === true) {
        const deckId = actionId.slice("deck:".length);
        counts.set(deckId, (counts.get(deckId) ?? 0) + 1);
      }
    }
    return counts;
  }

  // Whether a run's choices have already been counted.
  hasScannedChoices(runId: string): boolean {
    return this.prepare("SELECT 1 FROM choice_scans WHERE run_id = ?").get(runId) !== undefined;
  }

  // The events of a run that the choice scan needs: the observations, the answers and the act results, in order.
  readRunChoiceEvents(runId: string): ChoiceScanEvent[] {
    const rows = this.prepare(
      "SELECT type, body FROM events WHERE run_id = ? AND type IN ('observation', 'answer', 'act_result') ORDER BY n",
    ).all(runId) as { type: string; body: Uint8Array }[];
    const events: ChoiceScanEvent[] = [];
    for (const row of rows) {
      const event = parseStoredEvent(decompressText(row.body));
      if (event !== null) {
        events.push(event);
      }
    }
    return events;
  }

  // Replaces the choice picks of the runs that are not counted yet. The rows of one run are written in a transaction,
  // so a run is never half counted.
  //
  // The picks of a run are added up per choice, because the same choice can come up more than once in a run (the
  // Lucky Charm screen is on every floor). The row of a run is replaced, so writing a run's picks twice counts it
  // once.
  writeChoicePicks(runIds: readonly string[], picks: readonly ChoicePick[]): void {
    if (runIds.length === 0) {
      return;
    }
    const totals = new Map<string, { runId: string; kind: string; name: string; id: string; offered: number; taken: number }>();
    for (const pick of picks) {
      const key = `${pick.runId} ${pick.kind} ${pick.name}`;
      const total = totals.get(key);
      if (total === undefined) {
        totals.set(key, {
          runId: pick.runId,
          kind: pick.kind,
          name: pick.name,
          id: pick.id,
          offered: pick.offered ? 1 : 0,
          taken: pick.taken ? 1 : 0,
        });
        continue;
      }
      if (pick.offered) {
        total.offered += 1;
      }
      if (pick.taken) {
        total.taken += 1;
      }
      // A later pick may know the id of a choice an earlier one did not.
      if (total.id === "" && pick.id !== "") {
        total.id = pick.id;
      }
    }
    this.transaction(() => {
      const insert = this.prepare(
        "INSERT OR REPLACE INTO choice_picks (run_id, kind, name, id, offered, taken) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const total of totals.values()) {
        insert.run(total.runId, total.kind, total.name, total.id, total.offered, total.taken);
      }
      const scan = this.prepare("INSERT OR IGNORE INTO choice_scans (run_id) VALUES (?)");
      for (const runId of runIds) {
        scan.run(runId);
      }
    });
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
