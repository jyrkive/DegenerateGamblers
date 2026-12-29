import { z } from "zod";
import type { ChatMessage, ChatModel, ChatRequest, ChatUsage, ToolCall } from "../chat/types.js";
import { isAlwaysMemory } from "../memory/conditions.js";
import {
  MEMORY_OP_NAMES,
  type Memory,
  type MemoryLink,
  type MemoryOpLog,
  type MemoryOpOutcome,
  type MemoryOpParse,
} from "../memory/types.js";
import { legalActionSchema, type LegalAction, type Phase } from "../protocol/index.js";
import { readPromptFiles, type PromptFileHash } from "./artifacts.js";
import { estimatePromptTokens } from "../chat/tokens.js";
import {
  agentConfigSchema,
  DEFAULT_REPL_CONFIG,
  DISABLED_DIRECTION_CONFIG,
  DISABLED_SPEECH_CONFIG,
  DISABLED_SPLIT_CONFIG,
  type AgentConfig,
} from "./config.js";
import type { TurnRecord } from "./loop.js";
import { TURN_KINDS, type TurnKind } from "./outcome.js";
import { alwaysMemoriesSection, buildSystemPrompt, fillPromptPlaceholders, memoryIndexSection, resultSection } from "./prompt.js";
import {
  chooseActionTool,
  memoryResultSection,
  notExecutedResult,
  parseToolAnswer,
  TOOL_TIMEOUT_RESULT,
  viewCardsTool,
} from "./replay-legacy.js";

// The context variants replay-decision rebuilds (architecture.md is the source of truth for the loop's history shape).
export const REPLAY_VARIANTS = ["fresh", "summary", "full"] as const;
export type ReplayVariant = (typeof REPLAY_VARIANTS)[number];

const OBSERVATION_MARKER = "## Observation";
// The observation block of a move message: the fenced JSON that follows "## Observation" (see chat/stub.ts).
const OBSERVATION_FENCE = /```json\n([\s\S]*?)\n```/;

// The parts of a stored observation the replay reads: the decision's actions. Older records hold the whole observation
// and newer ones the model view, so the schema checks only these and passes the rest through.
const replayObservationSchema = z.looseObject({
  decision: z.looseObject({ prompt: z.string(), actions: z.array(legalActionSchema) }).nullable(),
});

// The observation as the replay reads it.
export interface ReplayObservation {
  decision: { actions: LegalAction[] } | null;
}
// The loop's parse error for an answer that was resent with the identical request; nothing is added to the history.
const EMPTY_ANSWER_ERROR = "the answer was empty.";

// Without --with-memory the replay carries no live memory state into the system prompt. The recorded post-summary
// message already holds the memory index the run saw, and fresh is deliberately the observation-only case.
export const REPLAY_MEMORY_NOTE =
  "the live memory index and always memories are not in the system prompt; the recorded summary and full messages " +
  "already carry the memory index, and fresh is deliberately observation-only";

export interface ReplayPromptFile {
  path: string;
  sha256: string;
  recordedSha256: string | null;
  match: boolean;
}

// The system prompt before the optional run-start memory part.
export interface ReplayPromptFiles {
  text: string;
  files: ReplayPromptFile[];
  allMatch: boolean;
}

// The memory part of the system prompt: a snapshot of the store as it was when the run started.
export type ReplaySystemPromptMemory =
  | {
      included: false;
      snapshot: null;
      count: null;
      always: null;
      recordedCount: number | null;
      characters: 0;
      warning: null;
    }
  | {
      included: true;
      // The run's startedAt: the snapshot keeps the memories created at or before it.
      snapshot: string;
      // The memories in the snapshot, and how many of them are always memories.
      count: number;
      always: number;
      // The count the run's config record wrote at run start; null when it recorded none.
      recordedCount: number | null;
      characters: number;
      warning: string | null;
    };

export interface ReplaySystemPrompt {
  text: string;
  files: ReplayPromptFile[];
  allMatch: boolean;
  // The prompt files' characters, without the memory part.
  promptFileCharacters: number;
  memory: ReplaySystemPromptMemory;
}

// The prompt files' system prompt: config order, with {maxTextChars} and {emotions} filled in. The current files' sha256
// values are compared with the ones the run recorded, so a changed prompt is visible.
export async function readReplaySystemPrompt(
  config: AgentConfig,
  recorded: readonly PromptFileHash[],
  baseDir: string,
): Promise<ReplayPromptFiles> {
  const prompts = await readPromptFiles(config.promptFiles, baseDir);
  const fillPlaceholders = (text: string): string => fillPromptPlaceholders(text, config.memory.maxTextChars);
  const recordedHashes = new Map(recorded.map((file) => [file.path, file.sha256]));
  const files = prompts.hashes.map((file): ReplayPromptFile => {
    const recordedSha256 = recordedHashes.get(file.path) ?? null;
    return { path: file.path, sha256: file.sha256, recordedSha256, match: recordedSha256 === file.sha256 };
  });
  return { text: buildSystemPrompt(prompts.texts.map(fillPlaceholders)), files, allMatch: files.every((file) => file.match) };
}

