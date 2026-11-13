// The Direction agent (docs/architecture.md section 5.16): two conversations with the player's model that review the run and
// give the player one direction. The director drafts it from the statistics; with memory on, the memory reviewer checks the
// draft against the memories and its direction is final. This module builds the conversations, runs their tools and records
// each request as a turn. It does not send requests itself: the loop passes in `complete`, which counts the usage and cost
// and emits the viewer events. The loop also passes the memory store (null when memory is off), a record callback and a
// clock, so the module can be tested with a fake model.
import type { ChatMessage, ChatRequest, ChatResult, ToolCall, ToolSpec } from "../chat/types.js";
import { isAlwaysMemory } from "../memory/conditions.js";
import type { MemoryStore } from "../memory/store.js";
import type { Memory } from "../memory/types.js";
import type { JsonRecord, JsonValue, Observation, Phase } from "../protocol/index.js";
import type { AgentConfig } from "./config.js";
import type { ActRecord, TurnRecord, TurnUsage } from "./loop.js";
import { modelObservation } from "./model-view.js";
import { alwaysMemoriesSection, directorIndexSection, fullMemoryIndexSection } from "./prompt.js";
import { sampleMemories, searchMemories, type SearchModel, type SearchReply } from "./memory-search.js";

export const SEARCH_MEMORIES = "search_memories";
export const READ_MEMORIES = "read_memories";
export const GIVE_DIRECTION = "give_direction";

// The first line of the director's request. The viewer and the stub model tell it by its system prompt, not by this line.
export const DIRECTION_REQUEST_HEADING = "## Direction request";

// The first line of the memory reviewer's request.
export const DIRECTION_REVIEW_REQUEST_HEADING = "## Direction review request";

// The most characters of memory text one tool result carries (search_memories and read_memories).
export const TOOL_RESULT_CHARS = 30000;

// The text of the system prompt files of the director, of the memory reviewer and of the memory search (direction.promptFiles,
// direction.reviewPromptFiles and direction.searchPromptFile, read by the caller).
export interface DirectionPrompts {
  system: string;
  review: string;
  search: string;
}

// What the loop knows when it asks for a direction.
export interface DirectionRequest {
  // The decision the direction is given before, and its phase.
  seq: number;
  phase: Phase;
  // The observation the decision was asked on. Only its run state is shown to the director.
  observation: Observation;
  // The statistics report (RoundStatsTracker.report).
  report: string;
  // The latest run summary text, or null when the run has none yet.
  summary: string | null;
  // The directions given earlier in the run, oldest first.
  earlier: readonly string[];
}

// A given direction, with the note the loop shows when the memory review failed and the draft stands (null otherwise), or
// why there is none.
export type DirectionOutcome = { kind: "given"; text: string; note: string | null } | { kind: "none"; reason: string };

// Which request a call of deps.complete is: a director request, a memory reviewer request or a memory search request, and
// its number in the direction (all kinds share one count, so the viewer keys stay unique within a decision).
export interface RequestMeta {
  seq: number;
  kind: "direction" | "direction_review" | "memory_search";
  attempt: number;
}

