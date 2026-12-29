// The Direction agent (docs/architecture.md section 5.16): up to two conversations with the player's model that run in
// parallel and give the player one direction. The director writes it from the statistics. With memory on, the memory auditor
// reads the game log, the run state and the notes the player is shown, and answers with a few notes to delete, shorten or
// fix; it never sees the director's draft or the statistics. Code merges the two (direction-merge.ts): the audit items go at
// the end of the director's longest list. This module builds the conversations, runs their tools and records each request as
// a turn. It does not send requests itself: the loop passes in `complete`, which counts the usage and cost and emits the
// viewer events. The loop also passes the memory store (null when memory is off), a record callback and a clock, so the
// module can be tested with a fake model.
import type { ChatMessage, ChatRequest, ChatResult, ToolCall, ToolSpec } from "../chat/types.js";
import { isAlwaysMemory } from "../memory/conditions.js";
import type { MemoryStore } from "../memory/store.js";
import type { Memory } from "../memory/types.js";
import type {
  CardView,
  Decision,
  HiddenCard,
  JsonRecord,
  JsonValue,
  Observation,
  OptionView,
  Phase,
  RoomView,
  TextOptionView,
} from "../protocol/index.js";
import type { AgentConfig, DirectionConfig, ReasoningEffort } from "./config.js";
import { mergeDirection } from "./direction-merge.js";
import type { ActRecord, TurnRecord, TurnUsage } from "./loop.js";
import { modelCardJson, modelCardsJson, modelObservation } from "./model-view.js";
import { directorIndexSection, fullMemoryIndexSection } from "./prompt.js";
import { sampleMemories, searchMemories, type SearchModel, type SearchReply } from "./memory-search.js";
import { PLAY_HAND_PREFIX } from "./stats.js";
import type { StoredFunction } from "./script-functions.js";

export const SEARCH_MEMORIES = "search_memories";
export const READ_MEMORIES = "read_memories";
export const GIVE_DIRECTION = "give_direction";
export const GIVE_MEMORY_AUDIT = "give_memory_audit";
export const READ_REASONING = "read_reasoning";

// The first line of the director's request. The viewer and the stub model tell it by its system prompt, not by this line.
export const DIRECTION_REQUEST_HEADING = "## Direction request";

// The first line of the memory auditor's request.
export const MEMORY_AUDIT_REQUEST_HEADING = "## Memory audit request";

// The most characters of memory text one tool result carries (search_memories and read_memories).
export const TOOL_RESULT_CHARS = 30000;

// The most characters of one decision's reasoning and answer that read_reasoning returns, and the most decisions one call reads.
export const DECISION_REASONING_CHARS = 6000;
const MAX_REASONING_SEQS = 10;

// The player's reasoning and answer text of one accepted script, as the director reads it through read_reasoning. Each is null
// when the reply had none. The functions are the stored functions the script used (functionsUsed). One script's acts share
// one object.
export interface PlayerReasoning {
  reasoning: string | null;
  content: string | null;
  functions: readonly StoredFunction[];
}

// The text of the system prompt files of the director, of the memory auditor and of the memory search (direction.promptFiles,
// direction.auditPromptFiles and direction.searchPromptFile, read by the caller).
export interface DirectionPrompts {
  system: string;
  audit: string;
  search: string;
}

// One accepted move of the player, as the memory auditor reads it: the decision, the label of the action taken, and the
// game's log entries for it.
export interface LoggedMove {
  seq: number;
  phase: Phase;
  label: string;
  log: string[];
}

// One decision the player made outside encounters, as the director reads it: the decision as it was offered, the run's
// floor, HP, chips and Advantage when it was asked (null outside a run), the action taken, and the game log lines of what it changed.
export interface PastDecision {
  seq: number;
  phase: Phase;
  run: { floor: string; hp: number; maxHp: number; chips: number; advantage: number } | null;
  decision: Decision;
  takenId: string;
  result: string[];
}

// One act of the player in an encounter when it could play at least two sleeve cards, or when the act is a sleeve play: the
// foe, the score and the Advantage it had, whether Advantage could be bought on command (a Bargaining Chip or Chipotle Pepper
// activation was offered), the sleeve cards it could play in hand order, and the action it took. The score is null while it
// is hidden (moon-shrouded).
export interface SleeveDecision {
  seq: number;
  foe: string;
  score: number | null;
  maxScore: number;
  advantage: number;
  buyable: boolean;
  cards: readonly CardView[];
  takenId: string;
  takenLabel: string;
}

// What the loop knows when it asks for a direction.
export interface DirectionRequest {
  // The decision the direction is given before, and its phase.
  seq: number;
  phase: Phase;
  // The observation the decision was asked on. Only its run state is shown to the director and the memory auditor.
  observation: Observation;
  // The statistics report (RoundStatsTracker.report). Only the director sees it.
  report: string;
  // The latest run summary text, or null when the run has none yet. Only the director sees it.
  summary: string | null;
  // The director's own earlier texts, oldest first (not the merged ones the player got). Only the director sees them.
  earlier: readonly string[];
  // The accepted moves since the last direction, oldest first. Only the memory auditor sees them.
  gameLog: readonly LoggedMove[];
  // How many moves the loop dropped from the front of gameLog for length. The memory auditor is told.
  gameLogDropped: number;
  // The paths of the notes the player loaded in this history segment (the loop's memoryLoaded). The memory auditor reads
  // their text, as the player's view of the memories.
  inView: readonly string[];
  // The player's decisions outside encounters since the last direction given, oldest first. Only the director sees them.
  decisions: readonly PastDecision[];
  // The player's acts in encounters since the last direction given, when it could play at least two sleeve cards or the act
  // was a sleeve play, oldest first. Only the director sees them.
  sleeveDecisions: readonly SleeveDecision[];
  // The run's deck when the decisions section starts: when the last direction was given, or the run's first deck before the
  // first direction. Only the director sees it. Null when unknown.
  startDeck: readonly CardView[] | null;
  // The player's reasoning and answer text of each accepted decision of the run, by decision seq. Only the director sees it,
  // through read_reasoning.
  reasoning: ReadonlyMap<number, PlayerReasoning>;
}

// A given direction (text is what the player gets: the director's text with the audit items merged in), with the
// director's own text (null when the director failed) and the notes the loop shows when one stage failed (empty
// otherwise); or why there is none.
export type DirectionOutcome =
  | { kind: "given"; text: string; directorText: string | null; notes: string[] }
  | { kind: "none"; reason: string };

// Which request a call of deps.complete is: a director request, a memory auditor request (stored as direction_review, so
// old runs replay unchanged), a memory search request of the director or one of the memory auditor, and its number in the
// direction (all kinds share one count, so the viewer keys stay unique within a decision).
export interface RequestMeta {
  seq: number;
  // The phase the decision was made in, as the request's turn record shows it.
  phase: Phase;
  kind: "direction" | "direction_review" | "memory_search" | "audit_search";
  attempt: number;
}

export interface DirectionDeps {
  // The run's config: the sampling, routing and stream are the player's, and so are the model and reasoning effort of a
  // request whose direction setting is null (directionRequestModel). direction holds the rest.
  config: AgentConfig;
  // The system prompts of the director, the memory auditor and the memory search.
  prompts: DirectionPrompts;
  // The memory store, or null when memory is off. Without it there is no memory auditor, and the director has no memory
  // tools and no memory sections.
  store: MemoryStore | null;
  // Sends one request. Resolves with the reply, or rejects when the request fails. The loop counts usage and cost. The
  // director's and the memory auditor's requests are in flight at the same time.
  complete(request: ChatRequest, meta: RequestMeta): Promise<ChatResult>;
  // Stores one turn: each director request, each memory auditor request and each memory search request, after its reply or
  // its failure.
  record(turn: TurnRecord): Promise<void>;
  // The clock, in milliseconds. It times a failed request, which has no latency of its own.
  now(): number;
  // A random number in [0, 1) for the sample of a search over every memory. Defaults to Math.random.
  random?: () => number;
  // Called with the request's seq when the director has ended (given or not) and the memory audit has not yet.
  waiting?: (seq: number) => void;
}