export interface RunStartMemoryPrompt {
  // The memoryIndexSection + alwaysMemoriesSection text, joined as runOnce joined them.
  text: string;
  // The memories created at or before the run's start, and how many of them are always memories.
  count: number;
  always: number;
}

// The memory part of the system prompt as runOnce built it at run start, from the store's current contents filtered
// to the memories that existed then. Timestamps are ISO strings, so the cutoff is a plain string comparison.
// A link counts from its own creation, and only when its target is in the snapshot.
export function buildRunStartMemoryPrompt(
  memories: readonly Memory[],
  links: readonly MemoryLink[],
  startedAt: string,
): RunStartMemoryPrompt {
  const snapshot = memories.filter((memory) => memory.createdAt <= startedAt);
  const snapshotPaths = new Set(snapshot.map((memory) => memory.path));
  const snapshotLinks = links.filter((link) => link.createdAt <= startedAt && snapshotPaths.has(link.target));
  const always = snapshot.filter((memory) => isAlwaysMemory(memory.conditions));
  return {
    text: [memoryIndexSection(snapshot, snapshotLinks), alwaysMemoriesSection(always)].join("\n\n"),
    count: snapshot.length,
    always: always.length,
  };
}

export function systemPromptWithoutMemory(base: ReplayPromptFiles, recordedCount: number | null): ReplaySystemPrompt {
  return {
    text: base.text,
    files: base.files,
    allMatch: base.allMatch,
    promptFileCharacters: base.text.length,
    memory: {
      included: false,
      snapshot: null,
      count: null,
      always: null,
      recordedCount,
      characters: 0,
      warning: null,
    },
  };
}

// The prompt files followed by the run-start memory part, as runOnce joined them. The filtered count is checked
// against the count the run's config record wrote at start.
export function systemPromptWithMemory(
  base: ReplayPromptFiles,
  memory: RunStartMemoryPrompt,
  snapshot: string,
  recordedCount: number | null,
): ReplaySystemPrompt {
  const warning =
    recordedCount !== null && recordedCount !== memory.count
      ? `the run's config recorded ${String(recordedCount)} memories at its start; the store now has ${String(memory.count)} created at or before it`
      : null;
  return {
    text: buildSystemPrompt([base.text, memory.text]),
    files: base.files,
    allMatch: base.allMatch,
    promptFileCharacters: base.text.length,
    memory: {
      included: true,
      snapshot,
      count: memory.count,
      always: memory.always,
      recordedCount,
      characters: memory.text.length,
      warning,
    },
  };
}

// The note the report gives for the memory part: the off case explains the omission, the on case names the snapshot
// and says that later notes are left out.
export function replayMemoryNote(memory: ReplaySystemPromptMemory): string {
  if (!memory.included) {
    return REPLAY_MEMORY_NOTE;
  }
  return (
    `the system prompt includes the memory index and always memories created at or before the run's start ` +
    `(${memory.snapshot}: ${String(memory.count)} memories, ${String(memory.always)} always); notes written during or ` +
    "after the run are left out, and fresh still carries only the target observation as its user message"
  );
}

const promptFileHashSchema = z.object({ path: z.string(), sha256: z.string() });
const runConfigRecordSchema = z.object({
  config: agentConfigSchema,
  promptFiles: z.array(promptFileHashSchema),
  memoryCount: z.number().int().nonnegative().nullable().optional(),
});

export interface StoredRunConfig {
  config: AgentConfig;
  promptFiles: PromptFileHash[];
  // The memories in the store when the run started, as the config record wrote it; null when it recorded none.
  memoryCount: number | null;
}

// The config keys older runs' stored configs carry and the schema no longer has: the removed JSON answer format's keys,
// and stopAfterFloor (a floor id, replaced by the count stopAfterFloors).
const REMOVED_CONFIG_KEYS: readonly string[] = ["answerFormat", "structuredOutput", "stopAfterFloor"];

// The config record the run wrote: the effective AgentConfig and the prompt file hashes. A run without one cannot be
// replayed; a record written by another version of the harness is refused with the schema's own message. A run that
// used the JSON answer format is refused by name, and the obsolete keys of other older runs are dropped first. A
// config from before the direction agent has no direction block and replays with the agent disabled; a direction block from
// before the memory auditor has no auditor settings and gets the disabled block's, and one from the memory reviewer's time
// keeps its prompt file list under the new name auditPromptFiles; one from before stopAfterFloors
// replays with no floor limit; one from before the per-role models gets null for each of their direction keys, and one
// from before the price table replays with an empty table, one from before the repetition guard gets null for it, and one
// from before the director's decisions section gets the disabled block's decisionLogChars, one from before the sleeve decisions
// section gets its sleeveLogChars, and one from before split runs gets the disabled split block.
export function parseRunConfigRecord(value: unknown): StoredRunConfig {
  const parsed = runConfigRecordSchema.safeParse(
    withSpeech(
      withDefaultRepl(
        withSplit(
          withRepetitionRetries(
            withPricing(
              withFloorLimit(withDirectionModels(withDirectionLogChars(withAuditSettings(withDisabledDirection(withoutRemovedConfigKeys(value)))))),
            ),
          ),
        ),
      ),
    ),
  );
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new Error(`the run's stored config cannot be replayed: ${issues}`);
  }
  return {
    config: parsed.data.config,
    promptFiles: parsed.data.promptFiles,
    memoryCount: parsed.data.memoryCount ?? null,
  };
}

