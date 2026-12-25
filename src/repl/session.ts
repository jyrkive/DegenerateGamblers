import { encounterKeyOf } from "../agent/encounter-key.js";
import { renderLogEntry } from "../agent/prompt.js";
import type { RoundRecord } from "../agent/stats.js";
import type { JsonRecord, LogEntry, Observation } from "../protocol/index.js";
import { type AbilityRequest, ACTIVATABLE_CHARM_IDS, ACTIVATABLE_RELIC_IDS, EXPLOITABLE_CARD_IDS, offeredSuffix, unavailableReason } from "./abilities.js";
import { ACTION_FAMILIES, type ActionArg, type ActionFamily, ActionUnavailable, resolveActionId } from "./actions.js";
import type { EnvKind, EnvStore, EnvWrite } from "./env-store.js";
import { type MoveRecord, publicMoves, publicRound } from "./history.js";
import { ENV_HOOK_GLOBAL, LAZY_STATE_GLOBALS, RESERVED_NAMES, STATE_GLOBALS } from "./names.js";
import { type OutputEntry, renderOutput } from "./output.js";
import { loadPrelude, PRELUDE_SOURCE_URL } from "./prelude.js";
import { type HostApi, type KillReason, Sandbox } from "./sandbox.js";
import { buildPicker, buildSnapshot } from "./snapshot.js";
import { snakeRecord } from "./snake.js";
import { transformScript } from "./transform.js";

// The run as the host has it now: the settled observation, the records the guest reads, and how many times each offer was
// taken (architecture.md section 5.17), or null when the choice history is off.
export interface CurrentState {
  readonly seq: number;
  readonly observation: Observation;
  readonly moves: readonly MoveRecord[];
  readonly rounds: readonly RoundRecord[];
  readonly timesTaken: ReadonlyMap<string, number> | null;
}

// The run is over (won or lost), or it was stopped. No action can be performed after it.
export type RunEnd = { readonly kind: "over"; readonly outcome: "won" | "lost" } | { readonly kind: "stopped" };

// The bridge's answer to an act: accepted, with the label and the log lines, or refused with its code and text.
export type HostActResult =
  | { readonly accepted: true; readonly label: string; readonly log: readonly LogEntry[] }
  | { readonly accepted: false; readonly code: string; readonly text: string };

export const MEMORY_OPS = ["save", "edit", "conditions", "delete", "load", "list", "link"] as const;
export type MemoryOp = (typeof MEMORY_OPS)[number];

// The port the agent loop implements. The session owns the sandbox and everything the guest sees; the host owns the game,
// the memory store and the waits.
export interface ReplHost {
  // The run's state now. Read on every state access, so it must be cheap.
  current(): CurrentState;
  // The reason the actions are blocked right now (the harness is choosing the deck, or a summary is being written), or null.
  blocked(): string | null;
  runEnd(): RunEnd | null;
  // Performs an offered action, then waits for the next settle. current() then gives the settled state after it.
  act(actionId: string): Promise<HostActResult>;
  // A fresh read of the observation, which may not be settled.
  observe(): Promise<Observation>;
  sleep(ms: number): Promise<void>;
  // Max speaks a line: generates its voice and shows it; resolves when both are ready. Throws when the emotion is unknown
  // or the line is empty.
  speak(text: string, emotion: string): Promise<void>;
  // A memory op, applied at once. Throws an Error with the reason when it fails. args starts with the path.
  memory(op: MemoryOp, args: readonly unknown[]): unknown;
}

// The persistent environment the session writes to: the store the caller opened, and the run the writes are attributed to.
export interface EnvPersistence {
  readonly store: EnvStore;
  readonly runId: string;
}

// What the environment sync stored, forgot and refused during one script.
export interface EnvChanges {
  readonly saved: readonly { readonly name: string; readonly kind: EnvKind }[];
  readonly forgot: readonly string[];
  readonly notSaved: readonly { readonly name: string; readonly reason: string }[];
}

export interface ReplLimits {
  readonly memoryLimitMb: number;
  readonly scriptCpuMs: number;
  readonly scriptWallMs: number;
  readonly maxActsPerScript: number | null;
  readonly maxPickerChain: number;
  readonly maxOutputChars: number;
  readonly maxConsoleEntries: number;
  readonly sleepMaxMs: number;
}