// Splits a summary-due threshold sequence into the prompt-token limits of the history segment. Each threshold fires once
// per segment: resetSegment (a summary reset) re-arms them all.
export class DirectionTrigger {
  private readonly limits: readonly number[];
  private readonly fired = new Set<number>();

  // thresholds are fractions of summarizeAtTokens, in ascending order (config direction.thresholds).
  constructor(thresholds: readonly number[], summarizeAtTokens: number) {
    this.limits = thresholds.map((threshold) => threshold * summarizeAtTokens);
  }

  // Marks every threshold the prompt tokens have reached. Returns true when one of them had not fired yet, so several
  // thresholds crossed by one reply make one direction.
  update(promptTokens: number): boolean {
    let due = false;
    for (const [index, limit] of this.limits.entries()) {
      if (promptTokens >= limit && !this.fired.has(index)) {
        this.fired.add(index);
        due = true;
      }
    }
    return due;
  }

  // Called at a summary reset: the history is new, so every threshold may fire again.
  resetSegment(): void {
    this.fired.clear();
  }
}

// The final tool of a conversation: the one call that ends it with what it gives (T). The director gives a string (the
// direction) and the memory auditor a list of strings (its items).
interface FinalTool<T> {
  spec: ToolSpec;
  // What the call gives, or null when its arguments are not acceptable.
  parse: (argumentsJson: string) => T | null;
  // The tool result that refuses a call whose arguments do not parse, so the model can call again.
  refused: string;
  // What the conversation gives, as a noun in its reasons ("direction", "audit").
  noun: string;
}

// One conversation to run: its turn kind (the memory auditor's is direction_review), the party it speaks for in reasons,
// the turn kind of its memory searches, its system prompt, its first user message, its tools and its final tool.
interface SessionSpec<T> {
  kind: "direction" | "direction_review";
  party: string;
  searchKind: "memory_search" | "audit_search";
  systemPrompt: string;
  userMessage: string;
  // Every tool of the conversation, the final tool included.
  tools: readonly ToolSpec[];
  final: FinalTool<T>;
}

// A conversation that ended without giving anything: the party's full reason ("the director failed: connection reset"), and
// the same without the party in front ("connection reset"), which the notes of a partial outcome use.
interface SessionFailure {
  kind: "none";
  reason: string;
  detail: string;
}

// How one conversation ended: with what it gives, or without.
type SessionResult<T> = { kind: "given"; value: T } | SessionFailure;

// The attempts counted so far in one direction. Both conversations share it, so the viewer keys stay unique. A request
// takes its number synchronously, so the count is safe while the two conversations are in flight together.
interface AttemptCounter {
  count: number;
}

// Runs the direction for one request and returns it, or why there is none. With memory on, the director and the memory
// auditor run at the same time: the auditor starts first and the director's text is merged with the audit's items (the
// outcome table is in combine). With memory off the director runs alone. A failure (a request that fails, or a conversation
// that ends without its final tool call) is a normal outcome, never a throw.
export async function runDirection(request: DirectionRequest, deps: DirectionDeps): Promise<DirectionOutcome> {
  const counter: AttemptCounter = { count: 0 };
  const store = deps.store;
  if (store === null) {
    const alone = await runSession(DIRECTOR_PARTY, request, deps, counter, () => directorSpec(request, deps));
    return alone.kind === "given"
      ? { kind: "given", text: alone.value, directorText: alone.value, notes: [] }
      : none(alone.reason);
  }
  // Whether the audit has ended. It is an object field, not a local, because a closure sets it.
  const audit = { settled: false };
  // Neither session rejects (runSession catches everything), so the audit cannot become an unhandled rejection while the
  // director is awaited.
  const auditing = runSession(AUDITOR_PARTY, request, deps, counter, () => auditorSpec(request, deps, store)).then(
    (result): SessionResult<string[]> => {
      audit.settled = true;
      return result;
    },
  );
  const director = await runSession(DIRECTOR_PARTY, request, deps, counter, () => directorSpec(request, deps));
  if (!audit.settled) {
    try {
      deps.waiting?.(request.seq);
    } catch {
      // A failing callback must not lose the audit.
    }
  }
  return combine(director, await auditing);
}

// The outcome of the two conversations:
//   director given, audit given:        the director's text with the audit items merged in, no notes
//   director given, audit failed:       the director's text, with a note on the audit
//   director failed, audit with items:  the items as bullets, with a note on the director
//   director failed, audit empty or failed: none, with both reasons
function combine(director: SessionResult<string>, audit: SessionResult<string[]>): DirectionOutcome {
  if (director.kind === "given") {
    if (audit.kind === "given") {
      const text = mergeDirection(director.value, audit.value) ?? director.value;
      return { kind: "given", text, directorText: director.value, notes: [] };
    }
    return {
      kind: "given",
      text: director.value,
      directorText: director.value,
      notes: [`the memory audit failed: ${audit.detail}`],
    };
  }
  if (audit.kind === "given") {
    const text = mergeDirection(null, audit.value);
    if (text === null) {
      return none(`${director.reason}; ${AUDITOR_PARTY} had nothing to add`);
    }
    return { kind: "given", text, directorText: null, notes: [`the director failed: ${director.detail}`] };
  }
  return none(`${director.reason}; ${audit.reason}`);
}

const DIRECTOR_PARTY = "the director";
const AUDITOR_PARTY = "the memory auditor";

// Runs one conversation. Its spec, and with it its user message, is built here, so a failure in building it is a failure of
// that conversation.
async function runSession<T>(
  party: string,
  request: DirectionRequest,
  deps: DirectionDeps,
  counter: AttemptCounter,
  build: () => SessionSpec<T>,
): Promise<SessionResult<T>> {
  try {
    return await new Conversation(build(), request, deps, counter).converse();
  } catch (error: unknown) {
    return failure(party, describe(error), true);
  }
}

// A conversation that gave nothing. failed is true for a request that failed (the reason reads "<party> failed: <detail>"),
// false for a conversation that ended without its final tool call ("<party> <detail>").
function failure(party: string, detail: string, failed: boolean): SessionFailure {
  return { kind: "none", reason: failed ? `${party} failed: ${detail}` : `${party} ${detail}`, detail };
}

// The director's conversation: the full memory tools with memory on, only the final tool without.
function directorSpec(request: DirectionRequest, deps: DirectionDeps): SessionSpec<string> {
  return {
    kind: "direction",
    party: DIRECTOR_PARTY,
    searchKind: "memory_search",
    systemPrompt: deps.prompts.system,
    userMessage: directionMessage(request, deps.store, deps.config.direction),
    tools: deps.store === null ? [READ_REASONING_TOOL, GIVE_TOOL] : [SEARCH_TOOL, READ_TOOL, READ_REASONING_TOOL, GIVE_TOOL],
    final: { spec: GIVE_TOOL, parse: directionText, refused: GIVE_REFUSED, noun: "direction" },
  };
}

// The memory auditor's conversation. Its turns are stored as direction_review and its searches as audit_search.
function auditorSpec(request: DirectionRequest, deps: DirectionDeps, store: MemoryStore): SessionSpec<string[]> {
  return {
    kind: "direction_review",
    party: AUDITOR_PARTY,
    searchKind: "audit_search",
    systemPrompt: deps.prompts.audit,
    userMessage: auditMessage(request, store, deps.config.direction.auditLogChars),
    tools: [SEARCH_TOOL, READ_TOOL, GIVE_AUDIT_TOOL],
    final: { spec: GIVE_AUDIT_TOOL, parse: auditItems, refused: AUDIT_REFUSED, noun: "audit" },
  };
}

// The rendered-character caps of the director's message sections, from the direction config.
export type DirectionLogLimits = Pick<DirectionConfig, "decisionLogChars" | "sleeveLogChars">;