// The record with the removed keys taken out of its config. Throws for a run that answered in JSON text, whose replay
// would need the removed answer path.
function withoutRemovedConfigKeys(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null) {
    return value;
  }
  if ("answerFormat" in config && config.answerFormat === "json") {
    throw new Error(
      "the run used the removed JSON answer format (answerFormat json), so it cannot be replayed; only tool-format runs can",
    );
  }
  const stored = Object.fromEntries(Object.entries(config).filter(([key]) => !REMOVED_CONFIG_KEYS.includes(key)));
  return { ...value, config: stored };
}

// The record with a disabled direction block added to its config when the config has none (a stored config from before
// the direction agent). A config that has the block is returned as it is.
function withDisabledDirection(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "direction" in config) {
    return value;
  }
  return { ...value, config: { ...config, direction: DISABLED_DIRECTION_CONFIG } };
}

// The keys of a direction block that the per-role models added (model, reasoningEffort, auditModel, auditReasoningEffort and
// searchModel). A block from before them takes null for each one it lacks, which is the player's model or effort.
const DIRECTION_MODEL_KEYS: readonly string[] = ["model", "reasoningEffort", "auditModel", "auditReasoningEffort", "searchModel"];

// The record with null for each per-role model key its direction block lacks (a block from before the per-role models). A
// key the block has is kept as it is.
function withDirectionModels(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || !("direction" in config)) {
    return value;
  }
  const { direction } = config;
  if (typeof direction !== "object" || direction === null) {
    return value;
  }
  const missing = Object.fromEntries(DIRECTION_MODEL_KEYS.filter((key) => !(key in direction)).map((key) => [key, null]));
  return { ...value, config: { ...config, direction: { ...missing, ...direction } } };
}

// The record with pricing set to {} when its config has none (a stored config from before the price table). A config that
// has the key is returned as it is.
function withPricing(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "pricing" in config) {
    return value;
  }
  return { ...value, config: { ...config, pricing: {} } };
}

// The keys of a direction block that the memory auditor replaced: reviewSectionMaxChars is gone, and reviewPromptFiles
// became auditPromptFiles.
const REMOVED_DIRECTION_KEYS: readonly string[] = ["reviewPromptFiles", "reviewSectionMaxChars"];

// The record with each memory auditor setting filled in from the disabled block where its direction block lacks it (a block
// from before the auditor). A block from the memory reviewer's time keeps its reviewPromptFiles value under the new name
// auditPromptFiles (a stored config is only data for a replay, so the value is not translated) and loses
// reviewSectionMaxChars. A setting the block already has under its new name is kept as it is.
function withAuditSettings(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || !("direction" in config)) {
    return value;
  }
  const { direction } = config;
  if (typeof direction !== "object" || direction === null) {
    return value;
  }
  const stored = Object.fromEntries(Object.entries(direction).filter(([key]) => !REMOVED_DIRECTION_KEYS.includes(key)));
  const renamed =
    "reviewPromptFiles" in direction && !("auditPromptFiles" in direction)
      ? { auditPromptFiles: direction.reviewPromptFiles }
      : {};
  const settings = {
    auditPromptFiles: DISABLED_DIRECTION_CONFIG.auditPromptFiles,
    auditLogChars: DISABLED_DIRECTION_CONFIG.auditLogChars,
  };
  return { ...value, config: { ...config, direction: { ...settings, ...renamed, ...stored } } };
}

// The record with decisionLogChars and sleeveLogChars filled in from the disabled block where its direction block lacks them (a
// block from before the director's decisions section, or from before the sleeve decisions section). A block that has a key
// keeps its value.
function withDirectionLogChars(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || !("direction" in config)) {
    return value;
  }
  const { direction } = config;
  if (typeof direction !== "object" || direction === null) {
    return value;
  }
  const setting = {
    decisionLogChars: DISABLED_DIRECTION_CONFIG.decisionLogChars,
    sleeveLogChars: DISABLED_DIRECTION_CONFIG.sleeveLogChars,
  };
  return { ...value, config: { ...config, direction: { ...setting, ...direction } } };
}

// The record with stopAfterFloors set to null when its config has none (a stored config from before the floor count).
// A config that has the key is returned as it is.
function withFloorLimit(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "stopAfterFloors" in config) {
    return value;
  }
  return { ...value, config: { ...config, stopAfterFloors: null } };
}