export interface ActRecord {
  readonly seq: number;
  readonly actionId: string;
  readonly accepted: boolean;
}

export type ScriptOutcome = "ok" | "error" | "compile_error" | "killed";

export interface ScriptTimings {
  readonly killReason: KillReason | null;
  readonly cpuMs: number;
  readonly wallMs: number;
  readonly hostMs: number;
  readonly unawaitedHostCalls: number;
  // True when the isolate was rebuilt after an earlier kill, so the guest state from before is gone.
  readonly recreated: boolean;
}

// What one script produced: its output text, its entries in order, the acts it made and how it ended.
export interface ScriptResult extends ScriptTimings {
  readonly outcome: ScriptOutcome;
  readonly output: string;
  readonly entries: readonly OutputEntry[];
  readonly acts: readonly ActRecord[];
  readonly env: EnvChanges;
}

// What an action call gets back: the lines of its act, the new state's seq, the picker it opened (or null) and whether the
// on_choice chain has reached its cap.
interface InvokeReply {
  readonly log: string[];
  readonly label: string;
  readonly seq: number;
  readonly picker: JsonRecord | null;
  readonly capped: boolean;
}

type Via = "direct" | "on_choice";

interface InvokePayload {
  readonly id: string | undefined;
  readonly family: string | undefined;
  readonly arg: unknown;
  readonly via: Via;
  // Whether the action was given an on_choice callback: a picker it leaves behind, which is not shown, gets a notice.
  readonly callback: boolean;
}

// The async host calls whose time does not count against the wall limit: an act waits on the game, and a speak waits on
// voice generation, not on the script.
const UNTIMED_CALLS: ReadonlySet<string> = new Set(["invoke", "speak"]);

// The bodies the session runs besides a script: the restore at the start of an isolate, and the sync after a script.
const RESTORE_BODY = `"use strict";\n(async () => {\n${ENV_HOOK_GLOBAL}.restore();\n})();`;
const SYNC_BODY = `"use strict";\n(async () => {\n${ENV_HOOK_GLOBAL}.sync();\n})();`;

const MAX_STACK_LINES = 5;

// What the prelude reads at install: the state globals, the action families, the ids the mixins apply to and the output cap.
function capabilitiesFor(limits: ReplLimits): JsonRecord {
  return {
    state: [...STATE_GLOBALS],
    lazy: [...LAZY_STATE_GLOBALS],
    exploitable: [...EXPLOITABLE_CARD_IDS],
    relics: [...ACTIVATABLE_RELIC_IDS],
    charms: [...ACTIVATABLE_CHARM_IDS],
    families: ACTION_FAMILIES.map(row => ({ key: row.family, fn: row.fn, arg: row.arg, mixin: row.mixin, list: row.list })),
    maxOutputChars: limits.maxOutputChars,
  };
}

// One run's REPL state: the sandbox, and the host the scripts act through. Scripts run one at a time.
export class ReplSession {
  private readonly host: ReplHost;
  private readonly limits: ReplLimits;
  private readonly persistence: EnvPersistence;
  private readonly sandbox: Sandbox;
  private entries: OutputEntry[] = [];
  private acts: ActRecord[] = [];
  private envChanges: EnvChanges = { saved: [], forgot: [], notSaved: [] };
  private chainDepth = 0;
  private scriptActs = 0;

  constructor(host: ReplHost, limits: ReplLimits, persistence: EnvPersistence) {
    this.host = host;
    this.limits = limits;
    this.persistence = persistence;
    this.sandbox = Sandbox.create({
      memoryLimitMb: limits.memoryLimitMb,
      prelude: loadPrelude(),
      host: this.hostApi(),
      onRecreate: restore => restore(RESTORE_BODY),
      untimedAsync: UNTIMED_CALLS,
    });
  }