// The director's user message: the request marker, the run state, the events left on the floor, the statistics, the player's
// decisions outside encounters (at most decisionLogChars rendered characters of them), the player's sleeve decisions (at most
// sleeveLogChars), the latest summary and the director's earlier texts, then the top-level memory index when memory is on. The
// index is the one the player sees, with a count of the notes below each note.
export function directionMessage(request: DirectionRequest, store: MemoryStore | null, limits: DirectionLogLimits): string {
  const sections = [
    `${DIRECTION_REQUEST_HEADING}\n\nReview the player's run and answer by calling ${GIVE_DIRECTION}. The statistics are the evidence; the player's reasoning is not shown to you, but it can be read on demand with ${READ_REASONING}.`,
    ...directionSections(request, limits).map((section) => section.text),
  ];
  if (store !== null) {
    sections.push(directorIndexSection(store.list(), store.links()));
  }
  return sections.join("\n\n");
}

// The memory auditor's user message: its request and task, the run state, the game log since the last direction (the
// newest moves that fit in logChars rendered characters), the full text of the notes in the player's view (the always notes,
// then the ones the player loaded, each read from the store now) and the full memory index. It has no statistics, no
// summary, no earlier directions and no draft: the auditor judges the notes, not the direction.
export function auditMessage(request: DirectionRequest, store: MemoryStore, logChars: number): string {
  const memories = store.list();
  return [
    `${MEMORY_AUDIT_REQUEST_HEADING}\n\nCheck the notes the player is shown against the run and the game log, then answer by calling ${GIVE_MEMORY_AUDIT} with at most 4 items: the notes to delete, shorten or fix, and why.`,
    runStateSection(request.observation),
    gameLogSection(request, logChars),
    viewNotesSection(request.inView, memories, store),
    fullMemoryIndexSection(memories, store.links()),
  ].join("\n\n");
}

// One logged move as text: "#<seq> <phase>: <label>", then one "- " line per log entry (the continuation lines of an entry
// with newlines indented under it, as resultSection does), or "- (no messages)" when the move has no log.
export function renderLoggedMove(move: LoggedMove): string {
  const lines =
    move.log.length === 0 ? ["- (no messages)"] : move.log.map((entry) => `- ${entry.split("\n").join("\n  ")}`);
  return [`#${String(move.seq)} ${move.phase}: ${move.label}`, ...lines].join("\n");
}

// The separator between two moves of the game log section.
const MOVE_GAP = "\n\n";

// The newest moves whose rendered texts fit in maxChars when joined by a blank line, oldest first. The moves left out are
// the oldest ones, and may be all of them when the newest one alone is too long.
export function keepNewestMoves(moves: readonly LoggedMove[], maxChars: number): LoggedMove[] {
  return keepNewest(moves, renderLoggedMove, maxChars, MOVE_GAP);
}

// The newest items whose rendered texts fit in maxChars when joined by gap, oldest first. The items left out are the oldest
// ones, and may be all of them when the newest one alone is too long.
function keepNewest<T>(items: readonly T[], render: (item: T) => string, maxChars: number, gap: string): T[] {
  const kept: T[] = [];
  let size = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    const added = render(item).length + (kept.length === 0 ? 0 : gap.length);
    if (size + added > maxChars) {
      break;
    }
    size += added;
    kept.unshift(item);
  }
  return kept;
}

// The oldest items whose rendered texts fit in maxChars when joined by gap, oldest first. The items left out are the newest
// ones, and may be all of them when the oldest one alone is too long.
function keepOldest<T>(items: readonly T[], render: (item: T) => string, maxChars: number, gap: string): T[] {
  const kept: T[] = [];
  let size = 0;
  for (const item of items) {
    const added = render(item).length + (kept.length === 0 ? 0 : gap.length);
    if (size + added > maxChars) {
      break;
    }
    size += added;
    kept.push(item);
  }
  return kept;
}

// The game log section of the audit message: the newest moves that fit in logChars, under a line that counts the moves
// left out (the loop's dropped ones and the ones that did not fit).
function gameLogSection(request: DirectionRequest, logChars: number): string {
  const kept = keepNewestMoves(request.gameLog, logChars);
  const left = request.gameLogDropped + request.gameLog.length - kept.length;
  const parts = ["## Game log since the last direction"];
  if (left > 0) {
    parts.push(`(${String(left)} earlier ${left === 1 ? "move" : "moves"} left out for length)`);
  } else if (kept.length === 0) {
    parts.push("(no moves yet)");
  }
  return [...parts, ...kept.map(renderLoggedMove)].join(MOVE_GAP);
}

// The notes the player sees: the always notes first, then the ones it loaded (the paths of inView, each once), each in the
// store now. A loaded path that no longer exists is left out.
function viewNotesSection(inView: readonly string[], memories: readonly Memory[], store: MemoryStore): string {
  const notes = memories.filter((memory) => isAlwaysMemory(memory.conditions));
  const listed = new Set(notes.map((memory) => memory.path));
  for (const path of inView) {
    if (listed.has(path)) {
      continue;
    }
    listed.add(path);
    const memory = store.get(path);
    if (memory !== null) {
      notes.push(memory);
    }
  }
  const heading = "## Notes in the player's view";
  return notes.length === 0 ? `${heading}\n\n(none)` : [heading, ...notes.map(memoryBlock)].join("\n\n");
}

// One part of the director's message: its text, which starts with its heading line, and that heading line.
export interface DirectionSection {
  heading: string;
  text: string;
}

// The parts of the director's message: the run state, the events left on the floor, each part of the statistics report (cut
// at its heading lines), the player's decisions outside encounters (decisionsSection, at most decisionLogChars rendered
// characters), the player's sleeve decisions (sleeveSection, at most sleeveLogChars), the latest summary and the director's
// earlier texts.
export function directionSections(request: DirectionRequest, limits: DirectionLogLimits): DirectionSection[] {
  const floor = floorSection(request);
  const texts = [runStateSection(request.observation), ...(floor === null ? [] : [floor]), ...splitReport(request.report)];
  texts.push(decisionsSection(request, limits.decisionLogChars));
  texts.push(sleeveSection(request, limits.sleeveLogChars));
  if (request.summary !== null) {
    texts.push(["## Latest run summary", request.summary].join("\n\n"));
  }
  texts.push(earlierSection(request.earlier));
  return texts.map((text) => ({ heading: text.split("\n", 1)[0] ?? "", text }));
}

// A line that starts a part of the statistics report: a ## or ### heading.
const REPORT_HEADING = /^#{2,3} /;

// The statistics report cut before each heading line, every part with trailing blank lines dropped. The parts join back to
// the report with blank lines between them.
function splitReport(report: string): string[] {
  const parts: string[][] = [];
  for (const line of report.split("\n")) {
    if (parts.length === 0 || REPORT_HEADING.test(line)) {
      parts.push([line]);
    } else {
      parts[parts.length - 1]?.push(line);
    }
  }
  return parts.map((lines) => lines.join("\n").trimEnd()).filter((text) => text !== "");
}

// The keys of the run state the director sees. The rest of the run (the seed, the room) is left out.
const RUN_STATE_KEYS = ["floor", "encounterCount", "hp", "maxHp", "chips", "advantage", "deck", "relics", "luckyCharms"] as const;

// The run's state as the model view shows it (compact cards, the decks shown), without the encounter. Null in no run.
function runStateSection(observation: Observation): string {
  const run = modelObservation({ ...observation, encounter: null }, { decks: true, piles: false, sleeve: false }).run;
  if (!isJsonRecord(run)) {
    return "## Run state\n\n(no run in progress)";
  }
  const shown: JsonRecord = {};
  for (const key of RUN_STATE_KEYS) {
    shown[key] = run[key] ?? null;
  }
  const json = JSON.stringify(shown);
  const lines = ["## Run state", "```json", json, "```"];
  if (!FORESIGHT_TEXT.test(json)) {
    lines.push(NO_FORESIGHT_NOTE);
  }
  return lines.join("\n");
}