// The record with the speech block off in its config when the config has none (a stored config from before Max's
// speech), or has the pre-Qwen3-TTS shape (OmniVoice's instruct, no speaker). A current-shaped block is kept as is.
function withSpeech(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null) {
    return value;
  }
  const speech = "speech" in config ? config.speech : null;
  const current =
    typeof speech === "object" &&
    speech !== null &&
    "speaker" in speech &&
    "language" in speech &&
    !("instruct" in speech);
  if (current) {
    return value;
  }
  return { ...value, config: { ...config, speech: DISABLED_SPEECH_CONFIG } };
}

// The record with the default repl block added to its config when the config has none (a stored config from before the
// REPL player). A config that has the block is returned as it is.
function withDefaultRepl(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "repl" in config) {
    return value;
  }
  return { ...value, config: { ...config, repl: DEFAULT_REPL_CONFIG } };
}

// The record with the disabled split block added to its config when the config has none (a stored config from before split
// runs). A config that has the block is returned as it is.
function withSplit(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "split" in config) {
    return value;
  }
  return { ...value, config: { ...config, split: DISABLED_SPLIT_CONFIG } };
}

// The record with repetitionRetries set to null when its config has none (a stored config from before the repetition
// guard). A config that has the key is returned as it is.
function withRepetitionRetries(value: unknown): unknown {
  if (typeof value !== "object" || value === null || !("config" in value)) {
    return value;
  }
  const { config } = value;
  if (typeof config !== "object" || config === null || "repetitionRetries" in config) {
    return value;
  }
  return { ...value, config: { ...config, repetitionRetries: null } };
}

function isTurnKind(value: unknown): value is TurnKind {
  return TURN_KINDS.some((kind) => kind === value);
}

function isTurnRecord(value: unknown): value is TurnRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return isTurnKind(entry.kind) && typeof entry.seq === "number" && Array.isArray(entry.appended);
}

// The turn records as the log database stores them, in turn order. A line that is not a record is skipped.
export function parseTurnRecords(lines: readonly string[]): TurnRecord[] {
  const records: TurnRecord[] = [];
  for (const line of lines) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    // A reply the repetition guard threw away is skipped: its text never reached the model, so it is not replayed.
    if (isTurnRecord(value) && value.repetition === undefined) {
      records.push(value);
    }
  }
  return records;
}

export interface ReplayWindow {
  target: TurnRecord;
  targetIndex: number;
  targetTurnNumber: number;
  summary: TurnRecord | null;
  summaryIndex: number | null;
  summaryTurnNumber: number | null;
  firstPostSummaryMove: TurnRecord;
  firstPostSummaryMoveIndex: number;
}

// The refusal for a run that has script turns (the REPL player's): replay-decision rebuilds only the requests of the
// choose_action player, so it cannot replay them. Null when the run has none.
export function replayRefusal(records: readonly TurnRecord[]): string | null {
  return records.some((record) => record.kind === "script")
    ? "replay-decision works only on runs from before the REPL player (this run's turns are run_code scripts)"
    : null;
}

// The target is the last move record with the given seq: a decision that was re-asked has one record per attempt.
// The window starts at the first move after the last summary before the target, or at the run's first move when there
// is no summary.
export function selectReplayTarget(records: readonly TurnRecord[], seq: number): ReplayWindow {
  const refusal = replayRefusal(records);
  if (refusal !== null) {
    throw new Error(refusal);
  }
  let targetIndex = -1;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record?.kind === "move" && record.seq === seq) {
      targetIndex = index;
    }
  }
  if (targetIndex === -1) {
    throw new Error(`no move record with seq ${String(seq)} in the run's turns`);
  }
  const target = records[targetIndex];
  if (target === undefined) {
    throw new Error(`no turn record at turn ${String(targetIndex + 1)}`);
  }
  let summaryIndex: number | null = null;
  for (let index = targetIndex - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind === "summary") {
      summaryIndex = index;
      break;
    }
  }
  const scanStart = summaryIndex === null ? 0 : summaryIndex + 1;
  let firstPostSummaryMoveIndex = -1;
  for (let index = scanStart; index <= targetIndex; index += 1) {
    const record = records[index];
    if (record?.kind === "move") {
      firstPostSummaryMoveIndex = index;
      break;
    }
  }
  if (firstPostSummaryMoveIndex === -1) {
    throw new Error("the run has no move at or after its last summary");
  }
  const firstPostSummaryMove = records[firstPostSummaryMoveIndex];
  if (firstPostSummaryMove === undefined) {
    throw new Error(`no turn record at turn ${String(firstPostSummaryMoveIndex + 1)}`);
  }
  return {
    target,
    targetIndex,
    targetTurnNumber: targetIndex + 1,
    summary: summaryIndex === null ? null : (records[summaryIndex] ?? null),
    summaryIndex,
    summaryTurnNumber: summaryIndex === null ? null : summaryIndex + 1,
    firstPostSummaryMove,
    firstPostSummaryMoveIndex,
  };
}