  // Runs one script under the CPU and wall limits and returns what it produced.
  async runScript(code: string): Promise<ScriptResult> {
    this.entries = [];
    this.acts = [];
    this.envChanges = { saved: [], forgot: [], notSaved: [] };
    this.chainDepth = 0;
    this.scriptActs = 0;
    const transformed = transformScript(code, RESERVED_NAMES);
    if (!transformed.ok) {
      for (const diagnostic of transformed.diagnostics) {
        this.entries.push({ kind: "compile_error", line: diagnostic.line, column: diagnostic.column, message: diagnostic.message });
      }
      return this.finish("compile_error", { killReason: null, cpuMs: 0, wallMs: 0, hostMs: 0, unawaitedHostCalls: 0, recreated: false });
    }
    const run = await this.sandbox.run(transformed.body, { cpuMs: this.limits.scriptCpuMs, wallMs: this.limits.scriptWallMs });
    if (run.outcome === "error" && run.error !== undefined) {
      this.entries.push({ kind: "error", name: run.error.name, message: run.error.message, stack: guestStack(run.error.stack) });
    }
    if (run.outcome === "killed") {
      this.entries.push({ kind: "notice", text: "script killed: " + this.limitText(run.killReason) + "; its changes were lost" });
    }
    if (run.unawaitedHostCalls > 0) {
      this.entries.push({ kind: "notice", text: "the script ended with " + String(run.unawaitedHostCalls) + " call(s) it did not await; they finished first" });
    }
    if (run.outcome !== "killed") {
      await this.syncEnv();
    }
    return this.finish(run.outcome, {
      killReason: run.killReason ?? null,
      cpuMs: run.cpuMs,
      wallMs: run.wallMs,
      hostMs: run.hostMs,
      unawaitedHostCalls: run.unawaitedHostCalls,
      recreated: run.recreated,
    });
  }

  async dispose(): Promise<void> {
    await this.sandbox.dispose();
  }

  private finish(outcome: ScriptOutcome, timings: ScriptTimings): ScriptResult {
    return {
      outcome,
      output: renderOutput(this.entries, { maxOutputChars: this.limits.maxOutputChars, maxConsoleEntries: this.limits.maxConsoleEntries }),
      entries: this.entries,
      acts: this.acts,
      env: this.envChanges,
      ...timings,
    };
  }

  private limitText(reason: KillReason | undefined): string {
    switch (reason) {
      case "cpu":
        return "CPU limit " + String(this.limits.scriptCpuMs) + " ms";
      case "wall":
        return "wall limit " + String(this.limits.scriptWallMs) + " ms";
      case "memory":
        return "memory limit " + String(this.limits.memoryLimitMb) + " MB";
      case undefined:
        return "a limit";
    }
  }

  // Max speaks a line: the host validates it, generates its voice and shows it; then one speak entry is added to the
  // output. A host throw propagates as the script's error and adds no entry.
  private async speakOp(rawText: unknown, rawEmotion: unknown): Promise<null> {
    const text = typeof rawText === "string" ? rawText : "";
    const emotion = typeof rawEmotion === "string" ? rawEmotion : "";
    await this.host.speak(text, emotion);
    this.entries.push({ kind: "speak", text: `speak (${emotion}): ${text}` });
    return null;
  }

  private hostApi(): HostApi {
    return {
      sync: {
        state: args => this.stateReply(args[0]),
        capabilities: () => capabilitiesFor(this.limits),
        moves: () => publicMoves(this.host.current().moves),
        rounds: () => this.host.current().rounds.map(round => publicRound(round)),
        console: args => this.consoleLine(args[0], args[1]),
        memory: args => this.memoryOp(args[0], args.slice(1)),
        env: args => this.envOp(args),
      },
      async: {
        invoke: async args => this.invoke(args[0]),
        observe: async () => observeView(await this.host.observe()),
        sleep: async args => this.sleep(args[0]),
        speak: async args => this.speakOp(args[0], args[1]),
      },
    };
  }

  // The state as the guest reads it, or null when the seq it holds is still the current one.
  private stateReply(cachedSeq: unknown): JsonRecord | null {
    const current = this.host.current();
    if (cachedSeq === current.seq) {
      return null;
    }
    return { seq: current.seq, state: buildSnapshot(current.observation, { timesTaken: current.timesTaken }) };
  }

  private consoleLine(level: unknown, text: unknown): null {
    const line = typeof text === "string" ? text : "";
    const shown = level === "warn" || level === "error" ? `${level}: ${line}` : line;
    this.entries.push({ kind: "console", text: shown });
    return null;
  }