// A card, charm or relic whose text names foresight can reveal the player's `nextDraw`. Without one in the run, the
// player never sees it, so the director must not point the player at it.
const FORESIGHT_TEXT = /foresight/i;
const NO_FORESIGHT_NOTE =
  "The player has nothing with foresight, so it can't see `nextDraw` (the top card of the draw pile). Don't tell it to check `nextDraw`.";

// The room types the floor section leaves out: the markers at either end of the floor and the screens that are not rooms.
const HIDDEN_FLOOR_TYPES = new Set(["start_of_floor", "win_screen", "interface"]);

// The room types that are fights. The floor section leaves them out of both lists: a fight is not an event.
const FIGHT_TYPES = new Set(["opponent", "boss"]);

// The events left on the floor, as the director reads them. Certain: the fixed rooms from the slot at encounterCount on, in
// order (a fight, the markers and the screens left out). Possible: run.floorEvents, the events an undecided slot can still
// hold, from the game's own selection rule, counted by the undecided slots from encounterCount on. The slot at encounterCount
// is the room in progress and is marked "now", except on the room choice, where it is not entered yet. Null when there is no
// run or no floor rooms (the player never sees this section; model-view.ts drops them).
export function floorSection(request: DirectionRequest): string | null {
  const run = request.observation.run;
  const rooms = run?.floorRooms ?? [];
  if (run === null || rooms.length === 0) {
    return null;
  }
  const certain: string[] = [];
  let undecided = 0;
  for (const [index, room] of rooms.entries()) {
    if (index < run.encounterCount) {
      continue;
    }
    if (room === null) {
      undecided += 1;
    } else if (!HIDDEN_FLOOR_TYPES.has(room.type) && !FIGHT_TYPES.has(room.type)) {
      const now = index === run.encounterCount && request.phase !== "room_choice";
      certain.push(`- ${now ? "now: " : ""}${room.name}`);
    }
  }
  const heading = `## Events left on this floor (${run.floor})`;
  const certainPart = certain.length === 0 ? "Certain: none." : ["Certain, in order:", ...certain].join("\n");
  const possible = (run.floorEvents ?? []).map((room) => `- ${room.name}`);
  const noun = undecided === 1 ? "room" : "rooms";
  const possibleHeading = `Possible: some, all or none of these will come, in the ${String(undecided)} ${noun} not picked yet (each at most once):`;
  const possiblePart = undecided === 0 || possible.length === 0 ? "Possible: none." : [possibleHeading, ...possible].join("\n");
  return [heading, certainPart, possiblePart].join("\n\n");
}

const SLEEVE_HEADING = "## Sleeve decisions since the last direction";
const SLEEVE_INTRO =
  "The player's acts in encounters when it could play at least two sleeve cards, and every sleeve card it played, oldest first: its score, the cards it could play, and what it did. A card's full JSON is given when it first appears or has changed; after that, only its name and value.";
// The separator between two sleeve decision blocks of the sleeve section.
const SLEEVE_GAP = "\n\n";

// The player's sleeve decisions since the last direction given, as the director reads them, oldest first. When their blocks
// (joined by a blank line) exceed maxChars rendered characters, the largest block that is not a sleeve play is left out, again
// and again, until the rest fit (on a tie the oldest goes first). The blocks of sleeve plays are always kept, even alone over
// the limit. A line after the intro names the blocks left out by their seqs, so the director can still read their reasoning.
// With no sleeve decision, "(none)". Only the heading, the intro and the left-out line are outside the count.
export function sleeveSection(request: DirectionRequest, maxChars: number): string {
  if (request.sleeveDecisions.length === 0) {
    return [SLEEVE_HEADING, "(none)"].join("\n\n");
  }
  const decisions = request.sleeveDecisions;
  const kept = [...decisions];
  while (joinedLength(sleeveBlocks(kept)) > maxChars) {
    const index = largestDroppableIndex(kept);
    if (index === null) {
      break;
    }
    kept.splice(index, 1);
  }
  const dropped = decisions.filter((sleeve) => !kept.includes(sleeve));
  const parts = [SLEEVE_HEADING, SLEEVE_INTRO];
  if (dropped.length > 0) {
    const seqs = dropped.map((sleeve) => `#${String(sleeve.seq)}`).join(", ");
    const noun = dropped.length === 1 ? "decision" : "decisions";
    parts.push(`(${String(dropped.length)} largest ${noun} without a sleeve play left out for length: ${seqs})`);
  }
  return [...parts, ...sleeveBlocks(kept)].join("\n\n");
}

// The index of the largest block that is not a sleeve play, each rendered on its own (on a tie the oldest, the first index).
// Null when every block is a sleeve play.
function largestDroppableIndex(decisions: readonly SleeveDecision[]): number | null {
  let largest: number | null = null;
  let largestLength = -1;
  for (const [index, sleeve] of decisions.entries()) {
    if (sleeve.takenId.startsWith(PLAY_HAND_PREFIX)) {
      continue;
    }
    const length = joinedLength(sleeveBlocks([sleeve]));
    if (length > largestLength) {
      largest = index;
      largestLength = length;
    }
  }
  return largest;
}

// The rendered length of texts joined by the sleeve gap.
function joinedLength(texts: readonly string[]): number {
  return texts.join(SLEEVE_GAP).length;
}

// The blocks of sleeve decisions, rendered in order. A card's compact JSON is printed the first time its name shows and again
// when a card of that name shows with another JSON (a Wild Card's changing number does not count, see sleeveCardLine); the
// record of the JSON last printed per name is shared by the blocks, so a block rendered on its own prints every card in full.
function sleeveBlocks(decisions: readonly SleeveDecision[]): string[] {
  const printed = new Map<string, string>();
  return decisions.map((sleeve) => sleeveBlock(sleeve, printed));
}

// One sleeve decision as the director reads it: its header with the score and the Advantage (the score is "hidden by The Moon
// XVIII" while the game hides it), the playable cards in hand order, and the action taken.
function sleeveBlock(sleeve: SleeveDecision, printed: Map<string, string>): string {
  const score =
    sleeve.score === null
      ? `score hidden by The Moon XVIII (max ${String(sleeve.maxScore)})`
      : `score ${String(sleeve.score)}/${String(sleeve.maxScore)}`;
  const buyable = sleeve.buyable ? " (buyable)" : "";
  const header = `#${String(sleeve.seq)} vs ${sleeve.foe}: ${score}, Advantage ${String(sleeve.advantage)}${buyable}`;
  const cards = sleeve.cards.map((card) => sleeveCardLine(card, printed));
  return [header, "Could play:", ...cards, `Took: ${sleeve.takenLabel}`].join("\n");
}

// The line of Wild Card's hover text that gives the value it would have when played, e.g. "Currently: 6" (it can be negative).
const WILD_CARD_CURRENT = /^Currently: (-?\d+)$/m;

// One playable card of a sleeve block: its name and compact JSON when that JSON was not the last one printed for the name,
// otherwise its name and value (or its name alone when the value is null). A Wild Card's value when played replaces its own
// value in the short form, and a change of that number alone does not print the JSON again: the JSON is compared with the
// number left out, while the printed JSON keeps it.
function sleeveCardLine(card: CardView, printed: Map<string, string>): string {
  const label = cardLabel(card);
  const json = modelCardJson(card);
  const playedValue = wildCardPlayedValue(card);
  const key = playedValue === null ? json : modelCardJson(withoutPlayedValue(card));
  if (printed.get(label) !== key) {
    printed.set(label, key);
    return `  ${label} ${json}`;
  }
  if (playedValue !== null) {
    return `  ${label} (${String(playedValue)} when played)`;
  }
  return card.value === null ? `  ${label}` : `  ${label} (${String(card.value)})`;
}