function observationAt(content: string, marker: number): ReplayObservation | null {
  const fenced = OBSERVATION_FENCE.exec(content.slice(marker));
  const json = fenced?.[1];
  if (json === undefined) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = replayObservationSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// The start of the message's observation section: the last "## Observation" marker that is followed by a valid
// observation. A summary may quote an observation above the real one, and an observation's own text may contain the
// marker, so the marker alone is not enough.
function observationMarker(content: string): number {
  let searchEnd = content.length;
  for (;;) {
    const marker = content.lastIndexOf(OBSERVATION_MARKER, searchEnd);
    if (marker === -1 || observationAt(content, marker) !== null) {
      return marker;
    }
    searchEnd = marker - 1;
  }
}

export function parseObservationMessage(content: string): ReplayObservation | null {
  const marker = observationMarker(content);
  return marker === -1 ? null : observationAt(content, marker);
}

export function observationFromMessages(messages: readonly ChatMessage[]): ReplayObservation | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }
    const observation = parseObservationMessage(message.content);
    if (observation !== null) {
      return observation;
    }
  }
  return null;
}

// The observation of the decision the target turn answered. A re-ask record's appended message is the re-ask text, not
// the observation, so the search walks back to the message that opened the decision.
export function findTargetObservation(records: readonly TurnRecord[], targetIndex: number): ReplayObservation | null {
  for (let index = targetIndex; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) {
      continue;
    }
    const observation = observationFromMessages(record.appended);
    if (observation !== null) {
      return observation;
    }
  }
  return null;
}

// The offered action ids of an observation; empty when it has no decision.
export function offeredActionIds(observation: ReplayObservation): string[] {
  const decision = observation.decision;
  return decision === null ? [] : decision.actions.map((action) => action.id);
}

// A message without its observation section: everything before the marker, with the separator trimmed. A marker that
// is not followed by a valid observation is left alone, so prose that merely mentions the heading is not cut.
export function stripObservationSection(content: string): string {
  const marker = observationMarker(content);
  return marker === -1 ? content : content.slice(0, marker).trimEnd();
}

// The assistant message the loop built from a reply (see assistantMessage in loop.ts). The stored call has no id, and
// the loop only sends toolCallId for a call id the provider supplied, so the replay's tool messages have none either.
export function assistantMessageFromRecord(record: TurnRecord, includeReasoning: boolean): ChatMessage {
  const message: ChatMessage = { role: "assistant", content: record.content ?? "" };
  if (includeReasoning && record.reasoning !== null) {
    message.reasoning = record.reasoning;
  }
  const calls = record.toolCalls ?? [];
  if (calls.length > 0) {
    message.toolCalls = calls.map((call): ToolCall => ({ id: "", name: call.name, arguments: call.arguments }));
  }
  return message;
}

// The memory ops as the record keeps them, turned back into outcomes so the tool result can render its block. The
// record does not keep the added conditions of a conditions op, a loaded memory's title and text, or the entries and
// pattern of a list, so those render without their details (a list shows no count); every other op renders exactly as
// the loop did.
function memoryOutcomeFromLog(log: MemoryOpLog): MemoryOpOutcome {
  if (!log.ok) {
    return { ok: false, op: log.op, path: log.path, error: log.error ?? "the memory op failed" };
  }
  const op = MEMORY_OP_NAMES.find((name) => name === log.op);
  if (op === undefined) {
    return { ok: false, op: log.op, path: log.path, error: `unknown memory op "${log.op}"` };
  }
  switch (op) {
    case "save":
      return log.created === undefined
        ? { ok: true, op, path: log.path }
        : { ok: true, op, path: log.path, created: [...log.created] };
    case "edit":
      return { ok: true, op, path: log.path };
    case "conditions":
      return { ok: true, op, path: log.path, added: [], removed: [] };
    case "delete":
      return { ok: true, op, path: log.path };
    case "load":
      return { ok: true, op, path: log.path };
    case "list":
      return { ok: true, op, path: log.path };
    case "link":
      return { ok: true, op, path: log.path };
  }
}

function joinNonEmptySections(...sections: (string | null)[]): string {
  return sections.filter((section): section is string => section !== null && section !== "").join("\n\n");
}

// The text of the tool message that answered one move: the act's ## Result section, then the answer's ## Memory block.
export function toolResultText(record: TurnRecord, observation: ReplayObservation | null): string {
  const memory = memoryResultSection(record.memoryOps.map(memoryOutcomeFromLog));
  const act = record.act;
  switch (act.result) {
    case "ok": {
      const actionId = record.chosenActionId ?? "";
      const label = observation?.decision?.actions.find((action) => action.id === actionId)?.label ?? actionId;
      return joinNonEmptySections(resultSection({ kind: "accepted", actionId, label }, act.log), memory);
    }
    case "illegal_action":
    case "action_rejected":
      return joinNonEmptySections(resultSection({ kind: "refused", refusal: act.result, text: act.error }, []), memory);
    case "timeout":
      return joinNonEmptySections(TOOL_TIMEOUT_RESULT, memory);
    case "not_attempted":
      return notExecutedResult(record.parseError ?? "the answer was not executed.");
    case "error":
      return notExecutedResult(act.error);
  }
}