  private memoryOp(op: unknown, args: unknown[]): unknown {
    if (!isMemoryOp(op)) {
      throw namedError("TypeError", "unknown memory operation");
    }
    const result = this.host.memory(op, args);
    const path = typeof args[0] === "string" ? args[0] : "";
    this.entries.push({ kind: "memory", text: "memory: " + op + " " + path });
    return result ?? null;
  }

  // Stores what the script changed. It runs under the script's limits, and a sync that is killed keeps the stored
  // environment as it was.
  private async syncEnv(): Promise<void> {
    const run = await this.sandbox.run(SYNC_BODY, { cpuMs: this.limits.scriptCpuMs, wallMs: this.limits.scriptWallMs });
    if (run.outcome === "killed") {
      this.entries.push({ kind: "notice", text: "env sync killed: " + this.limitText(run.killReason) + "; the changes were not saved" });
    } else if (run.outcome === "error" && run.error !== undefined) {
      this.entries.push({ kind: "notice", text: "env sync failed: " + run.error.message });
    }
  }

  // The env host calls: the entries for the restore, the listing, a forget, a restore's broken mark, and the sync's commit.
  private envOp(args: unknown[]): unknown {
    const store = this.persistence.store;
    switch (args[0]) {
      case "entries":
        return store.entries();
      case "list":
        return store.list().map(row =>
          snakeRecord({ name: row.name, kind: row.kind, bytes: row.bytes, broken: row.broken, updatedAt: row.updatedAt }),
        );
      case "forget":
        return this.forgetEnv(stringArg(args[1]));
      case "broken":
        return this.setBroken(stringArg(args[1]), args[2]);
      case "commit":
        return this.commitEnv(args[1]);
      default:
        throw new TypeError("unknown env operation");
    }
  }

  // A forget from the script: true and an output line when a stored entry was removed.
  private forgetEnv(name: string): boolean {
    const removed = this.persistence.store.forget(name);
    if (removed) {
      this.envChanges = { ...this.envChanges, forgot: [...this.envChanges.forgot, name] };
      this.entries.push({ kind: "env", text: "env: forgot " + name });
    }
    return removed;
  }

  // A restore's mark: null clears a broken entry that restored, and text marks a failed one and reports it.
  private setBroken(name: string, error: unknown): null {
    const store = this.persistence.store;
    if (error === null) {
      store.setBroken(name, false);
      return null;
    }
    store.setBroken(name, true);
    this.entries.push({ kind: "env", text: "env: restore failed: " + name + " (" + (typeof error === "string" ? error : "unknown error") + ")" });
    return null;
  }

  private commitEnv(payload: unknown): null {
    const commit = parseCommit(payload);
    const result = this.persistence.store.commit(commit.writes, commit.deletes, this.persistence.runId);
    const refused = [...commit.notSaved, ...result.rejected];
    this.envChanges = {
      saved: [...this.envChanges.saved, ...result.saved],
      forgot: [...this.envChanges.forgot, ...result.deleted],
      notSaved: [...this.envChanges.notSaved, ...refused],
    };
    const parts: string[] = [];
    if (result.saved.length > 0) {
      parts.push("saved " + result.saved.map(item => item.name + " (" + item.kind + ")").join(", "));
    }
    if (result.deleted.length > 0) {
      parts.push("forgot " + result.deleted.join(", "));
    }
    if (refused.length > 0) {
      parts.push("not saved: " + refused.map(item => item.name + " (" + item.reason + ")").join(", "));
    }
    if (parts.length > 0) {
      this.entries.push({ kind: "env", text: "env: " + parts.join("; ") });
    }
    return null;
  }

  private async sleep(ms: unknown): Promise<null> {
    const requested = typeof ms === "number" && Number.isFinite(ms) ? Math.max(0, ms) : 0;
    await this.host.sleep(Math.min(requested, this.limits.sleepMaxMs));
    return null;
  }