// The value a Wild Card would have when played, from its "Currently" line. Null when the card has no such line.
function wildCardPlayedValue(card: CardView): number | null {
  const match = WILD_CARD_CURRENT.exec(card.text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

// The card with the number of its "Currently" line left out of its text.
function withoutPlayedValue(card: CardView): CardView {
  return { ...card, text: card.text.replace(WILD_CARD_CURRENT, "Currently:") };
}

function earlierSection(earlier: readonly string[]): string {
  if (earlier.length === 0) {
    return "## Earlier directions\n\n(none yet)";
  }
  return ["## Earlier directions", ...earlier.map((text, index) => `${String(index + 1)}. ${text}`)].join("\n\n");
}

const DECISIONS_HEADING = "## Decisions outside encounters since the last direction";
const DECISIONS_INTRO = "The player's decisions off the table, oldest first: what it was offered and its pick, marked (taken).";
// The separator between two decision blocks of the decisions section.
const DECISION_GAP = "\n\n";

// The player's decisions outside encounters since the last direction given, as the director reads them: the deck at the start
// of them (when known), the oldest of them whose blocks fit in maxChars rendered characters (the blocks joined by a blank
// line) and a line that counts the later ones left out. With no decision, "(none)". Only the heading, the intro, the start
// deck and the left-out line are outside the count. Every card is shown as its compact JSON, so no card text is listed apart.
export function decisionsSection(request: DirectionRequest, maxChars: number): string {
  if (request.decisions.length === 0) {
    return [DECISIONS_HEADING, "(none)"].join("\n\n");
  }
  const kept = keepOldest(request.decisions, decisionBlock, maxChars, DECISION_GAP);
  const left = request.decisions.length - kept.length;
  const startDeck = request.startDeck === null ? [] : [startDeckBlock(request.startDeck)];
  const parts = [DECISIONS_HEADING, DECISIONS_INTRO, ...startDeck, ...kept.map(decisionBlock)];
  if (left > 0) {
    parts.push(`(${String(left)} later ${left === 1 ? "decision" : "decisions"} left out for length)`);
  }
  return parts.join("\n\n");
}

// The deck at the start of the decisions section: "Deck at the start (<N> cards):" and then the deck's compact JSON in a json
// block, in deck order. An empty deck's JSON is "[]".
function startDeckBlock(deck: readonly CardView[]): string {
  const heading = `Deck at the start (${String(deck.length)} ${deck.length === 1 ? "card" : "cards"}):`;
  return [heading, "```json", modelCardsJson(deck), "```"].join("\n");
}

// One decision as the director reads it: its header, the cards offered, the room and text options, the shown cards, the
// actions with the one taken marked, and the result. A part with nothing to show is left out.
function decisionBlock(past: PastDecision): string {
  const { decision } = past;
  const lines = [decisionHeader(past), ...cardsLines(past)];
  const options = optionLines(decision.options ?? []);
  if (options.length > 0) {
    lines.push("Options:", ...options);
  }
  for (const block of decision.shownCards ?? []) {
    lines.push(`${block.label}:`, ...block.cards.map((card) => `  ${cardLabel(card)} ${modelCardJson(card)}`));
  }
  lines.push("Actions:", ...decision.actions.map((action) => `  - ${action.label}${action.id === past.takenId ? " (taken)" : ""}`));
  if (past.result.length > 0) {
    lines.push(`Result: ${past.result.join("; ")}`);
  }
  return lines.join("\n");
}

// The header of a decision block: "#seq phase (floor, HP hp/maxHp, chips chips, advantage advantage): prompt", without the parenthesis
// outside a run.
function decisionHeader(past: PastDecision): string {
  const { run } = past;
  const where =
    run === null ? "" : ` (${run.floor}, HP ${String(run.hp)}/${String(run.maxHp)}, ${String(run.chips)} chips, ${String(run.advantage)} advantage)`;
  return `#${String(past.seq)} ${past.phase}${where}: ${past.decision.prompt}`;
}

// The cards of a decision: a "Cards:" line, then one line per card option in order, numbered from 1, as "  <i>. <name> <json>"
// (the name is "(no name)" for a used tarot slot), and "  <i>. (hidden)" for a hidden option. Empty when the decision offers
// no card and no hidden option.
function cardsLines(past: PastDecision): string[] {
  const entries = (past.decision.options ?? []).flatMap((option): string[] => {
    const shape = optionShape(option);
    if (shape.kind === "hidden") {
      return ["(hidden)"];
    }
    return shape.kind === "card" ? [`${cardLabel(shape.card)} ${modelCardJson(shape.card)}`] : [];
  });
  if (entries.length === 0) {
    return [];
  }
  return ["Cards:", ...entries.map((entry, index) => `  ${String(index + 1)}. ${entry}`)];
}

// The room and text options of a decision, one line each: "  - <name> (<type>)" for a room, "  - <name>: <text>" for a text
// option, with the newlines of its text as spaces. A text option's cards follow it, one line each, indented under it. Hidden
// options are not listed here.
function optionLines(options: readonly OptionView[]): string[] {
  const lines: string[] = [];
  for (const option of options) {
    const shape = optionShape(option);
    if (shape.kind === "room") {
      lines.push(`  - ${shape.room.name} (${shape.room.type})`);
    } else if (shape.kind === "text") {
      lines.push(`  - ${shape.text.name}: ${oneLine(shape.text.text)}`);
      for (const card of shape.text.cards ?? []) {
        lines.push(`      ${cardLabel(card)} ${modelCardJson(card)}`);
      }
    }
  }
  return lines;
}

// The name of a card as the decision shows it: "(no name)" for a card with an empty name (a used tarot slot).
function cardLabel(card: CardView): string {
  return card.name === "" ? "(no name)" : card.name;
}

// The kind of an option view: a hidden card, a card, a room, or a text option (which has a name and a text, and no suit or type).
type OptionShape =
  | { kind: "hidden" }
  | { kind: "card"; card: CardView }
  | { kind: "room"; room: RoomView }
  | { kind: "text"; text: TextOptionView };

function optionShape(option: OptionView): OptionShape {
  if (isHiddenOption(option)) {
    return { kind: "hidden" };
  }
  if (isCardOption(option)) {
    return { kind: "card", card: option };
  }
  if (isRoomOption(option)) {
    return { kind: "room", room: option };
  }
  return { kind: "text", text: option };
}

function isHiddenOption(option: OptionView): option is HiddenCard {
  return "hidden" in option;
}

// A card option, which has a suit (a room has a type and a text option neither).
function isCardOption(option: OptionView): option is CardView {
  return "suit" in option;
}

function isRoomOption(option: OptionView): option is RoomView {
  return "type" in option;
}

// The text with each newline as a space, so an entry stays on one line.
function oneLine(text: string): string {
  return text.split("\n").join(" ");
}

// What a conversation says to a reply with no tool call, and to the last request of its tool rounds, naming its final tool.
function reminderText(final: FinalTool<unknown>): string {
  return `Reply by calling ${final.spec.name} with your ${final.noun}. A reply without a tool call gives no ${final.noun}.`;
}

function forcedNote(final: FinalTool<unknown>): string {
  return `Your tool rounds are used up. Call ${final.spec.name} now with your ${final.noun}; no other tool is available.`;
}

const GIVE_REFUSED = `${GIVE_DIRECTION} needs a direction: a non-empty string. Call it again with the direction.`;
const AUDIT_REFUSED = `${GIVE_MEMORY_AUDIT} needs items: a list of strings, empty when every note is fine. Call it again with your audit.`;
const NO_MEMORY_TOOLS = "The memory tools are off in this run.";
const SEARCH_ARGUMENTS = `${SEARCH_MEMORIES} needs path (text; empty for a random sample of all memories) and criteria (text).`;
const READ_ARGUMENTS = `${READ_MEMORIES} needs paths: a list of memory paths.`;
const REASONING_ARGUMENTS = `${READ_REASONING} needs seqs: a list of decision numbers (the #N in the statistics).`;
// The most tool calls one reply runs: a backstop against a flood of searches. The most seen in 377 normal replies was 6.
const MAX_TOOL_CALLS_PER_REPLY = 8;
const DUPLICATE_CALL = "Skipped: a duplicate of an earlier call in this reply.";
const NOT_RUN_CALL = `Not run: at most ${String(MAX_TOOL_CALLS_PER_REPLY)} tool calls run per reply. Search fewer things at a time.`;

const SEARCH_TOOL: ToolSpec = {
  name: SEARCH_MEMORIES,
  description:
    "Find the memories under a path that match the criteria. Each match comes with its path, title and full text. " +
    "The path names a memory: its child memories at any depth are searched; empty searches a random sample of all memories.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "The memory whose descendants to search; empty for a random sample of all memories." },
      criteria: { type: "string", description: "What the memories must say or be about." },
    },
    required: ["path", "criteria"],
    additionalProperties: false,
  },
};