// One tool message per stored call, as the loop answered it. A record that made view calls keeps the text of each call;
// any other record gives every call the act's text, as the loop did before view calls existed.
export function toolResultMessages(record: TurnRecord, observation: ReplayObservation | null): ChatMessage[] {
  const calls = record.toolCalls ?? [];
  if (calls.length === 0) {
    return [];
  }
  const recorded = record.toolResults;
  const derived = toolResultText(record, observation);
  return calls.map(
    (call, index): ChatMessage => ({ role: "tool", content: recorded?.[index] ?? derived, toolName: call.name }),
  );
}

// An empty answer is resent with the identical request and adds nothing to the history, so its record is left out of
// the reconstruction; the retry record that follows carries the same appended message.
function isEmptyResend(record: TurnRecord): boolean {
  return record.parseError === EMPTY_ANSWER_ERROR && (record.content ?? "").trim() === "" && (record.toolCalls ?? []).length === 0;
}

export interface BuiltReplayVariant {
  name: ReplayVariant;
  messages: ChatMessage[];
  targetHistoryLength: number | null;
  historyLengthMatches: boolean | null;
  warning: string | null;
}

// The messages of the move records from index `from` up to `to` (not included): each record's appended messages, its
// assistant message and its tool messages, one tool message per call. An empty resend is left out, as the loop never
// added it. The tool messages without recorded text render from the last observation seen, starting at `from`.
function historyMessages(
  records: readonly TurnRecord[],
  from: number,
  to: number,
  includeReasoning: boolean,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const first = records[from];
  let observation = first === undefined ? null : observationFromMessages(first.appended);
  for (let index = from; index < to; index += 1) {
    const record = records[index];
    if (record?.kind !== "move") {
      continue;
    }
    const parsed = observationFromMessages(record.appended);
    if (parsed !== null) {
      observation = parsed;
    }
    if (isEmptyResend(record)) {
      continue;
    }
    messages.push(...record.appended);
    messages.push(assistantMessageFromRecord(record, includeReasoning));
    messages.push(...toolResultMessages(record, observation));
  }
  return messages;
}

// Every appended message and assistant reply from the first move after the last summary up to the target's appended
// messages, with the tool messages after each prior move's assistant message. The target's own reply is left out.
function buildFullMessages(
  records: readonly TurnRecord[],
  window: ReplayWindow,
  systemMessage: ChatMessage,
  includeReasoning: boolean,
): ChatMessage[] {
  const history = historyMessages(records, window.firstPostSummaryMoveIndex, window.targetIndex, includeReasoning);
  return [systemMessage, ...history, ...window.target.appended];
}

// The index of the move record that opened the target's decision: the first record of the target's seq in the window
// that has messages of its own. A target with none came after a view round, and the decision's history starts there.
// Throws when the log has no such record.
function openingIndexOf(records: readonly TurnRecord[], window: ReplayWindow): number {
  for (let index = window.firstPostSummaryMoveIndex; index <= window.targetIndex; index += 1) {
    const record = records[index];
    if (record?.kind === "move" && record.seq === window.target.seq && record.appended.length > 0) {
      return index;
    }
  }
  throw new Error(`the decision at seq ${String(window.target.seq)} has no move record that opened it`);
}

function freshVariant(name: ReplayVariant, messages: ChatMessage[]): BuiltReplayVariant {
  return { name, messages, targetHistoryLength: null, historyLengthMatches: null, warning: null };
}

export function buildReplayVariants(
  records: readonly TurnRecord[],
  window: ReplayWindow,
  systemPrompt: string,
  includeReasoning: boolean,
  variantNames: readonly ReplayVariant[],
): BuiltReplayVariant[] {
  const systemMessage: ChatMessage = { role: "system", content: systemPrompt };
  const targetMessages = [...window.target.appended];
  // A target with no messages of its own came after a view round. Its decision's history starts at the record that
  // opened the decision, so fresh and summary carry the view exchange as well.
  const openingIndex = targetMessages.length === 0 ? openingIndexOf(records, window) : null;
  const decisionMessages =
    openingIndex === null ? [] : historyMessages(records, openingIndex, window.targetIndex, includeReasoning);
  // The last summary precedes the window's first move; without one, summary falls back to fresh.
  const firstPostSummaryMessages = window.summary === null ? [] : window.firstPostSummaryMove.appended;
  const prelude = firstPostSummaryMessages.map(
    (message): ChatMessage => ({ ...message, content: stripObservationSection(message.content) }),
  );
  const fullMessages = buildFullMessages(records, window, systemMessage, includeReasoning);
  return variantNames.map((name): BuiltReplayVariant => {
    switch (name) {
      case "fresh":
        return freshVariant("fresh", [systemMessage, ...(openingIndex === null ? targetMessages : decisionMessages)]);
      case "summary": {
        if (window.summary === null) {
          return freshVariant("summary", [systemMessage, ...(openingIndex === null ? targetMessages : decisionMessages)]);
        }
        if (openingIndex === null) {
          return freshVariant("summary", [systemMessage, ...prelude, ...targetMessages]);
        }
        // The opening move is the first move after the summary, so its own message already carries the summary.
        if (openingIndex === window.firstPostSummaryMoveIndex) {
          return freshVariant("summary", [systemMessage, ...decisionMessages]);
        }
        return freshVariant("summary", [systemMessage, ...prelude, ...decisionMessages]);
      }
      case "full": {
        const matches = fullMessages.length === window.target.historyLength;
        return {
          name: "full",
          messages: fullMessages,
          targetHistoryLength: window.target.historyLength,
          historyLengthMatches: matches,
          warning: matches
            ? null
            : `full has ${String(fullMessages.length)} messages but the target request had ${String(window.target.historyLength)}`,
        };
      }
    }
  });
}