  // One action: the checks the host makes before it, the act itself, and the picker it opens.
  private async invoke(raw: unknown): Promise<InvokeReply> {
    const payload = parsePayload(raw);
    this.chainDepth = payload.via === "direct" ? 0 : this.chainDepth + 1;
    const blocked = this.host.blocked();
    if (blocked !== null) {
      throw new ActionUnavailable(blocked);
    }
    const ended = this.host.runEnd();
    if (ended !== null) {
      throw endError(ended);
    }
    if (this.limits.maxActsPerScript !== null && this.scriptActs >= this.limits.maxActsPerScript) {
      throw new ActionUnavailable("this script has made " + String(this.scriptActs) + " actions, which is its limit");
    }
    const before = this.host.current();
    const offered = (before.observation.decision?.actions ?? []).map(action => action.id);
    let resolved: ReturnType<typeof resolveRequest>;
    try {
      resolved = resolveRequest(payload, before.observation);
    } catch (error) {
      if (error instanceof Error) {
        error.message += offeredSuffix(offered);
      }
      throw error;
    }
    const { actionId, request } = resolved;
    if (!offered.includes(actionId)) {
      throw new ActionUnavailable(unavailableReason(request, before.observation, offered));
    }
    const result = await this.host.act(actionId);
    if (!result.accepted) {
      this.acts.push({ seq: before.seq, actionId, accepted: false });
      throw new ActionUnavailable("refused (" + result.code + "): " + result.text);
    }
    this.scriptActs += 1;
    this.acts.push({ seq: before.seq, actionId, accepted: true });
    const endedNow = this.host.runEnd();
    if (endedNow !== null) {
      this.entries.push({ kind: "notice", text: runEndText(endedNow) });
    }
    if (payload.via === "on_choice" && actionId.startsWith("choose:")) {
      this.entries.push({ kind: "pick", seq: before.seq, index: Number(actionId.slice("choose:".length)), label: result.label, log: result.log });
    } else {
      this.entries.push({ kind: "act", seq: before.seq, actionId, label: result.label, log: result.log });
    }
    const after = this.host.current();
    const built = buildPicker(after.observation);
    const suppressed = built !== null && encounterEnded(before.observation, after.observation, result.log);
    const picker = suppressed ? null : built;
    if (suppressed && payload.callback) {
      this.entries.push({ kind: "notice", text: ENCOUNTER_ENDED_NOTICE });
    }
    const capped = picker !== null && this.chainDepth >= this.limits.maxPickerChain;
    if (capped) {
      this.entries.push({ kind: "notice", text: "on_choice stopped after " + String(this.limits.maxPickerChain) + " picks; the picker is still open" });
    }
    return { log: result.log.map(line => renderLogEntry(line)), label: result.label, seq: after.seq, picker, capped };
  }
}

interface CommitPayload {
  readonly writes: EnvWrite[];
  readonly deletes: string[];
  readonly notSaved: { readonly name: string; readonly reason: string }[];
}

// The guest's commit: the writes, the deleted names and the names it refused to store, each with its reason.
function parseCommit(raw: unknown): CommitPayload {
  const record = asRecord(raw);
  return {
    writes: asList(record.writes).map(parseWrite),
    deletes: asList(record.deletes).map(stringArg),
    notSaved: asList(record.notSaved).map(item => {
      const refusal = asRecord(item);
      return { name: stringArg(refusal.name), reason: stringArg(refusal.reason) };
    }),
  };
}

function parseWrite(raw: unknown): EnvWrite {
  const record = asRecord(raw);
  const kind = record.kind;
  if (kind !== "data" && kind !== "function" && kind !== "class") {
    throw new TypeError("an environment entry has an unknown kind");
  }
  return { name: stringArg(record.name), kind, source: stringArg(record.source) };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("the environment call needs a record");
  }
  return value as Record<string, unknown>;
}

function asList(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError("the environment call needs a list");
  }
  return value as unknown[];
}

function stringArg(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("the environment call needs a name");
  }
  return value;
}

// The notice a picker gets when the act ended its encounter, so on_choice is not called (user ruling, 2026-11-22).
const ENCOUNTER_ENDED_NOTICE = "on_choice not called: the encounter ended; the picker is still open";

// The phases of an encounter: a phase change to any other phase means the act left the encounter.
const ENCOUNTER_PHASES: ReadonlySet<string> = new Set(["encounter", "encounter_choice", "busy"]);