const READ_TOOL: ToolSpec = {
  name: READ_MEMORIES,
  description: "Read the full text of the memories at the given paths.",
  parameters: {
    type: "object",
    properties: {
      paths: { type: "array", items: { type: "string" }, description: "The paths of the memories to read." },
    },
    required: ["paths"],
    additionalProperties: false,
  },
};

const READ_REASONING_TOOL: ToolSpec = {
  name: READ_REASONING,
  description:
    "Read the player's reasoning and answer for each decision, by its number (the #N in the statistics), with the stored functions its script used. " +
    `At most ${String(MAX_REASONING_SEQS)} numbers per call.`,
  parameters: {
    type: "object",
    properties: {
      seqs: { type: "array", items: { type: "integer" }, description: "The decision numbers to read." },
    },
    required: ["seqs"],
    additionalProperties: false,
  },
};

const GIVE_TOOL: ToolSpec = {
  name: GIVE_DIRECTION,
  description: "Give the player your direction. This ends the review: call it once, when you are done.",
  parameters: {
    type: "object",
    properties: {
      direction: { type: "string", description: "The direction for the player: short, prioritized, no move-by-move advice." },
    },
    required: ["direction"],
    additionalProperties: false,
  },
};

const GIVE_AUDIT_TOOL: ToolSpec = {
  name: GIVE_MEMORY_AUDIT,
  description: "Your audit: at most 4 items, most important first; an empty list when every note is fine. Call it once, when you are done.",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: { type: "string" },
        description: "The notes to delete, shorten or fix, one item each, with the path and why.",
      },
    },
    required: ["items"],
    additionalProperties: false,
  },
};

// One conversation of the direction agent: its messages, the tool rounds, and the requests made so far. It ends with a call
// of its final tool (give_direction or give_memory_audit) or with a failure.
class Conversation<T> {
  private readonly spec: SessionSpec<T>;
  private readonly request: DirectionRequest;
  private readonly deps: DirectionDeps;
  private readonly counter: AttemptCounter;
  private readonly store: MemoryStore | null;
  // The messages in order: the system prompt, the user message, then the replies and the tool results.
  private readonly messages: ChatMessage[];
  // The messages added since the last request. The next request's turn records them as what it appended.
  private fresh: ChatMessage[];

  constructor(spec: SessionSpec<T>, request: DirectionRequest, deps: DirectionDeps, counter: AttemptCounter) {
    this.spec = spec;
    this.request = request;
    this.deps = deps;
    this.counter = counter;
    this.store = deps.store;
    this.messages = [
      { role: "system", content: spec.systemPrompt },
      { role: "user", content: spec.userMessage },
    ];
    this.fresh = [...this.messages];
  }

  // The tool rounds: each reply that does not call the final tool (with acceptable arguments) is one round. After
  // maxToolRounds rounds the conversation is asked once more with the final tool as its only tool. A reply with no tool call
  // is reminded once, which also counts as a round; a reply with no tool call after that, or after the forced request,
  // gives nothing.
  async converse(): Promise<SessionResult<T>> {
    const maxRounds = this.deps.config.direction.maxToolRounds;
    const { party, final } = this.spec;
    let rounds = 0;
    let reminded = false;
    let forced = false;
    for (;;) {
      const reply = await this.ask(forced ? [final.spec] : this.spec.tools);
      this.add(assistantMessage(reply, this.deps.config.includeReasoningInHistory));
      const calls = reply.toolCalls;
      if (calls.length === 0) {
        if (forced || reminded) {
          return failure(party, `did not call ${final.spec.name}`, false);
        }
        reminded = true;
        this.add({ role: "user", content: reminderText(final) });
      } else {
        const give = calls.find((call) => call.name === final.spec.name);
        const value = give === undefined ? null : final.parse(give.arguments);
        if (give !== undefined && value !== null) {
          return { kind: "given", value };
        }
        await this.answerCalls(calls, give);
        if (forced) {
          return failure(party, `gave no ${final.noun} after its last tool round`, false);
        }
      }
      rounds += 1;
      if (rounds >= maxRounds) {
        forced = true;
        this.add({ role: "user", content: forcedNote(final) });
      }
    }
  }

  private add(message: ChatMessage): void {
    this.messages.push(message);
    this.fresh.push(message);
  }

  // Answers each call of a reply with one tool message, in order. The final tool's call gets its refusal. A call identical to
  // an earlier one in the reply is skipped, and after MAX_TOOL_CALLS_PER_REPLY calls run, the rest are not run.
  private async answerCalls(calls: readonly ToolCall[], give: ToolCall | undefined): Promise<void> {
    const seen = new Set<string>();
    let ran = 0;
    for (const call of calls) {
      if (call === give) {
        this.add(toolMessage(call, this.spec.final.refused));
        continue;
      }
      const key = JSON.stringify([call.name, call.arguments]);
      if (seen.has(key)) {
        this.add(toolMessage(call, DUPLICATE_CALL));
        continue;
      }
      seen.add(key);
      if (ran === MAX_TOOL_CALLS_PER_REPLY) {
        this.add(toolMessage(call, NOT_RUN_CALL));
        continue;
      }
      ran += 1;
      this.add(toolMessage(call, await this.runTool(call)));
    }
  }

  // One request of this conversation over the whole conversation so far.
  private async ask(tools: readonly ToolSpec[]): Promise<ChatResult> {
    const appended = this.fresh;
    this.fresh = [];
    return this.send(this.spec.kind, [...this.messages], appended, tools);
  }

  // One request: sent through deps.complete and recorded as a turn, whether it gets a reply or fails. A failure is thrown on.
  // The attempt number is taken before the first await, so the two conversations never share one.
  private async send(
    kind: RequestMeta["kind"],
    messages: ChatMessage[],
    appended: ChatMessage[],
    tools: readonly ToolSpec[],
  ): Promise<ChatResult> {
    const { config } = this.deps;
    this.counter.count += 1;
    const meta: RequestMeta = { seq: this.request.seq, phase: this.request.phase, kind, attempt: this.counter.count };
    const { model, reasoningEffort } = directionRequestModel(config, kind);
    const request: ChatRequest = {
      model,
      messages,
      reasoningEffort,
      maxOutputTokens: config.direction.maxOutputTokens,
      temperature: config.temperature,
      providerRouting: config.providerRouting,
      tools,
      stream: config.stream,
    };
    const base: TurnBase = {
      kind,
      seq: this.request.seq,
      phase: this.request.phase,
      attempt: meta.attempt,
      model,
      historyLength: messages.length,
      appended,
      memoryLoaded: [],
    };
    const started = this.deps.now();
    let result: ChatResult;
    try {
      result = await this.deps.complete(request, meta);
    } catch (error: unknown) {
      await this.deps.record(failedTurn(base, describe(error), this.deps.now() - started));
      throw error;
    }
    await this.deps.record(answeredTurn(base, result));
    return result;
  }

  // The tool result of one call. A bad argument or an unknown tool is a result the director can read, not a failure.
  private async runTool(call: ToolCall): Promise<string> {
    const args = parseArguments(call.arguments);
    switch (call.name) {
      case SEARCH_MEMORIES:
        return this.search(args);
      case READ_MEMORIES:
        return this.read(args);
      case READ_REASONING:
        // Only the director has the tool; the memory auditor's call is an unknown tool.
        return this.spec.kind === "direction" ? this.readReasoning(args) : this.unknownTool(call.name);
      default:
        return this.unknownTool(call.name);
    }
  }