export interface ReplayCase {
  window: ReplayWindow;
  observation: ReplayObservation;
  legalIds: string[];
  variants: BuiltReplayVariant[];
}

export function buildReplayCase(
  records: readonly TurnRecord[],
  seq: number,
  systemPrompt: string,
  includeReasoning: boolean,
  variantNames: readonly ReplayVariant[],
): ReplayCase {
  const window = selectReplayTarget(records, seq);
  const observation = findTargetObservation(records, window.targetIndex);
  if (observation === null) {
    throw new Error(`the decision at seq ${String(seq)} has no stored observation`);
  }
  const legalIds = offeredActionIds(observation);
  if (legalIds.length === 0) {
    throw new Error(`the decision at seq ${String(seq)} offers no actions`);
  }
  return {
    window,
    observation,
    legalIds,
    variants: buildReplayVariants(records, window, systemPrompt, includeReasoning, variantNames),
  };
}

export interface ReplayRepeat {
  repeat: number;
  actionId: string | null;
  matchesRecorded: boolean;
  content: string | null;
  reasoning: string | null;
  toolCalls: readonly ToolCall[];
  usage: ChatUsage | null;
  latencyMs: number | null;
  finishReason: string | null;
  provider: string | null;
  generationId: string | null;
  parseError: string | null;
  modelError: string | null;
  // The ops the answer asked for, parsed but never applied: the replay must not write to the memory store.
  memoryOps: readonly MemoryOpParse[];
}

function messageCharacterCount(messages: readonly ChatMessage[]): number {
  return messages.reduce(
    (total, message) =>
      total +
      message.content.length +
      (message.reasoning?.length ?? 0) +
      (message.toolCalls ?? []).reduce((calls, call) => calls + call.name.length + call.arguments.length, 0),
    0,
  );
}

export interface ReplayProbeInput {
  variant: BuiltReplayVariant;
  config: AgentConfig;
  model: ChatModel;
  legalIds: readonly string[];
  recordedActionId: string | null;
  repeat: number;
  signal?: AbortSignal;
}

// Sends one variant's messages to the model `repeat` times and records every reply. A model error is recorded for
// that repeat only. The reply is parsed with the same rules the loop uses, and its memory ops are kept unapplied.
export async function runReplayProbes(input: ReplayProbeInput): Promise<ReplayRepeat[]> {
  const request: ChatRequest = {
    model: input.config.model,
    messages: input.variant.messages,
    reasoningEffort: input.config.reasoningEffort,
    maxOutputTokens: input.config.maxOutputTokens,
    temperature: input.config.temperature,
    providerRouting: input.config.providerRouting,
    tools: [chooseActionTool(input.config.memory.enabled), viewCardsTool()],
    stream: input.config.stream,
  };
  const results: ReplayRepeat[] = [];
  for (let repeat = 1; repeat <= input.repeat; repeat += 1) {
    try {
      const result = await input.model.complete(request, input.signal);
      const parsed = parseToolAnswer(result.toolCalls, input.legalIds);
      // A views-only reply chose no action and carries no memory ops: the probe does not answer its view calls.
      const actionId = "actionId" in parsed ? parsed.actionId : null;
      results.push({
        repeat,
        actionId,
        matchesRecorded: actionId !== null && actionId === input.recordedActionId,
        content: result.content,
        reasoning: result.reasoning,
        toolCalls: result.toolCalls,
        usage: result.usage,
        latencyMs: result.latencyMs,
        finishReason: result.finishReason,
        provider: result.provider,
        generationId: result.generationId,
        parseError: parsed.ok ? null : parsed.error,
        modelError: null,
        memoryOps: "memory" in parsed ? parsed.memory : [],
      });
    } catch (error: unknown) {
      results.push({
        repeat,
        actionId: null,
        matchesRecorded: false,
        content: null,
        reasoning: null,
        toolCalls: [],
        usage: null,
        latencyMs: null,
        finishReason: null,
        provider: null,
        generationId: null,
        parseError: null,
        modelError: error instanceof Error ? error.message : String(error),
        memoryOps: [],
      });
    }
  }
  return results;
}