export interface DirectionDeps {
  // The run's config: the model, reasoning effort, sampling and routing are the player's; direction holds the rest. The
  // memory search's requests take direction.searchReasoningEffort instead of the player's reasoning effort.
  config: AgentConfig;
  // The system prompts of the director, the memory reviewer and the memory search.
  prompts: DirectionPrompts;
  // The memory store, or null when memory is off. Without it the director has no memory tools and no memory sections.
  store: MemoryStore | null;
  // Sends one request. Resolves with the reply, or rejects when the request fails. The loop counts usage and cost.
  complete(request: ChatRequest, meta: RequestMeta): Promise<ChatResult>;
  // Stores one turn: each director request and each memory search request, after its reply or its failure.
  record(turn: TurnRecord): Promise<void>;
  // The clock, in milliseconds. It times a failed request, which has no latency of its own.
  now(): number;
  // A random number in [0, 1) for the sample of a search over every memory. Defaults to Math.random.
  random?: () => number;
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

// The kinds of conversation of a direction: the director's, and with memory on the memory reviewer's, which checks the
// director's draft against the memories.
type SessionKind = "direction" | "direction_review";

// One conversation to run: its kind (the turn kind of its requests), its system prompt and its first user message.
interface SessionSpec {
  kind: SessionKind;
  systemPrompt: string;
  userMessage: string;
}

// The attempts counted so far in one direction. Both conversations share it, so the viewer keys stay unique.
interface AttemptCounter {
  count: number;
}

// Runs the direction for one request and returns it, or why there is none. The director drafts the direction. With memory
// on, the memory reviewer then checks the draft against the memories, and its direction is final; when the review fails
// the draft stands, with a note. A failure (a request that fails, or a conversation that ends without give_direction) is a
// normal outcome, never a throw.
export async function runDirection(request: DirectionRequest, deps: DirectionDeps): Promise<DirectionOutcome> {
  const counter: AttemptCounter = { count: 0 };
  const draft = await runSession("direction", request, deps, counter, () => directionMessage(request, deps.store));
  const store = deps.store;
  if (draft.kind === "none" || store === null) {
    return draft;
  }
  const draftText = draft.text;
  const review = await runSession("direction_review", request, deps, counter, () =>
    reviewMessage(request, draftText, store, deps.config.direction.reviewSectionMaxChars),
  );
  if (review.kind === "given") {
    return review;
  }
  return { kind: "given", text: draftText, note: review.reason };
}

// Runs one conversation. Its user message is built here, so a failure in building it is a failure of that conversation.
async function runSession(
  kind: SessionKind,
  request: DirectionRequest,
  deps: DirectionDeps,
  counter: AttemptCounter,
  userMessage: () => string,
): Promise<DirectionOutcome> {
  try {
    const systemPrompt = kind === "direction" ? deps.prompts.system : deps.prompts.review;
    const spec: SessionSpec = { kind, systemPrompt, userMessage: userMessage() };
    return await new Conversation(spec, request, deps, counter).converse();
  } catch (error: unknown) {
    return { kind: "none", reason: `${partyOf(kind)} failed: ${describe(error)}` };
  }
}

// The party a conversation speaks for, as its reasons name it.
function partyOf(kind: SessionKind): string {
  return kind === "direction" ? "the director" : "the memory reviewer";
}

// The director's user message: the request marker, the run state, the events left on the floor, the statistics, the latest
// summary and the earlier directions (the sections the reviewer sees too), then the top-level memory index when memory is
// on. The index is the one the player sees, with a count of the notes below each note; the reviewer gets the full index
// and the always memories.
export function directionMessage(request: DirectionRequest, store: MemoryStore | null): string {
  const sections = [
    `${DIRECTION_REQUEST_HEADING}\n\nReview the player's run and answer by calling ${GIVE_DIRECTION}. The statistics are the evidence; the player's reasoning is not shown to you.`,
    ...directionSections(request).map((section) => section.text),
  ];
  if (store !== null) {
    sections.push(directorIndexSection(store.list()));
  }
  return sections.join("\n\n");
}

// The memory reviewer's user message: its request and task, every section of the director's message whose text is at most
// maxChars long (the longer ones are named, so the reviewer knows it has not seen them), the draft direction, the full
// memory index and the always memories.
export function reviewMessage(request: DirectionRequest, draft: string, store: MemoryStore, maxChars: number): string {
  const sections = directionSections(request);
  const shown = sections.filter((section) => section.text.length <= maxChars);
  const left = sections.filter((section) => section.text.length > maxChars);
  const memories = store.list();
  const parts = [
    `${DIRECTION_REVIEW_REQUEST_HEADING}\n\nCheck the draft direction against the memory notes, then answer by calling ${GIVE_DIRECTION} with the final direction for the player.`,
    ...shown.map((section) => section.text),
  ];
  if (left.length > 0) {
    const names = left.map((section) => section.heading).join("; ");
    parts.push(`Left out for length (over ${String(maxChars)} characters): ${names}.`);
  }
  parts.push(
    ["## Draft direction", draft].join("\n\n"),
    fullMemoryIndexSection(memories),
    alwaysMemoriesSection(memories.filter((memory) => isAlwaysMemory(memory.conditions))),
  );
  return parts.join("\n\n");
}

// One part of the director's message: its text, which starts with its heading line, and that heading line.
export interface DirectionSection {
  heading: string;
  text: string;
}

// The parts of the director's message that the reviewer sees too: the run state, the events left on the floor, each part of
// the statistics report (cut at its heading lines), the latest summary and the earlier directions. The text of each part is
// the same in both.
export function directionSections(request: DirectionRequest): DirectionSection[] {
  const floor = floorSection(request);
  const texts = [runStateSection(request.observation), ...(floor === null ? [] : [floor]), ...splitReport(request.report)];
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
const RUN_STATE_KEYS = ["floor", "encounterCount", "hp", "maxHp", "chips", "deck", "relics", "luckyCharms"] as const;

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

function earlierSection(earlier: readonly string[]): string {
  if (earlier.length === 0) {
    return "## Earlier directions\n\n(none yet)";
  }
  return ["## Earlier directions", ...earlier.map((text, index) => `${String(index + 1)}. ${text}`)].join("\n\n");
}

const REMINDER = `Reply by calling ${GIVE_DIRECTION} with your direction. A reply without a tool call gives no direction.`;
const FORCED_NOTE = `Your tool rounds are used up. Call ${GIVE_DIRECTION} now with your direction; no other tool is available.`;
const GIVE_REFUSED = `${GIVE_DIRECTION} needs a direction: a non-empty string. Call it again with the direction.`;
const NO_MEMORY_TOOLS = "The memory tools are off in this run.";
const SEARCH_ARGUMENTS = `${SEARCH_MEMORIES} needs path (text; empty for a random sample of all memories) and criteria (text).`;
const READ_ARGUMENTS = `${READ_MEMORIES} needs paths: a list of memory paths.`;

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

// One conversation of the direction agent: its messages, the tool rounds, and the requests made so far. It ends with a
// give_direction call or with a failure.
class Conversation {
  private readonly spec: SessionSpec;
  private readonly request: DirectionRequest;
  private readonly deps: DirectionDeps;
  private readonly counter: AttemptCounter;
  private readonly store: MemoryStore | null;
  private readonly tools: readonly ToolSpec[];
  // The messages in order: the system prompt, the user message, then the replies and the tool results.
  private readonly messages: ChatMessage[];
  // The messages added since the last request. The next request's turn records them as what it appended.
  private fresh: ChatMessage[];

  constructor(spec: SessionSpec, request: DirectionRequest, deps: DirectionDeps, counter: AttemptCounter) {
    this.spec = spec;
    this.request = request;
    this.deps = deps;
    this.counter = counter;
    this.store = deps.store;
    this.tools = deps.store === null ? [GIVE_TOOL] : [SEARCH_TOOL, READ_TOOL, GIVE_TOOL];
    this.messages = [
      { role: "system", content: spec.systemPrompt },
      { role: "user", content: spec.userMessage },
    ];
    this.fresh = [...this.messages];
  }

  // The tool rounds: each reply that does not give the direction is one round. After maxToolRounds rounds the conversation is
  // asked once more with give_direction as its only tool. A reply with no tool call is reminded once, which also counts as a
  // round; a reply with no tool call after that, or after the forced request, gives no direction.
  async converse(): Promise<DirectionOutcome> {
    const maxRounds = this.deps.config.direction.maxToolRounds;
    const party = partyOf(this.spec.kind);
    let rounds = 0;
    let reminded = false;
    let forced = false;
    for (;;) {
      const reply = await this.askDirector(forced ? [GIVE_TOOL] : this.tools);
      this.add(assistantMessage(reply, this.deps.config.includeReasoningInHistory));
      const calls = reply.toolCalls;
      if (calls.length === 0) {
        if (forced || reminded) {
          return none(`${party} did not call ${GIVE_DIRECTION}`);
        }
        reminded = true;
        this.add({ role: "user", content: REMINDER });
      } else {
        const give = calls.find((call) => call.name === GIVE_DIRECTION);
        const text = give === undefined ? null : directionText(give.arguments);
        if (give !== undefined && text !== null) {
          return { kind: "given", text, note: null };
        }
        for (const call of calls) {
          const result = call === give ? GIVE_REFUSED : await this.runTool(call);
          this.add(toolMessage(call, result));
        }
        if (forced) {
          return none(`${party} gave no direction after its last tool round`);
        }
      }
      rounds += 1;
      if (rounds >= maxRounds) {
        forced = true;
        this.add({ role: "user", content: FORCED_NOTE });
      }
    }
  }

  private add(message: ChatMessage): void {
    this.messages.push(message);
    this.fresh.push(message);
  }

  // One request of this conversation over the whole conversation so far.
  private async askDirector(tools: readonly ToolSpec[]): Promise<ChatResult> {
    const appended = this.fresh;
    this.fresh = [];
    return this.send(this.spec.kind, [...this.messages], appended, tools);
  }

  // One request: sent through deps.complete and recorded as a turn, whether it gets a reply or fails. A failure is thrown on.
  private async send(
    kind: RequestMeta["kind"],
    messages: ChatMessage[],
    appended: ChatMessage[],
    tools: readonly ToolSpec[],
  ): Promise<ChatResult> {
    const { config } = this.deps;
    this.counter.count += 1;
    const meta: RequestMeta = { seq: this.request.seq, kind, attempt: this.counter.count };
    const request: ChatRequest = {
      model: config.model,
      messages,
      reasoningEffort: kind === "memory_search" ? config.direction.searchReasoningEffort : config.reasoningEffort,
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
      model: config.model,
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
      default:
        return `Unknown tool: ${call.name}. Call ${GIVE_DIRECTION} with your direction.`;
    }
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
    for (const path of new Set(paths)) {
      const memory = store.get(path);
      if (memory === null) {
        missing.push(path);
      } else {
        found.push(memory);
      }
    }
    return memoriesResult(found, missing);
  }

  // The model the memory search sends its requests through: no tools, the search's own messages, the same config.
  private searchModel(): SearchModel {
    return {
      complete: async (messages: readonly ChatMessage[]): Promise<SearchReply> => {
        const sent = [...messages];
        const result = await this.send("memory_search", sent, sent, []);
        return { text: result.content ?? "", usage: result.usage };
      },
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

// The direction in a give_direction call: its trimmed text, or null when it has none.
function directionText(text: string): string | null {
  const direction = argumentsRecord(parseArguments(text))?.direction;
  if (typeof direction !== "string" || direction.trim() === "") {
    return null;
  }
  return direction.trim();
}

function isJsonRecord(value: JsonValue | undefined): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