  private unknownTool(name: string): string {
    return `Unknown tool: ${name}. Call ${this.spec.final.spec.name} with your ${this.spec.final.noun}.`;
  }

  // The player's reasoning and answer text of the decisions named. Bad arguments are answered with their help text.
  private readReasoning(args: unknown): string {
    const seqs = seqsArguments(args);
    if (seqs === null) {
      return REASONING_ARGUMENTS;
    }
    return reasoningResult(seqs, this.request.reasoning);
  }

  // Finds the memories under a path that match the criteria. An empty path searches a random sample of every memory with
  // text (sampleMemories, within searchSampleChars); a path searches all of its descendants. A failed search is a result,
  // and the director carries on.
  private async search(args: unknown): Promise<string> {
    const input = searchArguments(args);
    if (input === null) {
      return SEARCH_ARGUMENTS;
    }
    const store = this.store;
    if (store === null) {
      return NO_MEMORY_TOOLS;
    }
    const all = store.descendants(input.path);
    const label = input.path === "" ? "any path" : `"${input.path}"`;
    if (all.length === 0) {
      return `No memories under ${label}.`;
    }
    const sampled = input.path === "";
    const withText = all.filter((memory) => memory.text.length > 0);
    const memories = sampled
      ? sampleMemories(withText, this.deps.config.direction.searchSampleChars, this.deps.random ?? Math.random)
      : all;
    const notes = sampled ? [sampleNote(memories.length, withText.length)] : [];
    try {
      const found = await searchMemories(memories, input.criteria, {
        model: this.searchModel(),
        systemPrompt: this.deps.prompts.search,
        chunkChars: this.deps.config.direction.searchChunkChars,
      });
      const matches = found.paths.flatMap((path) => memories.filter((memory) => memory.path === path));
      if (matches.length === 0) {
        return [...notes, `No memory under ${label} matches "${input.criteria}".`].join("\n\n");
      }
      return [...notes, `Matches (${String(matches.length)}):`, memoriesResult(matches, [])].join("\n\n");
    } catch (error: unknown) {
      return [...notes, `The search failed: ${describe(error)}`].join("\n\n");
    }
  }

  // The full text of the memories at the given paths. Unknown paths are named.
  private read(args: unknown): string {
    const paths = pathsArguments(args);
    if (paths === null) {
      return READ_ARGUMENTS;
    }
    const store = this.store;
    if (store === null) {
      return NO_MEMORY_TOOLS;
    }
    const found: Memory[] = [];
    const missing: string[] = [];
    // A link and its target are one note: each resolved path is returned once.
    const foundPaths = new Set<string>();
    for (const path of new Set(paths)) {
      const memory = store.get(path);
      if (memory === null) {
        missing.push(path);
      } else if (!foundPaths.has(memory.path)) {
        foundPaths.add(memory.path);
        found.push(memory);
      }
    }
    return memoriesResult(found, missing);
  }

  // The model the memory search sends its requests through: no tools, the search's own messages, the same config. Its
  // requests are of this conversation's search kind.
  private searchModel(): SearchModel {
    return {
      complete: async (messages: readonly ChatMessage[]): Promise<SearchReply> => {
        const sent = [...messages];
        const result = await this.send(this.spec.searchKind, sent, sent, []);
        return { text: result.content ?? "", usage: result.usage };
      },
    };
  }
}

// The model and reasoning effort of one request of the direction agent, by its kind. The director's and the memory auditor's
// requests take their own model and effort from the direction block, each falling back to the player's when null. The
// memory search's requests (either kind) take the search model, falling back to the player's model, and the search's own
// reasoning effort, which is never null.
export function directionRequestModel(
  config: AgentConfig,
  kind: RequestMeta["kind"],
): { model: string; reasoningEffort: ReasoningEffort } {
  const { direction } = config;
  switch (kind) {
    case "direction":
      return {
        model: direction.model ?? config.model,
        reasoningEffort: direction.reasoningEffort ?? config.reasoningEffort,
      };
    case "direction_review":
      return {
        model: direction.auditModel ?? config.model,
        reasoningEffort: direction.auditReasoningEffort ?? config.reasoningEffort,
      };
    case "memory_search":
    case "audit_search":
      return {
        model: direction.searchModel ?? config.model,
        reasoningEffort: direction.searchReasoningEffort,
      };
  }
}

// The fields every turn of the director shares.
type TurnBase = Pick<TurnRecord, "kind" | "seq" | "phase" | "attempt" | "model" | "historyLength" | "appended" | "memoryLoaded">;

const NOT_ATTEMPTED: ActRecord = { result: "not_attempted" };

function answeredTurn(base: TurnBase, result: ChatResult): TurnRecord {
  const usage: TurnUsage = {
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    cachedTokens: result.usage.cachedTokens,
    costUsd: result.usage.costUsd,
  };
  const record: TurnRecord = {
    ...base,
    content: result.content,
    reasoning: result.reasoning,
    finishReason: result.finishReason,
    usage,
    latencyMs: result.latencyMs,
    provider: result.provider,
    generationId: result.generationId,
    chosenActionId: null,
    parseError: null,
    modelError: null,
    act: NOT_ATTEMPTED,
    memoryOps: [],
  };
  if (result.toolCalls.length > 0) {
    record.toolCalls = result.toolCalls.map((call) => ({ name: call.name, arguments: call.arguments }));
  }
  return record;
}

function failedTurn(base: TurnBase, modelError: string, latencyMs: number): TurnRecord {
  return {
    ...base,
    content: null,
    reasoning: null,
    finishReason: null,
    usage: null,
    latencyMs,
    provider: null,
    generationId: null,
    chosenActionId: null,
    parseError: null,
    modelError,
    act: NOT_ATTEMPTED,
    memoryOps: [],
  };
}

function assistantMessage(reply: ChatResult, includeReasoning: boolean): ChatMessage {
  const message: ChatMessage = { role: "assistant", content: reply.content ?? "" };
  if (includeReasoning && reply.reasoning !== null) {
    message.reasoning = reply.reasoning;
  }
  if (reply.toolCalls.length > 0) {
    message.toolCalls = reply.toolCalls;
  }
  return message;
}

// The tool message that answers one call. The call id is kept only when the provider supplied one.
function toolMessage(call: ToolCall, content: string): ChatMessage {
  const message: ChatMessage = { role: "tool", content, toolName: call.name };
  if (call.id !== "") {
    message.toolCallId = call.id;
  }
  return message;
}

// The first line of a search over every memory's result: how much of the memories it covered.
function sampleNote(sampled: number, total: number): string {
  return `Searched a random sample of ${String(sampled)} of ${String(total)} memories (path was empty); for performance reasons, don't repeat the search.`;
}

// The memories as a tool result: one block each, in order, within TOOL_RESULT_CHARS. The ones that do not fit are named,
// and so are the paths that matched no memory.
function memoriesResult(memories: readonly Memory[], missing: readonly string[]): string {
  const blocks: string[] = [];
  let size = 0;
  let dropped: Memory[] = [];
  for (const [index, memory] of memories.entries()) {
    const block = memoryBlock(memory);
    if (size + block.length > TOOL_RESULT_CHARS) {
      dropped = memories.slice(index);
      break;
    }
    blocks.push(block);
    size += block.length + BLOCK_GAP.length;
  }
  const notes: string[] = [];
  if (dropped.length > 0) {
    notes.push(
      `Not shown, the result is capped at ${String(TOOL_RESULT_CHARS)} characters: ${dropped.map((memory) => memory.path).join(", ")}.`,
    );
  }
  if (missing.length > 0) {
    notes.push(`No memory at: ${missing.join(", ")}.`);
  }
  return [...blocks, ...notes].join("\n\n");
}

const BLOCK_GAP = "\n\n";

function memoryBlock(memory: Memory): string {
  const text = memory.text === "" ? "(no text)" : memory.text;
  return `### ${memory.path}: ${memory.title}\n\n${text}`;
}