export interface ReplayVariantReport {
  name: ReplayVariant;
  messageCount: number;
  characterCount: number;
  estimatedPromptTokens: number;
  targetHistoryLength: number | null;
  historyLengthMatches: boolean | null;
  warning: string | null;
  // The full messages, with --save-prompts only; the sizes above are always present.
  messages?: ChatMessage[];
  repeats: ReplayRepeat[];
}

export interface ReplayTargetReport {
  turnNumber: number;
  kind: TurnKind;
  phase: Phase;
  attempt: number;
  historyLength: number;
  summaryTurnNumber: number | null;
  firstPostSummaryMoveTurnNumber: number;
}

export interface ReplayReport {
  runId: string;
  seq: number;
  dryRun: boolean;
  model: string;
  backend: AgentConfig["backend"];
  stream: boolean;
  recordedActionId: string | null;
  target: ReplayTargetReport;
  systemPrompt: {
    // The full system prompt, including the memory part when --with-memory is on.
    characters: number;
    // The prompt files alone, without the memory part.
    promptFileCharacters: number;
    promptFiles: ReplayPromptFile[];
    allHashesMatch: boolean;
    memoryNote: string;
    memory: ReplaySystemPromptMemory;
  };
  offeredActions: { id: string; label: string }[];
  variants: ReplayVariantReport[];
}

export interface ReplayDecisionInput {
  runId: string;
  seq: number;
  records: readonly TurnRecord[];
  config: AgentConfig;
  systemPrompt: ReplaySystemPrompt;
  variants: readonly ReplayVariant[];
  repeat: number;
  dryRun: boolean;
  savePrompts: boolean;
  // Null only for a dry run.
  model: ChatModel | null;
  signal?: AbortSignal;
}

export interface ReplayDecisionOutput {
  report: ReplayReport;
  attemptedCalls: number;
  failedCalls: number;
}

// Replays the target decision in every requested variant and builds the report. With dryRun it only builds the
// variants and their sizes; no key is read and no model is called.
export async function replayDecision(input: ReplayDecisionInput): Promise<ReplayDecisionOutput> {
  if (!input.dryRun && input.model === null) {
    throw new Error("a model is needed unless --dry-run is given");
  }
  const replayCase = buildReplayCase(
    input.records,
    input.seq,
    input.systemPrompt.text,
    input.config.includeReasoningInHistory,
    input.variants,
  );
  const variants: ReplayVariantReport[] = [];
  let attemptedCalls = 0;
  let failedCalls = 0;
  for (const variant of replayCase.variants) {
    const characterCount = messageCharacterCount(variant.messages);
    let repeats: ReplayRepeat[] = [];
    if (!input.dryRun && input.model !== null) {
      repeats = await runReplayProbes({
        variant,
        config: input.config,
        model: input.model,
        legalIds: replayCase.legalIds,
        recordedActionId: replayCase.window.target.chosenActionId,
        repeat: input.repeat,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      attemptedCalls += repeats.length;
      failedCalls += repeats.filter((repeat) => repeat.modelError !== null).length;
    }
    const report: ReplayVariantReport = {
      name: variant.name,
      messageCount: variant.messages.length,
      characterCount,
      estimatedPromptTokens: estimatePromptTokens(variant.messages),
      targetHistoryLength: variant.targetHistoryLength,
      historyLengthMatches: variant.historyLengthMatches,
      warning: variant.warning,
      repeats,
    };
    variants.push(input.savePrompts ? { ...report, messages: variant.messages } : report);
  }
  const window = replayCase.window;
  const decision = replayCase.observation.decision;
  const offeredActions = decision === null ? [] : decision.actions.map((action) => ({ id: action.id, label: action.label }));
  return {
    report: {
      runId: input.runId,
      seq: input.seq,
      dryRun: input.dryRun,
      model: input.config.model,
      backend: input.config.backend,
      stream: input.config.stream,
      recordedActionId: window.target.chosenActionId,
      target: {
        turnNumber: window.targetTurnNumber,
        kind: window.target.kind,
        phase: window.target.phase,
        attempt: window.target.attempt,
        historyLength: window.target.historyLength,
        summaryTurnNumber: window.summaryTurnNumber,
        firstPostSummaryMoveTurnNumber: window.firstPostSummaryMoveIndex + 1,
      },
      systemPrompt: {
        characters: input.systemPrompt.text.length,
        promptFileCharacters: input.systemPrompt.promptFileCharacters,
        promptFiles: input.systemPrompt.files,
        allHashesMatch: input.systemPrompt.allMatch,
        memoryNote: replayMemoryNote(input.systemPrompt.memory),
        memory: input.systemPrompt.memory,
      },
      offeredActions,
      variants,
    },
    attemptedCalls,
    failedCalls,
  };
}