// Whether an act ended the encounter it was performed in (user ruling, 2026-11-22; architecture.md section 5.17). An act outside
// an encounter ends none. Inside one, the encounter ended when its key changed, when its log has a phase change out of the
// encounter phases, or when either side is at 0 HP or below. A picker within the encounter, such as at a round end, did not.
function encounterEnded(before: Observation, after: Observation, log: readonly LogEntry[]): boolean {
  const key = encounterKeyOf(before);
  if (key === null) {
    return false;
  }
  if (encounterKeyOf(after) !== key) {
    return true;
  }
  if (log.some(line => line.kind === "phase" && !ENCOUNTER_PHASES.has(line.to))) {
    return true;
  }
  const encounter = after.encounter;
  return encounter !== null && (encounter.player.hp <= 0 || encounter.opponentSide.hp <= 0);
}

function parsePayload(raw: unknown): InvokePayload {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("an action needs a request");
  }
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : undefined;
  const family = typeof record.family === "string" ? record.family : undefined;
  if (id === undefined && family === undefined) {
    throw new TypeError("an action needs an id or a family");
  }
  return { id, family, arg: record.arg, via: record.via === "on_choice" ? "on_choice" : "direct", callback: record.callback === true };
}

// The action id a request performs, and the ability request its mixin would make (null for a global action).
function resolveRequest(payload: InvokePayload, observation: Observation): { actionId: string; request: AbilityRequest | null } {
  if (payload.id !== undefined) {
    return { actionId: payload.id, request: null };
  }
  const row = ACTION_FAMILIES.find(item => item.family === payload.family);
  if (row === undefined) {
    throw new RangeError("no action family " + String(payload.family));
  }
  const arg = argumentOf(row, payload.arg);
  const actionId = resolveActionId(row.family, arg, observation.decision?.optionActions);
  return { actionId, request: requestOf(row.family, arg) };
}

// A number is a position. An object from the globals is the position of that object in its list: the list it came from
// must be the family's list, or the options when the family picks options.
function argumentOf(row: ActionFamily, raw: unknown): ActionArg | undefined {
  if (raw === undefined || typeof raw === "number" || typeof raw === "string") {
    return raw;
  }
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError(row.family + " takes an object from the globals, an index or a value");
  }
  const object = raw as Record<string, unknown>;
  const list = object.list;
  const index = object.index;
  if (typeof list !== "string" || typeof index !== "number") {
    throw new TypeError(row.family + " takes an object from the globals, an index or a value");
  }
  const picksOptions = list === "options" && (row.list === "options" || row.optionIndexed === true);
  if (row.list === null || (list !== row.list && !picksOptions)) {
    throw new TypeError(row.family + " takes an object from " + (row.list ?? "no list"));
  }
  return index;
}

function requestOf(family: string, arg: ActionArg | undefined): AbilityRequest | null {
  if (typeof arg !== "number") {
    return null;
  }
  switch (family) {
    case "play_hand":
      return { kind: "play", index: arg };
    case "activate_play":
      return { kind: "exploit", zone: "play_pile", index: arg };
    case "activate_opponent_play":
      return { kind: "exploit", zone: "foe_play_pile", index: arg };
    case "activate_relic":
      return { kind: "activate_relic", index: arg };
    case "activate_charm":
      return { kind: "activate_charm", index: arg };
    default:
      return null;
  }
}

function observeView(observation: Observation): JsonRecord {
  return snakeRecord({
    settled: observation.settled,
    seq: observation.seq,
    phase: observation.phase,
    realtime: observation.realtime === null ? null : { ...observation.realtime, history: observation.realtime.history ?? null },
    eventState: observation.eventState,
    dialogue: observation.dialogue,
  });
}

function isMemoryOp(value: unknown): value is MemoryOp {
  return typeof value === "string" && (MEMORY_OPS as readonly string[]).includes(value);
}

function endError(ended: RunEnd): Error {
  return ended.kind === "over"
    ? namedError("RunOver", "the run is over: " + ended.outcome)
    : namedError("RunStopped", "the run was stopped");
}

function runEndText(ended: RunEnd): string {
  return ended.kind === "over" ? "run over: " + ended.outcome : "run stopped";
}

function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

// The stack lines of the script: the guest's own frames, not the prelude's.
function guestStack(stack: string): string[] {
  return stack
    .split("\n")
    .map(line => line.trim())
    .filter(line => line.startsWith("at ") && !line.includes(PRELUDE_SOURCE_URL))
    .slice(0, MAX_STACK_LINES);
}