// The reasoning of the decisions named, within TOOL_RESULT_CHARS, then the stored functions the shown blocks used. The decisions
// that share one reasoning object (one script made several acts) share one block, at the place of the first one asked. The
// decisions with no reasoning recorded are named, and so are the blocks that do not fit, the decisions past the per-call limit
// and the functions that do not fit in what the blocks leave.
function reasoningResult(seqs: readonly number[], reasoning: ReadonlyMap<number, PlayerReasoning>): string {
  const asked = seqs.slice(0, MAX_REASONING_SEQS);
  const { groups, missing } = groupReasoning(asked, reasoning);
  const blocks: string[] = [];
  const shown: ReasoningGroup[] = [];
  const dropped: number[] = [];
  let size = 0;
  for (const group of groups) {
    const block = reasoningBlock(group.seqs, group.entry);
    if (size + block.length > TOOL_RESULT_CHARS) {
      dropped.push(...group.seqs);
      continue;
    }
    blocks.push(block);
    shown.push(group);
    size += block.length + BLOCK_GAP.length;
  }
  const functions = functionsResult(shown, size);
  const notes: string[] = [];
  if (missing.length > 0) {
    notes.push(`No reasoning recorded for: ${seqList(missing)}.`);
  }
  if (dropped.length > 0) {
    notes.push(`Not shown, the result is capped at ${String(TOOL_RESULT_CHARS)} characters: ${seqList(dropped)}.`);
  }
  const unread = seqs.slice(MAX_REASONING_SEQS);
  if (unread.length > 0) {
    notes.push(`Not read, at most ${String(MAX_REASONING_SEQS)} decisions are read per call: ${seqList(unread)}.`);
  }
  if (functions.skipped.length > 0) {
    notes.push(
      `Stored functions not shown, the result is capped at ${String(TOOL_RESULT_CHARS)} characters: ${functions.skipped.join(", ")}.`,
    );
  }
  const functionPart = functions.text === null ? [] : [functions.text];
  return [...blocks, ...functionPart, ...notes].join("\n\n");
}

// The decisions that share one reasoning object, with that object.
interface ReasoningGroup {
  entry: PlayerReasoning;
  seqs: number[];
}

// The decisions asked that have reasoning, grouped by the reasoning object they share, in the order of their first decision.
// The ones with no reasoning recorded are in missing.
function groupReasoning(
  seqs: readonly number[],
  reasoning: ReadonlyMap<number, PlayerReasoning>,
): { groups: ReasoningGroup[]; missing: number[] } {
  const groups: ReasoningGroup[] = [];
  const byEntry = new Map<PlayerReasoning, ReasoningGroup>();
  const missing: number[] = [];
  for (const seq of seqs) {
    const entry = reasoning.get(seq);
    if (entry === undefined) {
      missing.push(seq);
      continue;
    }
    const group = byEntry.get(entry);
    if (group === undefined) {
      const created: ReasoningGroup = { entry, seqs: [seq] };
      byEntry.set(entry, created);
      groups.push(created);
    } else {
      group.seqs.push(seq);
    }
  }
  return { groups, missing };
}

const FUNCTIONS_HEADING = "## Stored functions the scripts used";

// The stored functions the shown blocks used, one block per distinct name and source, in order of first use, each with the
// decisions that use that version. The blocks come after a heading, within TOOL_RESULT_CHARS less the size of the decision
// blocks; a block that does not fit is skipped, and the smaller ones after it may still be shown. The text is null when no
// function is shown, and skipped names the functions that were left out.
function functionsResult(
  shown: readonly ReasoningGroup[],
  size: number,
): { text: string | null; skipped: string[] } {
  const uses = new Map<string, { fn: StoredFunction; seqs: number[] }>();
  for (const group of shown) {
    for (const fn of group.entry.functions) {
      const key = JSON.stringify([fn.name, fn.source]);
      const use = uses.get(key) ?? { fn, seqs: [] };
      use.seqs.push(...group.seqs);
      uses.set(key, use);
    }
  }
  const blocks: string[] = [];
  const skipped: string[] = [];
  let used = size;
  for (const { fn, seqs } of uses.values()) {
    const block = functionBlock(fn, seqs);
    const heading = blocks.length === 0 ? FUNCTIONS_HEADING.length + BLOCK_GAP.length : 0;
    if (used + heading + block.length > TOOL_RESULT_CHARS) {
      if (!skipped.includes(fn.name)) {
        skipped.push(fn.name);
      }
      continue;
    }
    used += heading + block.length + BLOCK_GAP.length;
    blocks.push(block);
  }
  return { text: blocks.length === 0 ? null : [FUNCTIONS_HEADING, ...blocks].join("\n\n"), skipped };
}

// One stored function as a block: its name and the decisions that use it, then its source in a js block.
function functionBlock(fn: StoredFunction, seqs: readonly number[]): string {
  return `### ${fn.name} (used by ${seqList(seqs)})\n\n\`\`\`js\n${fn.source}\n\`\`\``;
}

// One decision's reasoning as a block, headed by its decision numbers: the reasoning ("(none recorded)" when there is none),
// then the answer text when there is one. A block longer than DECISION_REASONING_CHARS keeps its end (the conclusion and the
// answer), with a note of how much was shown.
function reasoningBlock(seqs: readonly number[], entry: PlayerReasoning): string {
  const sections = [`Reasoning:\n${entry.reasoning ?? "(none recorded)"}`];
  if (entry.content !== null) {
    sections.push(`Answer:\n${entry.content}`);
  }
  const body = sections.join("\n\n");
  const shown =
    body.length <= DECISION_REASONING_CHARS
      ? body
      : `(Truncated: the last ${String(DECISION_REASONING_CHARS)} of ${String(body.length)} characters shown.)\n\n${body.slice(-DECISION_REASONING_CHARS)}`;
  return `### ${seqList(seqs)}\n\n${shown}`;
}

// The decision numbers as a list: "#3, #4".
function seqList(seqs: readonly number[]): string {
  return seqs.map((seq) => `#${String(seq)}`).join(", ");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function none(reason: string): DirectionOutcome {
  return { kind: "none", reason };
}

// The arguments of a tool call, parsed. Null when they are not JSON.
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function argumentsRecord(args: unknown): Record<string, unknown> | null {
  return typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
}

function searchArguments(args: unknown): { path: string; criteria: string } | null {
  const record = argumentsRecord(args);
  if (record === null || typeof record.path !== "string" || typeof record.criteria !== "string") {
    return null;
  }
  const criteria = record.criteria.trim();
  return criteria === "" ? null : { path: record.path.trim(), criteria };
}

function pathsArguments(args: unknown): string[] | null {
  const record = argumentsRecord(args);
  const paths = record?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((path): path is string => typeof path === "string")) {
    return null;
  }
  return paths;
}

// The decision numbers of a read_reasoning call: a non-empty list of whole numbers, each once, in the order given. Null when
// seqs is not such a list.
function seqsArguments(args: unknown): number[] | null {
  const seqs = argumentsRecord(args)?.seqs;
  if (!Array.isArray(seqs) || seqs.length === 0 || !seqs.every((seq): seq is number => Number.isInteger(seq) && seq > 0)) {
    return null;
  }
  return [...new Set(seqs)];
}

// The direction in a give_direction call: its trimmed text, or null when it has none.
function directionText(text: string): string | null {
  const direction = argumentsRecord(parseArguments(text))?.direction;
  if (typeof direction !== "string" || direction.trim() === "") {
    return null;
  }
  return direction.trim();
}

// The items in a give_memory_audit call: each trimmed, the empty ones dropped. Null when items is not a list of strings.
function auditItems(text: string): string[] | null {
  const items = argumentsRecord(parseArguments(text))?.items;
  if (!Array.isArray(items) || !items.every((item): item is string => typeof item === "string")) {
    return null;
  }
  return items.map((item) => item.trim()).filter((item) => item !== "");
}

function isJsonRecord(value: JsonValue | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
