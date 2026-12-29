import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatRequest, ChatResult } from "../chat/types.js";
import type { CardView } from "../protocol/index.js";
import { MemoryStore } from "../memory/store.js";
import { modelCardJson } from "./model-view.js";
import type { TurnRecord } from "./loop.js";
import {
  DIRECTION_REQUEST_HEADING,
  DirectionTrigger,
  GIVE_DIRECTION,
  GIVE_MEMORY_AUDIT,
  DECISION_REASONING_CHARS,
  MEMORY_AUDIT_REQUEST_HEADING,
  READ_MEMORIES,
  READ_REASONING,
  SEARCH_MEMORIES,
  auditMessage,
  decisionsSection,
  directionMessage,
  directionRequestModel,
  directionSections,
  floorSection,
  keepNewestMoves,
  renderLoggedMove,
  runDirection,
  sleeveSection,
  type DirectionDeps,
  type DirectionOutcome,
  type DirectionRequest,
  type LoggedMove,
  type PastDecision,
  type PlayerReasoning,
  type RequestMeta,
  type SleeveDecision,
} from "./direction.js";
import type { DirectionConfig } from "./config.js";
import { renderMemory } from "./memory-search.js";
import { ENABLED_DIRECTION_CONFIG, callReply, cardView, makeObservation, reply, runState, testConfig } from "./test-support.js";

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`no item at index ${String(index)}`);
  }
  return item;
}

function lastMessage(request: ChatRequest): ChatMessage {
  return at(request.messages, request.messages.length - 1);
}

type Kind = RequestMeta["kind"];

// A reply that resolves only after its gate opens.
interface Held {
  gate: Promise<void>;
  result: ChatResult | Error;
}

type Scripted = ChatResult | Error | Held;

// The scripted replies of each kind of request, in order: the director's, the memory auditor's (stored as direction_review),
// and the memory searches of the director and of the memory auditor. An Error reply makes that request fail.
interface Replies {
  director?: Scripted[];
  auditor?: Scripted[];
  directorSearch?: Scripted[];
  auditorSearch?: Scripted[];
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function newGate(): Gate {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function held(gate: Gate, result: ChatResult | Error): Held {
  return { gate: gate.promise, result };
}

// Lets every pending promise chain run, so a test can look at a direction that is still in flight.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function settle(result: ChatResult | Error): Promise<ChatResult> {
  return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
}

// A give_direction call, and a give_memory_audit call.
function give(direction: string): ChatResult {
  return callReply(GIVE_DIRECTION, { direction });
}

function audit(...items: string[]): ChatResult {
  return callReply(GIVE_MEMORY_AUDIT, { items });
}

interface Harness {
  deps: DirectionDeps;
  requests: ChatRequest[];
  metas: RequestMeta[];
  turns: TurnRecord[];
  // The seq of every call of deps.waiting.
  waits: number[];
  requestsOf(kind: Kind): ChatRequest[];
  turnsOf(kind: Kind): TurnRecord[];
}

// A direction with a fake model. The director, the memory auditor and the two memory searches run at the same time, so the
// model answers by the kind of the request: each kind has its own queue of replies, taken in order. With a store and no
// auditor replies, the memory auditor gives an empty audit.
function harness(
  replies: Replies,
  options: { store?: MemoryStore | null; direction?: Partial<DirectionConfig>; random?: () => number } = {},
): Harness {
  const store = options.store ?? null;
  const queues = new Map<Kind, Scripted[]>([
    ["direction", [...(replies.director ?? [])]],
    ["direction_review", [...(replies.auditor ?? (store === null ? [] : [audit()]))]],
    ["memory_search", [...(replies.directorSearch ?? [])]],
    ["audit_search", [...(replies.auditorSearch ?? [])]],
  ]);
  const requests: ChatRequest[] = [];
  const metas: RequestMeta[] = [];
  const turns: TurnRecord[] = [];
  const waits: number[] = [];
  const deps: DirectionDeps = {
    config: testConfig({ direction: { ...ENABLED_DIRECTION_CONFIG, ...options.direction } }),
    prompts: { system: "DIRECTOR SYSTEM", audit: "AUDIT SYSTEM", search: "SEARCH SYSTEM" },
    store,
    complete: (request, meta) => {
      requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
      metas.push(meta);
      const next = queues.get(meta.kind)?.shift();
      if (next === undefined) {
        return Promise.reject(new Error(`no ${meta.kind} reply left`));
      }
      if (next instanceof Error || !("gate" in next)) {
        return settle(next);
      }
      return next.gate.then(() => settle(next.result));
    },
    record: (turn) => {
      turns.push(turn);
      return Promise.resolve();
    },
    now: () => 0,
    random: options.random ?? Math.random,
    waiting: (seq) => {
      waits.push(seq);
    },
  };
  return {
    deps,
    requests,
    metas,
    turns,
    waits,
    requestsOf: (kind) => requests.filter((item, index) => at(metas, index).kind === kind),
    turnsOf: (kind) => turns.filter((turn) => turn.kind === kind),
  };
}

// The first line of a search over every memory's result, for a store of `total` memories all sampled.
function sampleLine(sampled: number, total: number): string {
  return `Searched a random sample of ${String(sampled)} of ${String(total)} memories (path was empty); for performance reasons, don't repeat the search.`;
}

// A store of count memories under notes/, m1 to mN, each with a short text.
function storeOf(count: number): MemoryStore {
  const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
  for (let index = 1; index <= count; index += 1) {
    store.apply(
      { op: "save", path: `notes/m${String(index)}`, title: `Memory ${String(index)}`, text: `Text ${String(index)}.`, conditions: [] },
      { runId: null, model: null },
    );
  }
  return store;
}

function directionRequest(overrides: Partial<DirectionRequest> = {}): DirectionRequest {
  return {
    seq: 7,
    phase: "encounter",
    observation: makeObservation(7, ["a"], { run: runState("floor 2", 3, { hp: 12, advantage: 2 }) }),
    report: "## Round statistics\n(statistics)",
    summary: null,
    earlier: [],
    gameLog: [],
    gameLogDropped: 0,
    inView: [],
    decisions: [],
    sleeveDecisions: [],
    startDeck: null,
    reasoning: new Map(),
    ...overrides,
  };
}

// A store with one memory about bluffing, under notes/.
function memoryStore(): MemoryStore {
  const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
  store.apply(
    { op: "save", path: "notes/bluff", title: "Bluffing", text: "The foe folds to bluffs at low HP.", conditions: [] },
    { runId: null, model: null },
  );
  return store;
}

function move(seq: number, label: string, log: string[] = []): LoggedMove {
  return { seq, phase: "encounter", label, log };
}

describe("DirectionTrigger", () => {
  // Thresholds 0.375, 0.625 and 0.875 of 800 prompt tokens: 300, 500 and 700.
  const thresholds = [0.375, 0.625, 0.875];

  it("is due once at each threshold, when prompt tokens first reach it", () => {
    const trigger = new DirectionTrigger(thresholds, 800);
    expect(trigger.update(100)).toBe(false);
    expect(trigger.update(300)).toBe(true);
    expect(trigger.update(310)).toBe(false);
    expect(trigger.update(500)).toBe(true);
    expect(trigger.update(650)).toBe(false);
    expect(trigger.update(700)).toBe(true);
    expect(trigger.update(900)).toBe(false);
  });

  it("is due once when one reply crosses several thresholds", () => {
    const trigger = new DirectionTrigger(thresholds, 800);
    expect(trigger.update(750)).toBe(true);
    expect(trigger.update(790)).toBe(false);
  });

  it("re-arms every threshold at a segment reset", () => {
    const trigger = new DirectionTrigger(thresholds, 800);
    expect(trigger.update(310)).toBe(true);
    trigger.resetSegment();
    expect(trigger.update(310)).toBe(true);
  });
});

describe("runDirection with memory off", () => {
  it("gives the trimmed direction of a give_direction call, offering only that tool and running no audit", async () => {
    const h = harness({ director: [give("  Play safer.  ")] });
    const outcome = await runDirection(directionRequest(), h.deps);
    expect(outcome).toEqual({ kind: "given", text: "Play safer.", directorText: "Play safer.", notes: [] });

    const [first] = h.requests;
    expect(first?.tools.map((tool) => tool.name)).toEqual([READ_REASONING, GIVE_DIRECTION]);
    expect(first?.model).toBe("test/model");
    expect(first?.maxOutputTokens).toBe(ENABLED_DIRECTION_CONFIG.maxOutputTokens);
    expect(first?.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(at(first?.messages ?? [], 0).content).toBe("DIRECTOR SYSTEM");
    expect(at(first?.messages ?? [], 1).content.startsWith(DIRECTION_REQUEST_HEADING)).toBe(true);

    expect(h.metas).toEqual([{ seq: 7, phase: "encounter", kind: "direction", attempt: 1 }]);
    expect(h.turns.map((turn) => turn.kind)).toEqual(["direction"]);
    expect(h.turns[0]?.appended).toHaveLength(2);
    expect(h.turns[0]?.historyLength).toBe(2);
    expect(h.turns[0]?.toolCalls).toEqual([{ name: GIVE_DIRECTION, arguments: '{"direction":"  Play safer.  "}' }]);
  });

  it("reminds a reply with no tool call once, then gives up", async () => {
    const h = harness({ director: [reply("Just text."), reply("More text.")] });
    const outcome = await runDirection(directionRequest(), h.deps);
    expect(outcome).toEqual({ kind: "none", reason: `the director did not call ${GIVE_DIRECTION}` });
    expect(h.requests).toHaveLength(2);
    expect(lastMessage(at(h.requests, 1)).content).toContain(GIVE_DIRECTION);
  });

  it("takes a give that follows a reminder", async () => {
    const h = harness({ director: [reply("Thinking."), give("Go.")] });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
  });

  it("refuses a give with an empty direction and asks again", async () => {
    const h = harness({ director: [give("  "), give("Go.")] });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
    expect(lastMessage(at(h.requests, 1)).content).toContain("needs a direction");
  });

  it("asks once more with give_direction alone after the tool rounds are used up", async () => {
    const h = harness(
      { director: [callReply("unknown_tool", {}), callReply("unknown_tool", {}), give("Forced.")] },
      { direction: { maxToolRounds: 2 } },
    );
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "given",
      text: "Forced.",
      directorText: "Forced.",
      notes: [],
    });
    const forced = at(h.requests, 2);
    expect(forced.tools.map((tool) => tool.name)).toEqual([GIVE_DIRECTION]);
    expect(lastMessage(forced).content).toContain("tool rounds are used up");
    expect(lastMessage(forced).content).toContain(GIVE_DIRECTION);
  });

  it("answers an unknown tool by naming the tool to call", async () => {
    const h = harness({ director: [callReply("unknown_tool", {}), give("Go.")] });
    await runDirection(directionRequest(), h.deps);
    expect(lastMessage(at(h.requests, 1)).content).toBe("Unknown tool: unknown_tool. Call give_direction with your direction.");
  });

  it("gives none when the forced request gives no direction", async () => {
    const h = harness({ director: [callReply("unknown_tool", {}), callReply("unknown_tool", {}), reply("Text only.")] }, {
      direction: { maxToolRounds: 2 },
    });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: `the director did not call ${GIVE_DIRECTION}`,
    });
  });

  it("gives none when the forced request calls a tool but gives no direction", async () => {
    const h = harness(
      { director: [callReply("unknown_tool", {}), callReply("unknown_tool", {}), callReply("unknown_tool", {})] },
      { direction: { maxToolRounds: 2 } },
    );
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: "the director gave no direction after its last tool round",
    });
  });

  it("gives none when a request fails, and records the failed request", async () => {
    const h = harness({ director: [new Error("connection reset")] });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: "the director failed: connection reset",
    });
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0]?.modelError).toBe("connection reset");
    expect(h.turns[0]?.content).toBeNull();
  });

  it("never calls waiting", async () => {
    const h = harness({ director: [give("Go.")] });
    await runDirection(directionRequest(), h.deps);
    expect(h.waits).toEqual([]);
  });
});

describe("runDirection with memory on", () => {
  it("lets the director search and read memories while the memory auditor audits, and merges the items into the direction", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [
          callReply(SEARCH_MEMORIES, { path: "", criteria: "bluffing" }),
          callReply(READ_MEMORIES, { paths: ["notes/bluff"] }),
          give("Stop bluffing."),
        ],
        directorSearch: [reply('["notes/bluff"]')],
        auditor: [audit("Delete notes/bluff: it is wrong.")],
      },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "Stop bluffing.\n\n- Delete notes/bluff: it is wrong.",
      directorText: "Stop bluffing.",
      notes: [],
    });

    expect(h.turnsOf("direction")).toHaveLength(3);
    expect(h.turnsOf("memory_search")).toHaveLength(1);
    expect(h.turnsOf("direction_review")).toHaveLength(1);
    expect(h.turnsOf("audit_search")).toHaveLength(0);
    const director = h.requestsOf("direction");
    expect(at(director, 0).tools.map((tool) => tool.name)).toEqual([
      SEARCH_MEMORIES,
      READ_MEMORIES,
      READ_REASONING,
      GIVE_DIRECTION,
    ]);
    expect(at(h.requestsOf("direction_review"), 0).tools.map((tool) => tool.name)).toEqual([
      SEARCH_MEMORIES,
      READ_MEMORIES,
      GIVE_MEMORY_AUDIT,
    ]);

    const search = at(h.requestsOf("memory_search"), 0);
    expect(search.tools).toEqual([]);
    expect(at(search.messages, 0)).toEqual({ role: "system", content: "SEARCH SYSTEM" });

    // The director's second request ends with the search's matches, its third with the read memory.
    expect(lastMessage(at(director, 1)).content).toContain("notes/bluff");
    expect(lastMessage(at(director, 2)).content).toContain("### notes/bluff: Bluffing");
  });

  it("sends the memory auditor's searches as audit_search and records them so, apart from the director's", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [give("Go.")],
        auditor: [callReply(SEARCH_MEMORIES, { path: "notes", criteria: "bluffing" }), audit("Shorten notes/bluff.")],
        auditorSearch: [reply('["notes/bluff"]')],
      },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.\n\n- Shorten notes/bluff.", directorText: "Go.", notes: [] });

    expect(h.metas.filter((meta) => meta.kind === "audit_search")).toHaveLength(1);
    expect(h.metas.filter((meta) => meta.kind === "memory_search")).toHaveLength(0);
    expect(h.turns.map((turn) => turn.kind).sort()).toEqual(["audit_search", "direction", "direction_review", "direction_review"]);
    const search = at(h.requestsOf("audit_search"), 0);
    expect(search.tools).toEqual([]);
    expect(at(search.messages, 0)).toEqual({ role: "system", content: "SEARCH SYSTEM" });
    // The auditor's second request ends with the search's matches.
    expect(lastMessage(at(h.requestsOf("direction_review"), 1)).content).toContain("### notes/bluff: Bluffing");
  });

  it("records the memory auditor's turns as direction_review, with its own system prompt and its request", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [audit("Delete notes/bluff.")] }, { store });
    await runDirection(directionRequest(), h.deps);
    store.close();

    const request = at(h.requestsOf("direction_review"), 0);
    expect(at(request.messages, 0).content).toBe("AUDIT SYSTEM");
    expect(at(request.messages, 1).content.startsWith(MEMORY_AUDIT_REQUEST_HEADING)).toBe(true);
    const turn = at(h.turnsOf("direction_review"), 0);
    expect(turn.historyLength).toBe(2);
    expect(turn.appended).toHaveLength(2);
    expect(turn.toolCalls).toEqual([{ name: GIVE_MEMORY_AUDIT, arguments: '{"items":["Delete notes/bluff."]}' }]);
  });

  it("sends the memory auditor's first request first, and the director's request while the auditor's reply is still pending", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [give("Go.")], auditor: [held(hold, audit("Delete notes/bluff."))] }, { store });
    const running = runDirection(directionRequest(), h.deps);
    await flush();
    expect(h.metas).toEqual([
      { seq: 7, phase: "encounter", kind: "direction_review", attempt: 1 },
      { seq: 7, phase: "encounter", kind: "direction", attempt: 2 },
    ]);
    expect(h.turnsOf("direction")).toHaveLength(1);
    expect(h.turnsOf("direction_review")).toHaveLength(0);
    hold.open();
    await running;
    store.close();
    expect(h.turnsOf("direction_review")).toHaveLength(1);
  });

  it("sends the memory auditor's request before the director's reply resolves", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [held(hold, give("Go."))], auditor: [audit("Delete notes/bluff.")] }, { store });
    const running = runDirection(directionRequest(), h.deps);
    await flush();
    expect(h.metas.map((meta) => meta.kind)).toEqual(["direction_review", "direction"]);
    expect(h.turnsOf("direction")).toHaveLength(0);
    expect(h.turnsOf("direction_review")).toHaveLength(1);
    hold.open();
    expect(await running).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    store.close();
  });

  it("numbers the attempts of both conversations and their searches in one count, with no number twice", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")],
        directorSearch: [reply("[]")],
        auditor: [callReply(SEARCH_MEMORIES, { path: "", criteria: "y" }), audit()],
        auditorSearch: [reply("[]")],
      },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(h.metas).toHaveLength(6);
    expect(h.metas.map((meta) => meta.attempt)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(h.metas.map((meta) => meta.kind))).toEqual(new Set(["direction", "direction_review", "memory_search", "audit_search"]));
    expect(h.turns.map((turn) => turn.attempt).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("returns a failed search as a tool result, and the director goes on", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")],
        directorSearch: [new Error("search down")],
      },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toBe(`${sampleLine(1, 1)}\n\nThe search failed: search down`);
    expect(h.turnsOf("memory_search").map((turn) => turn.modelError)).toEqual(["search down"]);
  });

  it("tells the director when a search matches nothing", async () => {
    const store = memoryStore();
    const h = harness(
      { director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")], directorSearch: [reply("[]")] },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toBe(`${sampleLine(1, 1)}\n\nNo memory under any path matches "x".`);
  });

  it("searches under a path the notes linked into it, and reads a link and its target as one note", async () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    store.apply(
      { op: "save", path: "events/bluff", title: "Bluffing", text: "The foe folds to bluffs at low HP.", conditions: [] },
      { runId: null, model: null },
    );
    store.apply({ op: "link", path: "shops/bluff", target: "events/bluff" }, { runId: null, model: null });
    const h = harness(
      {
        director: [
          callReply(SEARCH_MEMORIES, { path: "shops", criteria: "bluffing" }),
          callReply(READ_MEMORIES, { paths: ["shops/bluff", "events/bluff"] }),
          give("Go."),
        ],
        directorSearch: [reply('["events/bluff"]')],
      },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    expect(at(at(h.requestsOf("memory_search"), 0).messages, 1).content).toContain("### events/bluff: Bluffing");
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toContain("### events/bluff: Bluffing");
    const read = lastMessage(at(h.requestsOf("direction"), 2)).content;
    expect(read.split("### events/bluff: Bluffing")).toHaveLength(2);
    expect(read).not.toContain("shops/bluff");
  });

  it("searches a random sample of the memories when the path is empty, and says so first", async () => {
    const store = storeOf(5);
    // The store also holds the empty parent notes, which the sample leaves out.
    const withText = store.list().filter((memory) => memory.text !== "");
    // The sample budget holds exactly two memories. A rng of 0 gives every memory the same key, so the sample keeps the
    // path order: notes/m1 and notes/m2.
    const pair = renderMemory(at(withText, 0)).length + 2 + renderMemory(at(withText, 1)).length;
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")],
        directorSearch: [reply('["notes/m2"]')],
      },
      { store, direction: { searchSampleChars: pair }, random: () => 0 },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const userMessage = at(at(h.requestsOf("memory_search"), 0).messages, 1).content;
    expect(userMessage).toContain("### notes/m1: Memory 1");
    expect(userMessage).toContain("### notes/m2: Memory 2");
    expect(userMessage).not.toContain("notes/m3");
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toBe(
      `${sampleLine(2, 5)}\n\nMatches (1):\n\n### notes/m2: Memory 2\n\nText 2.`,
    );
  });

  it("searches every memory under a path, with no sample line, whatever the sample size", async () => {
    const store = storeOf(5);
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "notes", criteria: "x" }), give("Go.")],
        directorSearch: [reply("[]")],
      },
      { store, direction: { searchSampleChars: 1 } },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const userMessage = at(at(h.requestsOf("memory_search"), 0).messages, 1).content;
    for (let index = 1; index <= 5; index += 1) {
      expect(userMessage).toContain(`### notes/m${String(index)}: Memory ${String(index)}`);
    }
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toBe('No memory under "notes" matches "x".');
  });

  it("says the sample covers every memory when they all fit", async () => {
    const store = storeOf(2);
    const h = harness(
      { director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")], directorSearch: [reply("[]")] },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(lastMessage(at(h.requestsOf("direction"), 1)).content).toBe(`${sampleLine(2, 2)}\n\nNo memory under any path matches "x".`);
  });

  it("sends both kinds of memory search with the search reasoning effort, and the conversations' with the player's", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")],
        directorSearch: [reply("[]")],
        auditor: [callReply(SEARCH_MEMORIES, { path: "", criteria: "y" }), audit()],
        auditorSearch: [reply("[]")],
      },
      { store, direction: { searchReasoningEffort: "minimal" } },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const effortOf = (kind: Kind): (string | null)[] => h.requestsOf(kind).map((request) => request.reasoningEffort);
    expect(effortOf("direction")).toEqual(["high", "high"]);
    expect(effortOf("direction_review")).toEqual(["high", "high"]);
    expect(effortOf("memory_search")).toEqual(["minimal"]);
    expect(effortOf("audit_search")).toEqual(["minimal"]);
    expect(at(h.requestsOf("audit_search"), 0).maxOutputTokens).toBe(ENABLED_DIRECTION_CONFIG.maxOutputTokens);
  });

  it("asks the memory auditor once more with give_memory_audit alone after its tool rounds are used up", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [give("Go.")],
        auditor: [callReply("unknown_tool", {}), callReply("unknown_tool", {}), audit("Delete notes/bluff.")],
      },
      { store, direction: { maxToolRounds: 2 } },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    const requests = h.requestsOf("direction_review");
    expect(at(requests, 1).messages.some((message) => message.content === "Unknown tool: unknown_tool. Call give_memory_audit with your audit.")).toBe(true);
    const forced = at(requests, 2);
    expect(forced.tools.map((tool) => tool.name)).toEqual([GIVE_MEMORY_AUDIT]);
    expect(lastMessage(forced).content).toContain("tool rounds are used up");
    expect(lastMessage(forced).content).toContain(GIVE_MEMORY_AUDIT);
  });

  it("reminds a memory auditor reply with no tool call once, naming give_memory_audit", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [reply("Thinking."), audit("Delete notes/bluff.")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    expect(lastMessage(at(h.requestsOf("direction_review"), 1)).content).toContain(GIVE_MEMORY_AUDIT);
  });
});

// One call of a tool, by its name and its arguments object.
interface Call {
  name: string;
  args: Record<string, unknown>;
}

// A search of every memory under notes/, for the criteria given.
function searchCall(criteria: string): Call {
  return { name: SEARCH_MEMORIES, args: { path: "notes", criteria } };
}

// A reply with the given calls, in order.
function callsReply(calls: Call[]): ChatResult {
  return {
    ...reply(""),
    content: null,
    toolCalls: calls.map((call, index) => ({ id: `call-${String(index + 1)}`, name: call.name, arguments: JSON.stringify(call.args) })),
    finishReason: "tool_calls",
  };
}

// The text of each tool message in a request, in order.
function toolTexts(request: ChatRequest): string[] {
  return request.messages.filter((message) => message.role === "tool").map((message) => message.content);
}

describe("runDirection tool calls per reply", () => {
  const NOT_RUN = "Not run: at most 8 tool calls run per reply. Search fewer things at a time.";
  const DUPLICATE = "Skipped: a duplicate of an earlier call in this reply.";

  it("runs the first eight of twelve distinct calls and answers the other four as not run", async () => {
    const store = memoryStore();
    const criteria = Array.from({ length: 12 }, (item, index) => `topic ${String(index + 1)}`);
    const h = harness(
      {
        director: [callsReply(criteria.map(searchCall)), give("Go.")],
        directorSearch: Array.from({ length: 8 }, () => reply("[]")),
      },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });

    expect(h.turnsOf("memory_search")).toHaveLength(8);
    const answers = criteria.slice(0, 8).map((text) => `No memory under "notes" matches "${text}".`);
    expect(toolTexts(at(h.requestsOf("direction"), 1))).toEqual([...answers, ...Array.from({ length: 4 }, () => NOT_RUN)]);
  });

  it("runs one of three identical calls and skips the other two as duplicates", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callsReply([searchCall("x"), searchCall("x"), searchCall("x")]), give("Go.")],
        directorSearch: [reply("[]")],
      },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    expect(h.turnsOf("memory_search")).toHaveLength(1);
    expect(toolTexts(at(h.requestsOf("direction"), 1))).toEqual(['No memory under "notes" matches "x".', DUPLICATE, DUPLICATE]);
  });

  it("gives the direction of a reply that calls the final tool with a search, and runs no search", async () => {
    const store = memoryStore();
    const h = harness({ director: [callsReply([searchCall("x"), { name: GIVE_DIRECTION, args: { direction: "Go." } }])] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();

    expect(outcome).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
    expect(h.turnsOf("memory_search")).toHaveLength(0);
  });

  it("runs the other calls of a reply whose final tool call is refused, and refuses that call", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callsReply([searchCall("x"), { name: GIVE_DIRECTION, args: { direction: "  " } }]), give("Go.")],
        directorSearch: [reply("[]")],
      },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    expect(toolTexts(at(h.requestsOf("direction"), 1))).toEqual([
      'No memory under "notes" matches "x".',
      `${GIVE_DIRECTION} needs a direction: a non-empty string. Call it again with the direction.`,
    ]);
  });
});

describe("read_reasoning", () => {
  const REASONING_HELP = "read_reasoning needs seqs: a list of decision numbers (the #N in the statistics).";
  // The player's reasoning for decision 3 (no answer text) and for decision 9 (with one).
  const recorded = new Map<number, PlayerReasoning>([
    [3, { reasoning: "The foresight card shows a 21 next.", content: null, functions: [] }],
    [9, { reasoning: "Hit once more.", content: "Hit.", functions: [] }],
  ]);

  // The tool result the director gets back for one read_reasoning call, with the given reasoning recorded.
  async function readBack(args: Record<string, unknown>, reasoning: ReadonlyMap<number, PlayerReasoning> = recorded): Promise<string> {
    const h = harness({ director: [callReply(READ_REASONING, args), give("Go.")] });
    await runDirection(directionRequest({ reasoning }), h.deps);
    return at(toolTexts(at(h.requestsOf("direction"), 1)), 0);
  }

  it("returns the recorded reasoning and answer text of each decision, under its number, in the order asked", async () => {
    expect(await readBack({ seqs: [9, 3] })).toBe(
      "### #9\n\nReasoning:\nHit once more.\n\nAnswer:\nHit.\n\n### #3\n\nReasoning:\nThe foresight card shows a 21 next.",
    );
  });

  it("reads a decision once when its number is asked twice", async () => {
    expect(await readBack({ seqs: [3, 3] })).toBe("### #3\n\nReasoning:\nThe foresight card shows a 21 next.");
  });

  it("shows no reasoning as none recorded when only the answer text is kept", async () => {
    expect(await readBack({ seqs: [4] }, new Map([[4, { reasoning: null, content: "Stand.", functions: [] }]]))).toBe(
      "### #4\n\nReasoning:\n(none recorded)\n\nAnswer:\nStand.",
    );
  });

  it("names the decision numbers with no reasoning recorded, after the ones it has", async () => {
    expect(await readBack({ seqs: [4, 3, 5] })).toBe(
      "### #3\n\nReasoning:\nThe foresight card shows a 21 next.\n\nNo reasoning recorded for: #4, #5.",
    );
  });

  it("keeps the end of a decision's text at the per-decision cap, and says how much was shown", async () => {
    const reasoning = `${"x".repeat(7000)}END`;
    const body = `Reasoning:\n${reasoning}\n\nAnswer:\nstand`;
    const result = await readBack({ seqs: [3] }, new Map([[3, { reasoning, content: "stand", functions: [] }]]));
    expect(result).toBe(
      `### #3\n\n(Truncated: the last ${String(DECISION_REASONING_CHARS)} of ${String(body.length)} characters shown.)\n\n${body.slice(-DECISION_REASONING_CHARS)}`,
    );
    expect(result.endsWith("END\n\nAnswer:\nstand")).toBe(true);
  });

  it("reads at most ten decisions a call, and names the rest as not read", async () => {
    const all = new Map<number, PlayerReasoning>(
      Array.from({ length: 12 }, (item, index): [number, PlayerReasoning] => [index + 1, { reasoning: `r${String(index + 1)}`, content: null, functions: [] }]),
    );
    const seqs = Array.from({ length: 12 }, (item, index) => index + 1);
    const blocks = seqs.slice(0, 10).map((seq) => `### #${String(seq)}\n\nReasoning:\nr${String(seq)}`);
    expect(await readBack({ seqs }, all)).toBe(
      `${blocks.join("\n\n")}\n\nNot read, at most 10 decisions are read per call: #11, #12.`,
    );
  });

  it("names the decisions that do not fit in the result cap, after the ones that do", async () => {
    const long = new Map<number, PlayerReasoning>(
      Array.from({ length: 10 }, (item, index): [number, PlayerReasoning] => [index + 1, { reasoning: "y".repeat(5000), content: null, functions: [] }]),
    );
    const seqs = Array.from({ length: 10 }, (item, index) => index + 1);
    const block = (seq: number): string => `### #${String(seq)}\n\nReasoning:\n${"y".repeat(5000)}`;
    expect(await readBack({ seqs }, long)).toBe(
      `${[1, 2, 3, 4, 5].map(block).join("\n\n")}\n\nNot shown, the result is capped at 30000 characters: #6, #7, #8, #9, #10.`,
    );
  });

  it("lists the stored functions a decision's script used after its block, with the decisions that use them", async () => {
    const fn = { name: "BR3_loop", source: "function BR3_loop(n) { return n * 2; }" };
    const map = new Map<number, PlayerReasoning>([[9, { reasoning: "Hit once more.", content: "Hit.", functions: [fn] }]]);
    expect(await readBack({ seqs: [9] }, map)).toBe(
      "### #9\n\nReasoning:\nHit once more.\n\nAnswer:\nHit.\n\n## Stored functions the scripts used\n\n### BR3_loop (used by #9)\n\n```js\nfunction BR3_loop(n) { return n * 2; }\n```",
    );
  });

  it("shows the decisions that share one reasoning object as one block, at the place of the first one asked", async () => {
    const shared = { reasoning: "Shared.", content: null, functions: [] };
    const other = { reasoning: "Other.", content: null, functions: [] };
    const map = new Map<number, PlayerReasoning>([
      [355, shared],
      [356, shared],
      [360, other],
    ]);
    expect(await readBack({ seqs: [360, 355, 356] }, map)).toBe(
      "### #360\n\nReasoning:\nOther.\n\n### #355, #356\n\nReasoning:\nShared.",
    );
  });

  it("shows each version of a stored function once, with the decisions that used that version", async () => {
    const map = new Map<number, PlayerReasoning>([
      [1, { reasoning: "First.", content: null, functions: [{ name: "BR3_loop", source: "function BR3_loop() { return 1; }" }] }],
      [2, { reasoning: "Second.", content: null, functions: [{ name: "BR3_loop", source: "function BR3_loop() { return 2; }" }] }],
    ]);
    expect(await readBack({ seqs: [1, 2] }, map)).toBe(
      [
        "### #1\n\nReasoning:\nFirst.",
        "### #2\n\nReasoning:\nSecond.",
        "## Stored functions the scripts used\n\n### BR3_loop (used by #1)\n\n```js\nfunction BR3_loop() { return 1; }\n```\n\n### BR3_loop (used by #2)\n\n```js\nfunction BR3_loop() { return 2; }\n```",
      ].join("\n\n"),
    );
  });

  it("names the stored functions that do not fit in the result cap, and shows a smaller one after them", async () => {
    const body = "y".repeat(5000);
    const big = { name: "BIG_loop", source: `function BIG_loop() { return "${"f".repeat(5000)}"; }` };
    const small = { name: "SMALL_fn", source: "function SMALL_fn() {}" };
    const map = new Map<number, PlayerReasoning>([
      [1, { reasoning: body, content: null, functions: [big] }],
      [2, { reasoning: body, content: null, functions: [small] }],
      [3, { reasoning: body, content: null, functions: [] }],
      [4, { reasoning: body, content: null, functions: [] }],
      [5, { reasoning: body, content: null, functions: [] }],
    ]);
    const blocks = [1, 2, 3, 4, 5].map((seq) => `### #${String(seq)}\n\nReasoning:\n${body}`);
    expect(await readBack({ seqs: [1, 2, 3, 4, 5] }, map)).toBe(
      [
        ...blocks,
        "## Stored functions the scripts used\n\n### SMALL_fn (used by #2)\n\n```js\nfunction SMALL_fn() {}\n```",
        "Stored functions not shown, the result is capped at 30000 characters: BIG_loop.",
      ].join("\n\n"),
    );
  });

  it("answers arguments that are not a list of decision numbers with the help text", async () => {
    expect(await readBack({ seqs: [] })).toBe(REASONING_HELP);
    expect(await readBack({ seqs: "3" })).toBe(REASONING_HELP);
    expect(await readBack({ seqs: [0] })).toBe(REASONING_HELP);
    expect(await readBack({ seqs: [1.5] })).toBe(REASONING_HELP);
    expect(await readBack({ seqs: ["3"] })).toBe(REASONING_HELP);
  });

  it("is offered to the director with memory off and on, and never to the memory auditor", async () => {
    const off = harness({ director: [give("Go.")] });
    await runDirection(directionRequest(), off.deps);
    expect(at(off.requests, 0).tools.map((tool) => tool.name)).toEqual([READ_REASONING, GIVE_DIRECTION]);

    const store = memoryStore();
    const on = harness({ director: [give("Go.")], auditor: [callReply(READ_REASONING, { seqs: [3] }), audit()] }, { store });
    await runDirection(directionRequest({ reasoning: recorded }), on.deps);
    store.close();
    expect(on.requestsOf("direction_review")[0]?.tools.map((tool) => tool.name)).not.toContain(READ_REASONING);
    const auditorReadBack = toolTexts(at(on.requestsOf("direction_review"), 1));
    expect(auditorReadBack).toEqual([`Unknown tool: ${READ_REASONING}. Call ${GIVE_MEMORY_AUDIT} with your audit.`]);
  });
});

describe("directionRequestModel", () => {
  // The player's model and effort, and a direction block whose per-role settings are all set.
  const player = testConfig({ model: "player/model", reasoningEffort: "high" });
  const roles: DirectionConfig = {
    ...ENABLED_DIRECTION_CONFIG,
    model: "director/model",
    reasoningEffort: "medium",
    auditModel: "auditor/model",
    auditReasoningEffort: "low",
    searchModel: "search/model",
    searchReasoningEffort: "minimal",
  };

  it("gives the director and the memory auditor their own model and effort", () => {
    const config = testConfig({ model: "player/model", reasoningEffort: "high", direction: roles });
    expect(directionRequestModel(config, "direction")).toEqual({ model: "director/model", reasoningEffort: "medium" });
    expect(directionRequestModel(config, "direction_review")).toEqual({ model: "auditor/model", reasoningEffort: "low" });
  });

  it("gives both kinds of memory search the search model and the search reasoning effort", () => {
    const config = testConfig({ model: "player/model", reasoningEffort: "high", direction: roles });
    expect(directionRequestModel(config, "memory_search")).toEqual({ model: "search/model", reasoningEffort: "minimal" });
    expect(directionRequestModel(config, "audit_search")).toEqual({ model: "search/model", reasoningEffort: "minimal" });
  });

  it("falls back to the player's model and effort for each null setting, and the search effort always", () => {
    expect(directionRequestModel(player, "direction")).toEqual({ model: "player/model", reasoningEffort: "high" });
    expect(directionRequestModel(player, "direction_review")).toEqual({ model: "player/model", reasoningEffort: "high" });
    expect(directionRequestModel(player, "memory_search")).toEqual({ model: "player/model", reasoningEffort: "low" });
    expect(directionRequestModel(player, "audit_search")).toEqual({ model: "player/model", reasoningEffort: "low" });
  });

  it("takes each null setting on its own, the others as set", () => {
    const config = testConfig({
      model: "player/model",
      reasoningEffort: "high",
      direction: { ...ENABLED_DIRECTION_CONFIG, model: "director/model", auditReasoningEffort: "none", searchModel: "search/model" },
    });
    expect(directionRequestModel(config, "direction")).toEqual({ model: "director/model", reasoningEffort: "high" });
    expect(directionRequestModel(config, "direction_review")).toEqual({ model: "player/model", reasoningEffort: "none" });
    expect(directionRequestModel(config, "memory_search")).toEqual({ model: "search/model", reasoningEffort: "low" });
  });
});

describe("runDirection requests with per-role models", () => {
  it("sends each request with the model of its kind, and records each turn with the model it was sent with", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")],
        directorSearch: [reply("[]")],
        auditor: [callReply(SEARCH_MEMORIES, { path: "", criteria: "y" }), audit()],
        auditorSearch: [reply("[]")],
      },
      {
        store,
        direction: {
          model: "director/model",
          reasoningEffort: "medium",
          auditModel: "auditor/model",
          auditReasoningEffort: "low",
          searchModel: "search/model",
        },
      },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const modelOf = (kind: Kind): (string | null)[] => h.requestsOf(kind).map((request) => request.model);
    expect(modelOf("direction")).toEqual(["director/model", "director/model"]);
    expect(modelOf("direction_review")).toEqual(["auditor/model", "auditor/model"]);
    expect(modelOf("memory_search")).toEqual(["search/model"]);
    expect(modelOf("audit_search")).toEqual(["search/model"]);
    const effortOf = (kind: Kind): (string | null)[] => h.requestsOf(kind).map((request) => request.reasoningEffort);
    expect(effortOf("direction")).toEqual(["medium", "medium"]);
    expect(effortOf("direction_review")).toEqual(["low", "low"]);
    expect(effortOf("memory_search")).toEqual(["low"]);

    expect(h.turnsOf("direction").map((turn) => turn.model)).toEqual(["director/model", "director/model"]);
    expect(h.turnsOf("direction_review").map((turn) => turn.model)).toEqual(["auditor/model", "auditor/model"]);
    expect(h.turnsOf("memory_search").map((turn) => turn.model)).toEqual(["search/model"]);
    expect(h.turnsOf("audit_search").map((turn) => turn.model)).toEqual(["search/model"]);
  });

  it("sends every request with the player's model when no per-role model is set", async () => {
    const store = memoryStore();
    const h = harness(
      { director: [callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }), give("Go.")], directorSearch: [reply("[]")], auditor: [audit()] },
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(new Set(h.requests.map((request) => request.model))).toEqual(new Set(["test/model"]));
    expect(new Set(h.turns.map((turn) => turn.model))).toEqual(new Set(["test/model"]));
  });
});

describe("give_memory_audit", () => {
  it("refuses a call whose items are not a list of strings, and asks again", async () => {
    const store = memoryStore();
    const h = harness(
      {
        director: [give("Go.")],
        auditor: [
          callReply(GIVE_MEMORY_AUDIT, { items: "delete notes/bluff" }),
          callReply(GIVE_MEMORY_AUDIT, { items: ["fine", 3] }),
          callReply(GIVE_MEMORY_AUDIT, {}),
          audit("Delete notes/bluff."),
        ],
      },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    const requests = h.requestsOf("direction_review");
    expect(requests).toHaveLength(4);
    for (const index of [1, 2, 3]) {
      expect(lastMessage(at(requests, index)).content).toContain("needs items");
    }
  });

  it("trims each item and drops the empty ones, and accepts more than four", async () => {
    const store = memoryStore();
    const items = ["  a  ", "", "   ", "b", "c", "d", "e"];
    const h = harness({ director: [give("Go.")], auditor: [audit(...items)] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go.\n\n- a\n- b\n- c\n- d\n- e", directorText: "Go.", notes: [] });
  });

  it("accepts an empty list: every note is fine", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [audit()] }, { store });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
    store.close();
    expect(h.requestsOf("direction_review")).toHaveLength(1);
  });
});

describe("runDirection outcomes", () => {
  it("merges the audit items at the end of the director's longest list", async () => {
    const store = memoryStore();
    const director = "Do this:\n- check hp\n- save chips\n\nThen rest.";
    const h = harness({ director: [give(director)], auditor: [audit("Delete notes/bluff.")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "Do this:\n- check hp\n- save chips\n- Delete notes/bluff.\n\nThen rest.",
      directorText: director,
      notes: [],
    });
  });

  it("gives the director's text as it is when the audit has no items", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [audit()] }, { store });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", directorText: "Go.", notes: [] });
    store.close();
  });

  it("gives the director's text with a note when the memory auditor's request fails", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [new Error("connection reset")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "Go.",
      directorText: "Go.",
      notes: ["the memory audit failed: connection reset"],
    });
    expect(h.turnsOf("direction_review").map((turn) => turn.modelError)).toEqual(["connection reset"]);
  });

  it("gives the director's text with a note when the memory auditor gives no audit", async () => {
    const store = memoryStore();
    const h = harness({ director: [give("Go.")], auditor: [reply("Just text."), reply("More text.")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "Go.",
      directorText: "Go.",
      notes: ["the memory audit failed: did not call give_memory_audit"],
    });
  });

  it("gives the audit items as bullets, with a note, when the director fails", async () => {
    const store = memoryStore();
    const h = harness(
      { director: [new Error("connection reset")], auditor: [audit("Delete notes/bluff.", "Shorten notes/x.")] },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "- Delete notes/bluff.\n- Shorten notes/x.",
      directorText: null,
      notes: ["the director failed: connection reset"],
    });
  });

  it("gives the audit items as bullets when the director gives no direction, naming why in the note", async () => {
    const store = memoryStore();
    const h = harness(
      { director: [reply("Just text."), reply("More text.")], auditor: [audit("Delete notes/bluff.")] },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "- Delete notes/bluff.",
      directorText: null,
      notes: ["the director failed: did not call give_direction"],
    });
  });

  it("gives none when the director fails and the audit is empty", async () => {
    const store = memoryStore();
    const h = harness({ director: [new Error("connection reset")], auditor: [audit()] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "none",
      reason: "the director failed: connection reset; the memory auditor had nothing to add",
    });
  });

  it("gives none, with both reasons, when both fail", async () => {
    const store = memoryStore();
    const h = harness({ director: [new Error("director down")], auditor: [new Error("auditor down")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "none",
      reason: "the director failed: director down; the memory auditor failed: auditor down",
    });
  });

  it("gives none, with both reasons, when neither calls its final tool", async () => {
    const store = memoryStore();
    const h = harness(
      { director: [reply("a"), reply("b")], auditor: [reply("c"), reply("d")] },
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "none",
      reason: "the director did not call give_direction; the memory auditor did not call give_memory_audit",
    });
  });

  it("never throws: a store that fails makes both conversations fail", async () => {
    const store = memoryStore();
    store.close();
    const h = harness({ director: [give("Go.")] }, { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    expect(outcome.kind).toBe("none");
    if (outcome.kind === "none") {
      expect(outcome.reason).toMatch(/^the director failed: .+; the memory auditor failed: .+$/);
    }
    expect(h.requests).toHaveLength(0);
  });
});

describe("runDirection waiting", () => {
  // Runs a direction and reports whether it has returned yet, without awaiting it.
  function start(request: DirectionRequest, deps: DirectionDeps): { running: Promise<DirectionOutcome>; done: () => boolean } {
    let finished = false;
    const running = runDirection(request, deps);
    void running.then(() => {
      finished = true;
    });
    return { running, done: () => finished };
  }

  it("calls waiting once, with the request's seq, when the director ends before the memory audit", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [give("Go.")], auditor: [held(hold, audit("Delete notes/bluff."))] }, { store });
    const { running, done } = start(directionRequest({ seq: 12 }), h.deps);
    await flush();
    expect(h.waits).toEqual([12]);
    expect(done()).toBe(false);
    hold.open();
    expect(await running).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    expect(h.waits).toEqual([12]);
    store.close();
  });

  it("calls waiting when the director fails before the memory audit ends", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [new Error("down")], auditor: [held(hold, audit("Delete notes/bluff."))] }, { store });
    const { running, done } = start(directionRequest(), h.deps);
    await flush();
    expect(h.waits).toEqual([7]);
    expect(done()).toBe(false);
    hold.open();
    expect(await running).toMatchObject({ kind: "given", text: "- Delete notes/bluff.", directorText: null });
    store.close();
  });

  it("does not call waiting when the memory audit ends before the director", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [held(hold, give("Go."))], auditor: [audit("Delete notes/bluff.")] }, { store });
    const { running, done } = start(directionRequest(), h.deps);
    await flush();
    expect(h.turnsOf("direction_review")).toHaveLength(1);
    expect(done()).toBe(false);
    hold.open();
    await running;
    expect(h.waits).toEqual([]);
    store.close();
  });

  it("does not call waiting when the memory audit fails before the director ends", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [held(hold, give("Go."))], auditor: [new Error("down")] }, { store });
    const { running } = start(directionRequest(), h.deps);
    await flush();
    hold.open();
    expect(await running).toMatchObject({ kind: "given", notes: ["the memory audit failed: down"] });
    expect(h.waits).toEqual([]);
    store.close();
  });

  it("keeps the audit when waiting throws", async () => {
    const store = memoryStore();
    const hold = newGate();
    const h = harness({ director: [give("Go.")], auditor: [held(hold, audit("Delete notes/bluff."))] }, { store });
    h.deps.waiting = (): void => {
      throw new Error("viewer down");
    };
    const { running } = start(directionRequest(), h.deps);
    await flush();
    hold.open();
    expect(await running).toEqual({ kind: "given", text: "Go.\n\n- Delete notes/bluff.", directorText: "Go.", notes: [] });
    store.close();
  });
});

describe("directionMessage", () => {
  it("shows the request, the run state, the statistics, the latest summary and the earlier directions", () => {
    const text = directionMessage(
      directionRequest({ summary: "The run so far.", earlier: ["Stop bluffing.", "Rest first."] }),
      null,
      LOG_LIMITS,
    );
    expect(text.startsWith(DIRECTION_REQUEST_HEADING)).toBe(true);
    expect(text).toContain('"floor":"floor 2"');
    expect(text).toContain('"hp":12');
    expect(text).toContain("## Round statistics\n(statistics)");
    expect(text).toContain("## Latest run summary\n\nThe run so far.");
    expect(text).toContain("## Earlier directions\n\n1. Stop bluffing.\n\n2. Rest first.");
    expect(text).not.toContain("## Memory index");
  });

  it("says the player's reasoning can be read on demand with read_reasoning", () => {
    const text = directionMessage(directionRequest(), null, LOG_LIMITS);
    expect(text).toContain("the player's reasoning is not shown to you, but it can be read on demand with read_reasoning.");
  });

  it("says the player can't see nextDraw when nothing in the run has foresight", () => {
    const text = directionMessage(directionRequest(), null, LOG_LIMITS);
    expect(text).toContain("can't see `nextDraw`");
  });

  it("says there are none earlier, and leaves the summary out when there is none", () => {
    const text = directionMessage(directionRequest(), null, LOG_LIMITS);
    expect(text).toContain("## Earlier directions\n\n(none yet)");
    expect(text).not.toContain("## Latest run summary");
  });

  it("does not show the game log or the notes in the player's view", () => {
    const text = directionMessage(
      directionRequest({ gameLog: [move(1, "Play card A", ["A played"])], inView: ["notes/bluff"] }),
      null,
      LOG_LIMITS,
    );
    expect(text).not.toContain("Game log");
    expect(text).not.toContain("Play card A");
    expect(text).not.toContain("in the player's view");
  });

  it("shows the top-level memory index, and neither the nested memories nor the always memories, when memory is on", () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    store.apply(
      { op: "save", path: "rules", title: "Rules", text: "ALWAYS TEXT", conditions: [{ kind: "always", id: null }] },
      { runId: null, model: null },
    );
    store.apply(
      { op: "save", path: "notes/other", title: "Other", text: "OTHER TEXT", conditions: [] },
      { runId: null, model: null },
    );
    store.apply(
      { op: "save", path: "notes", title: "Notes", text: "", conditions: [] },
      { runId: null, model: null },
    );
    const text = directionMessage(directionRequest(), store, LOG_LIMITS);
    store.close();
    expect(text).toContain("## Memory index");
    expect(text).toContain("rules: Rules");
    expect(text).toContain("notes: Notes [no conditions] (1 note below)");
    expect(text).not.toContain("notes/other");
    expect(text).not.toContain("## Always memories");
    expect(text).not.toContain("ALWAYS TEXT");
    expect(text).not.toContain("OTHER TEXT");
  });
});

describe("renderLoggedMove", () => {
  it("shows the decision, the phase and the label, then one line per log entry", () => {
    expect(renderLoggedMove({ seq: 3, phase: "encounter", label: "Play card A", log: ["You played A", "Foe takes 4"] })).toBe(
      "#3 encounter: Play card A\n- You played A\n- Foe takes 4",
    );
  });

  it("indents the continuation lines of an entry with newlines under its bullet", () => {
    expect(renderLoggedMove({ seq: 4, phase: "event", label: "Leave", log: ["Foe takes 4\nand burns\nbadly"] })).toBe(
      "#4 event: Leave\n- Foe takes 4\n  and burns\n  badly",
    );
  });

  it("says there are no messages when the move has no log", () => {
    expect(renderLoggedMove(move(5, "Wait"))).toBe("#5 encounter: Wait\n- (no messages)");
  });
});

describe("keepNewestMoves", () => {
  const first = move(1, "One", ["a"]);
  const second = move(2, "Two", ["b"]);
  const third = move(3, "Three", ["c"]);
  const length = (item: LoggedMove): number => renderLoggedMove(item).length;

  it("keeps every move when they fit, counting the blank line between two", () => {
    const exact = length(first) + 2 + length(second) + 2 + length(third);
    expect(keepNewestMoves([first, second, third], exact)).toEqual([first, second, third]);
    expect(keepNewestMoves([first, second, third], exact - 1)).toEqual([second, third]);
  });

  it("drops the oldest moves first, and returns the rest oldest first", () => {
    expect(keepNewestMoves([first, second, third], length(second) + 2 + length(third))).toEqual([second, third]);
    expect(keepNewestMoves([first, second, third], length(third))).toEqual([third]);
  });

  it("returns none when even the newest move is too long, and for no moves", () => {
    expect(keepNewestMoves([first, second, third], length(third) - 1)).toEqual([]);
    expect(keepNewestMoves([], 1000)).toEqual([]);
  });

  it("stops at the first move that does not fit, even if an older one is shorter", () => {
    const long = move(2, "A very long label indeed", ["with a long entry too"]);
    const short = move(1, "S");
    expect(keepNewestMoves([short, long, third], length(third) + 2 + length(short))).toEqual([third]);
  });
});

describe("auditMessage", () => {
  // A store with an always note, a nested note (whose parents, notes/bluff and notes, have no text) and a note that is not in
  // the player's view.
  function auditStore(): MemoryStore {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const author = { runId: null, model: null };
    store.apply({ op: "save", path: "rules", title: "Rules", text: "ALWAYS TEXT", conditions: [{ kind: "always", id: null }] }, author);
    store.apply({ op: "save", path: "notes/bluff/detail", title: "Detail", text: "NESTED TEXT", conditions: [] }, author);
    store.apply({ op: "save", path: "notes/other", title: "Other", text: "OTHER TEXT", conditions: [] }, author);
    return store;
  }

  it("shows the request and its task, the run state, the game log, the notes in the player's view and the full memory index, in that order", () => {
    const store = auditStore();
    const text = auditMessage(
      directionRequest({ gameLog: [move(6, "Play card A", ["A played"])], inView: ["notes/bluff/detail"] }),
      store,
      40000,
    );
    store.close();
    expect(text.startsWith(MEMORY_AUDIT_REQUEST_HEADING)).toBe(true);
    expect(text).toContain(
      "Check the notes the player is shown against the run and the game log, then answer by calling give_memory_audit with at most 4 items: the notes to delete, shorten or fix, and why.",
    );
    expect(text).toContain('"floor":"floor 2"');
    expect(text).toContain("## Game log since the last direction\n\n#6 encounter: Play card A\n- A played");
    expect(text).toContain("notes/bluff/detail: Detail");
    const order = [
      MEMORY_AUDIT_REQUEST_HEADING,
      "## Run state",
      "## Game log since the last direction",
      "## Notes in the player's view",
      "## Memory index",
    ].map((heading) => text.indexOf(heading));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("shows no statistics, summary, earlier directions, draft or floor events", () => {
    const store = auditStore();
    const text = auditMessage(
      directionRequest({ summary: "The run so far.", earlier: ["Stop bluffing."], report: "## Round statistics\n(statistics)" }),
      store,
      40000,
    );
    store.close();
    for (const absent of [
      "Round statistics",
      "(statistics)",
      "Latest run summary",
      "The run so far.",
      "Earlier directions",
      "Stop bluffing.",
      "Draft direction",
      "Events left on this floor",
    ]) {
      expect(text).not.toContain(absent);
    }
  });

  it("lists the always notes first, then the notes the player loaded, each once, with their full text", () => {
    const store = auditStore();
    const text = auditMessage(directionRequest({ inView: ["notes/bluff/detail", "rules", "notes/bluff/detail"] }), store, 40000);
    store.close();
    expect(text).toContain(
      "## Notes in the player's view\n\n### rules: Rules\n\nALWAYS TEXT\n\n### notes/bluff/detail: Detail\n\nNESTED TEXT\n\n## Memory index",
    );
    expect(text).not.toContain("OTHER TEXT");
  });

  it("skips a loaded note that no longer exists, and shows a note with no text as such", () => {
    const store = auditStore();
    const text = auditMessage(directionRequest({ inView: ["notes/gone", "notes/bluff"] }), store, 40000);
    store.close();
    expect(text).toContain("### notes/bluff: Bluff\n\n(no text)");
    expect(text).not.toContain("notes/gone");
  });

  it("reads each loaded note from the store when the message is built", () => {
    const store = auditStore();
    const request = directionRequest({ inView: ["notes/bluff/detail"] });
    store.apply({ op: "edit", path: "notes/bluff/detail", old: "NESTED TEXT", new: "EDITED TEXT" }, { runId: null, model: null });
    const text = auditMessage(request, store, 40000);
    store.close();
    expect(text).toContain("EDITED TEXT");
    expect(text).not.toContain("NESTED TEXT");
  });

  it("says none when the player sees no notes", () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const text = auditMessage(directionRequest({ inView: ["notes/gone"] }), store, 40000);
    store.close();
    expect(text).toContain("## Notes in the player's view\n\n(none)");
  });

  it("shows the newest moves that fit in the log cap, under a line that counts every move left out", () => {
    const store = memoryStore();
    const moves = [move(1, "One", ["a"]), move(2, "Two", ["b"]), move(3, "Three", ["c"])];
    const cap = renderLoggedMove(at(moves, 1)).length + 2 + renderLoggedMove(at(moves, 2)).length;
    const text = auditMessage(directionRequest({ gameLog: moves, gameLogDropped: 2 }), store, cap);
    store.close();
    expect(text).toContain(
      "## Game log since the last direction\n\n(3 earlier moves left out for length)\n\n#2 encounter: Two\n- b\n\n#3 encounter: Three\n- c\n\n## Notes",
    );
    expect(text).not.toContain("#1 encounter");
  });

  it("counts only the moves the cap dropped when the loop dropped none, and says move for one", () => {
    const store = memoryStore();
    const moves = [move(1, "One", ["a"]), move(2, "Two", ["b"])];
    const text = auditMessage(directionRequest({ gameLog: moves }), store, renderLoggedMove(at(moves, 1)).length);
    store.close();
    expect(text).toContain("(1 earlier move left out for length)");
    expect(text).toContain("#2 encounter: Two");
    expect(text).not.toContain("#1 encounter");
  });

  it("shows no left-out line when every move fits", () => {
    const store = memoryStore();
    const text = auditMessage(directionRequest({ gameLog: [move(1, "One", ["a"])] }), store, 40000);
    store.close();
    expect(text).not.toContain("left out for length");
    expect(text).not.toContain("(no moves yet)");
  });

  it("says there are no moves yet when none was given and none dropped", () => {
    const store = memoryStore();
    const text = auditMessage(directionRequest(), store, 40000);
    store.close();
    expect(text).toContain("## Game log since the last direction\n\n(no moves yet)");
  });

  it("only names the moves left out when the newest move alone does not fit", () => {
    const store = memoryStore();
    const text = auditMessage(directionRequest({ gameLog: [move(1, "One", ["a"])], gameLogDropped: 3 }), store, 5);
    store.close();
    expect(text).toContain("(4 earlier moves left out for length)");
    expect(text).not.toContain("#1 encounter");
    expect(text).not.toContain("(no moves yet)");
  });
});

describe("directionSections", () => {
  it("cuts the statistics report before each heading, and adds the run state, the decisions, the summary and the earlier directions", () => {
    const sections = directionSections(
      directionRequest({
        report: "## Round statistics\n(statistics)\n### Cards\nrow one\n\n",
        summary: "The run so far.",
        earlier: ["Stop bluffing."],
      }),
      LOG_LIMITS,
    );
    expect(sections.map((section) => section.heading)).toEqual([
      "## Run state",
      "## Round statistics",
      "### Cards",
      "## Decisions outside encounters since the last direction",
      "## Sleeve decisions since the last direction",
      "## Latest run summary",
      "## Earlier directions",
    ]);
    expect(at(sections, 0).text).toContain('"advantage":2');
    expect(at(sections, 1).text).toBe("## Round statistics\n(statistics)");
    expect(at(sections, 2).text).toBe("### Cards\nrow one");
    expect(at(sections, 3).text).toBe("## Decisions outside encounters since the last direction\n\n(none)");
    expect(at(sections, 4).text).toBe("## Sleeve decisions since the last direction\n\n(none)");
    expect(at(sections, 5).text).toBe("## Latest run summary\n\nThe run so far.");
  });

  it("keeps the lines before the first heading as their own part", () => {
    const sections = directionSections(directionRequest({ report: "Lead line\n## Round statistics\n(statistics)" }), LOG_LIMITS);
    expect(sections.map((section) => section.heading)).toEqual([
      "## Run state",
      "Lead line",
      "## Round statistics",
      "## Decisions outside encounters since the last direction",
      "## Sleeve decisions since the last direction",
      "## Earlier directions",
    ]);
  });

  it("has no statistics part for an empty report", () => {
    const sections = directionSections(directionRequest({ report: "" }), LOG_LIMITS);
    expect(sections.map((section) => section.heading)).toEqual([
      "## Run state",
      "## Decisions outside encounters since the last direction",
      "## Sleeve decisions since the last direction",
      "## Earlier directions",
    ]);
  });

  it("puts the decisions after the statistics and before the latest summary, in the director's message only", () => {
    const request = directionRequest({
      report: "## Round statistics\n(statistics)",
      summary: "The run so far.",
      earlier: ["Stop bluffing."],
      decisions: [pastDecision()],
    });
    expect(directionSections(request, LOG_LIMITS).map((part) => part.heading)).toEqual([
      "## Run state",
      "## Round statistics",
      "## Decisions outside encounters since the last direction",
      "## Sleeve decisions since the last direction",
      "## Latest run summary",
      "## Earlier directions",
    ]);
    const text = directionMessage(request, null, LOG_LIMITS);
    expect(text.indexOf("## Round statistics")).toBeLessThan(text.indexOf("## Decisions outside encounters since the last direction"));
    expect(text.indexOf("## Decisions outside encounters since the last direction")).toBeLessThan(text.indexOf("## Latest run summary"));
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const audited = auditMessage(request, store, 40000);
    store.close();
    expect(audited).not.toContain("Decisions outside encounters");
  });
});

describe("sleeveSection", () => {
  const heading = "## Sleeve decisions since the last direction";
  const intro =
    "The player's acts in encounters when it could play at least two sleeve cards, and every sleeve card it played, oldest first: its score, the cards it could play, and what it did. A card's full JSON is given when it first appears or has changed; after that, only its name and value.";

  // A sleeve decision of the Beam encounter at 12 of 21 with no Advantage: two cards could be played and Hit was taken.
  function sleeveDecision(overrides: Partial<SleeveDecision> = {}): SleeveDecision {
    return {
      seq: 7,
      foe: "Beam",
      score: 12,
      maxScore: 21,
      advantage: 0,
      buyable: false,
      cards: [cardView("blockbreaker", { name: "Blockbreaker Card" }), cardView("spade", { name: "Spade of 5's" })],
      takenId: "hit",
      takenLabel: "Hit",
      ...overrides,
    };
  }

  it("says there are none, and nothing else, when there are no sleeve decisions", () => {
    expect(sleeveSection(directionRequest(), 40000)).toBe(`${heading}\n\n(none)`);
  });

  it("shows the score, the Advantage, the cards it could play and the action taken", () => {
    expect(sleeveSection(directionRequest({ sleeveDecisions: [sleeveDecision()] }), 40000)).toBe(
      [
        heading,
        intro,
        [
          "#7 vs Beam: score 12/21, Advantage 0",
          "Could play:",
          `  Blockbreaker Card ${BLOCKBREAKER}`,
          `  Spade of 5's ${SPADE}`,
          "Took: Hit",
        ].join("\n"),
      ].join("\n\n"),
    );
  });

  it("says the score is hidden by The Moon XVIII, with its maximum, and marks a buyable Advantage", () => {
    const text = sleeveSection(directionRequest({ sleeveDecisions: [sleeveDecision({ score: null, buyable: true, advantage: 1 })] }), 40000);
    expect(text).toContain("#7 vs Beam: score hidden by The Moon XVIII (max 21), Advantage 1 (buyable)\nCould play:\n");
    expect(text).not.toContain("score 12");
    expect(text).not.toContain("?/21");
  });

  // The block of the sleeve decision at 12 of 21 with both test cards offered, with their JSON in full: no earlier block printed it.
  function fullBlock(seq: number, takenLabel = "Hit"): string {
    return [`#${String(seq)} vs Beam: score 12/21, Advantage 0`, "Could play:", `  Blockbreaker Card ${BLOCKBREAKER}`, `  Spade of 5's ${SPADE}`, `Took: ${takenLabel}`].join("\n");
  }

  // The same block when an earlier block of the section printed both cards' JSON: their names and values only.
  function shortBlock(seq: number, takenLabel = "Hit"): string {
    return [`#${String(seq)} vs Beam: score 12/21, Advantage 0`, "Could play:", "  Blockbreaker Card (5)", "  Spade of 5's (5)", `Took: ${takenLabel}`].join("\n");
  }

  it("prints a card's JSON the first time its name shows, and then only its name and value", () => {
    const decisions = [sleeveDecision({ seq: 1 }), sleeveDecision({ seq: 2 })];
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toBe(
      [heading, intro, fullBlock(1), shortBlock(2)].join("\n\n"),
    );
  });

  it("prints a card's JSON again when a card of its name shows with another JSON", () => {
    const changed = cardView("blockbreaker", { name: "Blockbreaker Card", value: 9 });
    const decisions = [sleeveDecision({ seq: 1 }), sleeveDecision({ seq: 2, cards: [changed] })];
    const second = [
      "#2 vs Beam: score 12/21, Advantage 0",
      "Could play:",
      '  Blockbreaker Card {"id":"blockbreaker","name":"Blockbreaker Card","suit":"hearts","value":9,"x":1}',
      "Took: Hit",
    ].join("\n");
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toBe([heading, intro, fullBlock(1), second].join("\n\n"));
  });

  it("prints a card with no value as its name alone once its JSON has been printed", () => {
    const blank = cardView("blockbreaker", { name: "Blockbreaker Card", value: null });
    const decisions = [sleeveDecision({ seq: 1, cards: [blank] }), sleeveDecision({ seq: 2, cards: [blank] })];
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000);
    expect(text).toContain("  Blockbreaker Card {");
    expect(text.endsWith("#2 vs Beam: score 12/21, Advantage 0\nCould play:\n  Blockbreaker Card\nTook: Hit")).toBe(true);
  });

  it("drops the largest block when the blocks do not fit, keeps the smaller older ones in order, and names the dropped one", () => {
    const small = [1, 3].map((seq) => sleeveDecision({ seq, takenLabel: `Took ${String(seq)}` }));
    const huge = sleeveDecision({ seq: 2, cards: [cardView("long", { name: "x".repeat(500) })] });
    const [first, third] = small;
    if (first === undefined || third === undefined) {
      throw new Error("two small decisions expected");
    }
    const decisions = [first, huge, third];
    const fitsSmall = fullBlock(1, "Took 1").length + 2 + fullBlock(3, "Took 3").length;
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), fitsSmall);
    expect(text).toBe(
      [
        heading,
        intro,
        "(1 largest decision without a sleeve play left out for length: #2)",
        fullBlock(1, "Took 1"),
        shortBlock(3, "Took 3"),
      ].join("\n\n"),
    );
  });

  it("drops the oldest of two blocks of equal size when they do not both fit, and the JSON moves to the block kept", () => {
    const decisions = [1, 2].map((seq) => sleeveDecision({ seq }));
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), fullBlock(2).length);
    expect(text).toBe([heading, intro, "(1 largest decision without a sleeve play left out for length: #1)", fullBlock(2)].join("\n\n"));
  });

  it("lists the dropped seqs in ascending order in the plural, and leaves them all out when none fits", () => {
    const decisions = [1, 2].map((seq) => sleeveDecision({ seq }));
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), fullBlock(2).length - 1);
    expect(text).toBe([heading, intro, "(2 largest decisions without a sleeve play left out for length: #1, #2)"].join("\n\n"));
  });

  it("never leaves out the block of a sleeve play, and leaves out the largest block without one first", () => {
    const play = sleeveDecision({
      seq: 1,
      takenId: "play_hand:0",
      takenLabel: "Played Blockbreaker",
      cards: [cardView("long", { name: "y".repeat(500) })],
    });
    const plain = sleeveDecision({ seq: 2 });
    const text = sleeveSection(directionRequest({ sleeveDecisions: [play, plain] }), 100);
    expect(text.startsWith(`${heading}\n\n${intro}\n\n(1 largest decision without a sleeve play left out for length: #2)\n\n#1 vs Beam`)).toBe(
      true,
    );
    expect(text).not.toContain("#2 vs Beam");
  });

  it("keeps a sleeve play alone even over the cap, with no left-out line", () => {
    const play = sleeveDecision({ seq: 1, takenId: "play_hand:0", takenLabel: "Played Blockbreaker" });
    const text = sleeveSection(directionRequest({ sleeveDecisions: [play] }), 10);
    expect(text).not.toContain("left out for length");
    expect(text).toContain("#1 vs Beam: score 12/21, Advantage 0\nCould play:\n");
    expect(text).toContain("Took: Played Blockbreaker");
  });

  it("does not count the heading and the intro toward the cap", () => {
    const decisions = [sleeveDecision({ seq: 1 }), sleeveDecision({ seq: 2 })];
    const exact = [fullBlock(1), shortBlock(2)].join("\n\n").length;
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), exact);
    expect(text).not.toContain("left out for length");
    expect(text).toContain("#1 vs Beam");
    expect(text).toContain("#2 vs Beam");
  });

  // A Wild Card in the sleeve: its own value is 0 and its hover text gives the value it would have when played, then the line
  // (if any) that follows it.
  function wildCard(played: number | null, own: number | null = 0, after = ""): CardView {
    const currently = played === null ? "" : `\n\nCurrently: ${String(played)}`;
    return cardView("wild", {
      name: "Wild Card",
      value: own,
      text: `Handy.\nOn play: change the value of this card to match the top card in your discard pile.${currently}${after}`,
    });
  }

  // The block of a sleeve decision at 12 of 21 with one playable card line, and Hit taken.
  function oneCardBlock(seq: number, cardLine: string): string {
    return [`#${String(seq)} vs Beam: score 12/21, Advantage 0`, "Could play:", cardLine, "Took: Hit"].join("\n");
  }

  it("shows a Wild Card's value when played in the short form, not its own value", () => {
    const wild = wildCard(6);
    const decisions = [sleeveDecision({ seq: 1, cards: [wild] }), sleeveDecision({ seq: 2, cards: [wild] })];
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toBe(
      [heading, intro, oneCardBlock(1, `  Wild Card ${modelCardJson(wild)}`), oneCardBlock(2, "  Wild Card (6 when played)")].join(
        "\n\n",
      ),
    );
  });

  it("shows a changed number in the short form, without printing the JSON again", () => {
    const decisions = [
      sleeveDecision({ seq: 1, cards: [wildCard(6)] }),
      sleeveDecision({ seq: 2, cards: [wildCard(9)] }),
    ];
    const text = sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000);
    expect(text).toBe(
      [heading, intro, oneCardBlock(1, `  Wild Card ${modelCardJson(wildCard(6))}`), oneCardBlock(2, "  Wild Card (9 when played)")].join(
        "\n\n",
      ),
    );
    expect(text.split("Wild Card {").length).toBe(2);
  });

  it("shows a negative number as it is", () => {
    const decisions = [sleeveDecision({ seq: 1, cards: [wildCard(-3)] }), sleeveDecision({ seq: 2, cards: [wildCard(-3)] })];
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toContain(
      oneCardBlock(2, "  Wild Card (-3 when played)"),
    );
  });

  it("shows the number of a Wild Card with no own value, and of one whose text has a line after it", () => {
    const decisions = [
      sleeveDecision({ seq: 1, cards: [wildCard(6, null, "\nCreated by Someone.")] }),
      sleeveDecision({ seq: 2, cards: [wildCard(6, null, "\nCreated by Someone.")] }),
    ];
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toContain(
      oneCardBlock(2, "  Wild Card (6 when played)"),
    );
  });

  it("prints the JSON again when the own value of a Wild Card changes", () => {
    const changed = wildCard(6, 4);
    const decisions = [sleeveDecision({ seq: 1, cards: [wildCard(6)] }), sleeveDecision({ seq: 2, cards: [changed] })];
    expect(sleeveSection(directionRequest({ sleeveDecisions: decisions }), 40000)).toBe(
      [heading, intro, oneCardBlock(1, `  Wild Card ${modelCardJson(wildCard(6))}`), oneCardBlock(2, `  Wild Card ${modelCardJson(changed)}`)].join(
        "\n\n",
      ),
    );
  });

  it("is in the director's message, after the decisions section", () => {
    const request = directionRequest({ decisions: [pastDecision()], sleeveDecisions: [sleeveDecision()] });
    const text = directionMessage(request, null, LOG_LIMITS);
    expect(text.indexOf("## Decisions outside encounters since the last direction")).toBeLessThan(text.indexOf(heading));
    expect(text.indexOf(heading)).toBeLessThan(text.indexOf("## Earlier directions"));
    expect(text).toContain("#7 vs Beam: score 12/21, Advantage 0\nCould play:");
    expect(directionMessage(directionRequest(), null, LOG_LIMITS)).toContain(`${heading}\n\n(none)`);
  });
});

// The decisions section's cap in the tests that do not test the cap: far more than their decisions take.
const DECISION_CHARS = 40000;

// The director's log caps in the tests that do not test them: far more than their sections take.
const LOG_LIMITS = { decisionLogChars: DECISION_CHARS, sleeveLogChars: 40000 };

// The compact JSON of the cards a test offers, as the model view writes them: foil false, empty text and no flags are left out.
// The suit is hearts and the value 5 unless a card says otherwise.
const BLOCKBREAKER = `{"id":"blockbreaker","name":"Blockbreaker Card","suit":"hearts","value":5,"x":1}`;
const SPADE = `{"id":"spade","name":"Spade of 5's","suit":"hearts","value":5,"x":1}`;
const COBRA = `{"id":"cobra","name":"King Cobra","suit":"hearts","value":5,"x":1}`;

// A code fence, as the decisions section writes the deck and the cards' JSON.
const FENCE = "```";

// A decision the player made on a reward screen in the tavern at 81 of 100 HP with 300 chips, with two cards and a mystery card
// offered, and the Spade of 5's taken. The overrides replace any part of it.
function pastDecision(overrides: Partial<PastDecision> = {}): PastDecision {
  return {
    seq: 12,
    phase: "reward",
    run: { floor: "tavern", hp: 81, maxHp: 100, chips: 300, advantage: 2 },
    decision: {
      phase: "reward",
      prompt: "Choose a reward.",
      actions: [
        { id: "take-blockbreaker", label: "Take Blockbreaker Card" },
        { id: "take-spade", label: "Take Spade of 5's" },
        { id: "take-cobra", label: "Take King Cobra" },
        { id: "reveal", label: "Reveal the mystery card (costs 21 chips)" },
        { id: "skip", label: "Skip the rewards" },
      ],
      options: [
        cardView("blockbreaker", { name: "Blockbreaker Card" }),
        cardView("spade", { name: "Spade of 5's" }),
        cardView("cobra", { name: "King Cobra" }),
        { hidden: true },
      ],
    },
    takenId: "take-spade",
    result: ["Deck: added Spade of 5's (1 -> 2 cards)"],
    ...overrides,
  };
}

// The decisions section of the given decisions, with the default cap.
function decisionsOf(...decisions: PastDecision[]): string {
  return decisionsSection(directionRequest({ decisions }), DECISION_CHARS);
}

describe("decisionsSection", () => {
  const heading = "## Decisions outside encounters since the last direction";
  const intro = "The player's decisions off the table, oldest first: what it was offered and its pick, marked (taken).";

  it("says there are none, and nothing else, when there are no decisions", () => {
    expect(decisionsSection(directionRequest(), DECISION_CHARS)).toBe(`${heading}\n\n(none)`);
  });

  it("shows a reward as it was offered, every card as its compact JSON, with the pick marked", () => {
    expect(decisionsOf(pastDecision())).toBe(
      [
        heading,
        intro,
        [
          "#12 reward (tavern, HP 81/100, 300 chips, 2 advantage): Choose a reward.",
          "Cards:",
          `  1. Blockbreaker Card ${BLOCKBREAKER}`,
          `  2. Spade of 5's ${SPADE}`,
          `  3. King Cobra ${COBRA}`,
          "  4. (hidden)",
          "Actions:",
          "  - Take Blockbreaker Card",
          "  - Take Spade of 5's (taken)",
          "  - Take King Cobra",
          "  - Reveal the mystery card (costs 21 chips)",
          "  - Skip the rewards",
          "Result: Deck: added Spade of 5's (1 -> 2 cards)",
        ].join("\n"),
      ].join("\n\n"),
    );
  });

  it("gives the header without the run when the decision was asked outside a run", () => {
    expect(decisionsOf(pastDecision({ seq: 4, run: null, phase: "event", result: [] }))).toContain(
      "#4 event: Choose a reward.\nCards:\n  1. Blockbreaker Card ",
    );
  });

  it("lists the room and text options one line each, and the room's type, the text's newlines as spaces", () => {
    const text = decisionsOf(
      pastDecision({
        seq: 4,
        phase: "event_choice",
        run: null,
        decision: {
          phase: "event_choice",
          prompt: "Pick a room.",
          actions: [
            { id: "room", label: "Go to Tarot Reading" },
            { id: "left", label: "Keep Left" },
          ],
          options: [
            { id: "tarot", name: "Tarot Reading", type: "fortune_teller" },
            { name: "Keep Left", text: "Keep the cards\non the left" },
          ],
        },
        takenId: "room",
        result: [],
      }),
    );
    expect(text).toContain(
      "#4 event_choice: Pick a room.\nOptions:\n  - Tarot Reading (fortune_teller)\n  - Keep Left: Keep the cards on the left\nActions:\n  - Go to Tarot Reading (taken)\n  - Keep Left",
    );
    expect(text).not.toContain("Cards:");
  });

  it("lists every card of a tarot pick as its JSON, a hidden card in its place, even when a label names the card", () => {
    const text = decisionsOf(
      pastDecision({
        seq: 9,
        phase: "event",
        run: null,
        decision: {
          phase: "event",
          prompt: "Pick a tarot card.",
          actions: [
            { id: "slot-1", label: "Take the tarot card in slot 1" },
            { id: "slot-2", label: "Take the tarot card in slot 2" },
          ],
          options: [cardView("hanged", { name: "The Hanged Man" }), { hidden: true }, cardView("sun", { name: "The Sun" })],
        },
        takenId: "slot-2",
        result: [],
      }),
    );
    expect(text).toContain(
      [
        "#9 event: Pick a tarot card.",
        "Cards:",
        `  1. The Hanged Man {"id":"hanged","name":"The Hanged Man","suit":"hearts","value":5,"x":1}`,
        "  2. (hidden)",
        `  3. The Sun {"id":"sun","name":"The Sun","suit":"hearts","value":5,"x":1}`,
        "Actions:",
        "  - Take the tarot card in slot 1",
        "  - Take the tarot card in slot 2 (taken)",
      ].join("\n"),
    );
  });

  it("shows a decision that offers only a hidden card as a cards line of (hidden)", () => {
    const text = decisionsOf(
      pastDecision({
        decision: {
          phase: "reward",
          prompt: "Pick.",
          actions: [{ id: "take", label: "Take the card" }],
          options: [{ hidden: true }],
        },
        takenId: "take",
        result: [],
      }),
    );
    expect(text).toContain("Pick.\nCards:\n  1. (hidden)\nActions:\n  - Take the card (taken)");
  });

  it("shows a used tarot slot, a card with no name, as (no name) with its JSON as it is", () => {
    const text = decisionsOf(
      pastDecision({
        seq: 9,
        phase: "event",
        run: null,
        decision: {
          phase: "event",
          prompt: "Pick a tarot card.",
          actions: [
            { id: "slot-1", label: "Take the tarot card in slot 1" },
            { id: "slot-2", label: "Take the tarot card in slot 2" },
          ],
          options: [cardView("used", { name: "", suit: null, value: null }), cardView("strength", { name: "XI Strength" })],
        },
        takenId: "slot-2",
        result: [],
      }),
    );
    expect(text).toContain(
      [
        "Cards:",
        `  1. (no name) {"id":"used","name":"","suit":null,"value":null,"x":1}`,
        `  2. XI Strength {"id":"strength","name":"XI Strength","suit":"hearts","value":5,"x":1}`,
        "Actions:",
      ].join("\n"),
    );
  });

  it("shows a foil card with foil true in its JSON, and no (foil) on its name", () => {
    const text = decisionsOf(
      pastDecision({
        decision: {
          phase: "reward",
          prompt: "Choose a reward.",
          actions: [
            { id: "take-cobra", label: "Take King Cobra" },
            { id: "skip", label: "Skip the rewards" },
          ],
          options: [cardView("cobra", { name: "King Cobra", foil: true })],
        },
        takenId: "take-cobra",
        result: [],
      }),
    );
    expect(text).toContain(
      `Cards:\n  1. King Cobra {"id":"cobra","name":"King Cobra","suit":"hearts","value":5,"x":1,"foil":true}\nActions:\n  - Take King Cobra (taken)`,
    );
    expect(text).not.toContain("(foil)");
  });

  it("shows each block of cards shown above the options as its label, then one JSON line per card, before the actions", () => {
    const text = decisionsOf(
      pastDecision({
        decision: {
          phase: "reward",
          prompt: "Pick.",
          actions: [
            { id: "keep", label: "Keep" },
            { id: "skip", label: "Skip" },
          ],
          shownCards: [
            {
              label: "Cards at risk",
              cards: [
                cardView("ace", { name: "Ace of Spades" }),
                cardView("two", { name: "Two of Hearts" }),
              ],
            },
          ],
        },
        takenId: "keep",
        result: [],
      }),
    );
    expect(text).toContain(
      [
        "#12 reward (tavern, HP 81/100, 300 chips, 2 advantage): Pick.",
        "Cards at risk:",
        `  Ace of Spades {"id":"ace","name":"Ace of Spades","suit":"hearts","value":5,"x":1}`,
        `  Two of Hearts {"id":"two","name":"Two of Hearts","suit":"hearts","value":5,"x":1}`,
        "Actions:",
        "  - Keep (taken)",
        "  - Skip",
      ].join("\n"),
    );
  });

  it("lists the cards of a text option under it, one JSON line each, and has no card texts section", () => {
    const sun = `{"id":"sun","name":"Sun","suit":"hearts","value":5,"x":1,"text":"Heals\\nyou"}`;
    const sunAgain = `{"id":"sun-again","name":"Sun","suit":"hearts","value":5,"x":1,"text":"Heals\\nyou"}`;
    const text = decisionsOf(
      pastDecision({
        phase: "event",
        decision: {
          phase: "event",
          prompt: "Choose.",
          actions: [
            { id: "a", label: "Take Sun" },
            { id: "b", label: "Skip" },
          ],
          options: [
            cardView("sun", { name: "Sun", text: "Heals\nyou" }),
            cardView("sun-again", { name: "Sun", text: "Heals\nyou" }),
            cardView("empty", { name: "Empty", text: "" }),
            {
              name: "Keep Left",
              text: "Left",
              cards: [cardView("left", { name: "Left Card", suit: "clubs", value: null, text: "Left text" })],
            },
          ],
          shownCards: [
            {
              label: "Cards at risk",
              cards: [
                cardView("moon", { name: "Moon", suit: null, value: 9, text: "Ghostly" }),
                cardView("bare", { name: "Bare", suit: null, value: null, text: "Plain" }),
              ],
            },
          ],
        },
        takenId: "a",
        result: [],
      }),
    );
    expect(text).toBe(
      [
        heading,
        intro,
        [
          "#12 event (tavern, HP 81/100, 300 chips, 2 advantage): Choose.",
          "Cards:",
          `  1. Sun ${sun}`,
          `  2. Sun ${sunAgain}`,
          `  3. Empty {"id":"empty","name":"Empty","suit":"hearts","value":5,"x":1}`,
          "Options:",
          "  - Keep Left: Left",
          `      Left Card {"id":"left","name":"Left Card","suit":"clubs","value":null,"x":1,"text":"Left text"}`,
          "Cards at risk:",
          `  Moon {"id":"moon","name":"Moon","suit":null,"value":9,"x":1,"text":"Ghostly"}`,
          `  Bare {"id":"bare","name":"Bare","suit":null,"value":null,"x":1,"text":"Plain"}`,
          "Actions:",
          "  - Take Sun (taken)",
          "  - Skip",
        ].join("\n"),
      ].join("\n\n"),
    );
    expect(text).not.toContain("Card texts");
  });

  it("keeps the oldest decisions that fit, and counts the later ones left out", () => {
    const decisions = [1, 2, 3].map((seq) => pastDecision({ seq }));
    const single = decisionsOf(pastDecision({ seq: 3 }));
    const block = single.slice(single.indexOf("#3 reward"));
    const gap = "\n\n".length;
    const two = decisionsSection(directionRequest({ decisions }), block.length * 2 + gap);
    expect(two).toContain("(1 later decision left out for length)");
    expect(two).not.toContain("#3 reward");
    expect(two.indexOf("#1 reward")).toBeLessThan(two.indexOf("#2 reward"));
    const one = decisionsSection(directionRequest({ decisions }), block.length * 2 + gap - 1);
    expect(one).toContain("(2 later decisions left out for length)");
    expect(one).not.toContain("#2 reward");
    expect(one).toContain("#1 reward");
    expect(one).not.toContain("#3 reward");
  });

  it("keeps nothing when the oldest decision alone is too long, and counts them all left out", () => {
    const decisions = [pastDecision({ seq: 1 }), pastDecision({ seq: 2 })];
    const text = decisionsSection(directionRequest({ decisions }), 10);
    expect(text).toBe(`${heading}\n\n${intro}\n\n(2 later decisions left out for length)`);
  });

  it("puts the left-out line after the kept decisions, not after the intro", () => {
    const decisions = [pastDecision({ seq: 1 }), pastDecision({ seq: 2 })];
    const alone = decisionsOf(pastDecision({ seq: 1 }));
    const block = alone.slice(alone.indexOf("#1 reward"));
    const text = decisionsSection(directionRequest({ decisions }), block.length);
    expect(text).toBe(`${heading}\n\n${intro}\n\n${block}\n\n(1 later decision left out for length)`);
  });

  it("puts the left-out line right after the kept decision's block, which holds its cards' JSON", () => {
    const withText = pastDecision({
      seq: 3,
      decision: {
        phase: "reward",
        prompt: "Choose a reward.",
        actions: [
          { id: "take", label: "Take Spade of 5's" },
          { id: "skip", label: "Skip the rewards" },
        ],
        options: [cardView("spade", { name: "Spade of 5's", text: "Heals you" })],
      },
      takenId: "take",
      result: [],
    });
    const alone = decisionsOf(withText);
    const block = alone.slice(alone.indexOf("#3 reward"));
    expect(block).toContain(
      `  1. Spade of 5's {"id":"spade","name":"Spade of 5's","suit":"hearts","value":5,"x":1,"text":"Heals you"}`,
    );
    const request = directionRequest({ decisions: [withText, pastDecision({ seq: 5 })] });
    const text = decisionsSection(request, block.length);
    expect(text).not.toContain("#5 reward");
    expect(text).toBe(`${heading}\n\n${intro}\n\n${block}\n\n(1 later decision left out for length)`);
  });

  describe("the deck at the start", () => {
    const ace = cardView("ace", { name: "Ace of Spades" });
    const seven = cardView("seven", { name: "7 of Hearts" });
    const foilSeven = cardView("foil-seven", { name: "7 of Hearts", foil: true });
    const joker = cardView("joker", { name: "Joker" });
    const blank = cardView("blank", { name: "" });
    const foilBlank = cardView("foil-blank", { name: "", foil: true });
    const ACE = `{"id":"ace","name":"Ace of Spades","suit":"hearts","value":5,"x":1}`;
    const SEVEN = `{"id":"seven","name":"7 of Hearts","suit":"hearts","value":5,"x":1}`;
    const FOIL_SEVEN = `{"id":"foil-seven","name":"7 of Hearts","suit":"hearts","value":5,"x":1,"foil":true}`;
    const JOKER = `{"id":"joker","name":"Joker","suit":"hearts","value":5,"x":1}`;
    const BLANK = `{"id":"blank","name":"","suit":"hearts","value":5,"x":1}`;
    const FOIL_BLANK = `{"id":"foil-blank","name":"","suit":"hearts","value":5,"x":1,"foil":true}`;

    // The section of one decision, with the deck at the start given.
    function sectionWith(startDeck: CardView[] | null): string {
      return decisionsSection(directionRequest({ decisions: [pastDecision()], startDeck }), DECISION_CHARS);
    }

    // The deck block of count cards with the given compact JSON, in order.
    function deckBlock(count: number, json: string[]): string {
      const cards = count === 1 ? "card" : "cards";
      return [`Deck at the start (${String(count)} ${cards}):`, `${FENCE}json`, `[${json.join(",")}]`, FENCE].join("\n");
    }

    it("lists the deck after the intro and before the decisions, as its compact JSON in deck order, identical cards apart", () => {
      expect(sectionWith([ace, ace, foilSeven, seven, joker])).toContain(
        `${intro}\n\n${deckBlock(5, [ACE, ACE, FOIL_SEVEN, SEVEN, JOKER])}\n\n#12 reward`,
      );
    });

    it("keeps a card with an empty name as it is, with foil true when it is foil", () => {
      expect(sectionWith([blank, foilBlank])).toContain(deckBlock(2, [BLANK, FOIL_BLANK]));
    });

    it("shows a deck of one card in the singular, and an empty deck as []", () => {
      expect(sectionWith([ace])).toContain(deckBlock(1, [ACE]));
      expect(decisionsSection(directionRequest({ decisions: [pastDecision()], startDeck: [] }), DECISION_CHARS)).toContain(
        `Deck at the start (0 cards):\n${FENCE}json\n[]\n${FENCE}\n\n#12 reward`,
      );
    });

    it("leaves the line out when the deck at the start is not known", () => {
      expect(sectionWith(null)).not.toContain("Deck at the start");
      expect(decisionsOf(pastDecision())).not.toContain("Deck at the start");
    });

    it("says there are none, and no deck line, when there are no decisions", () => {
      expect(decisionsSection(directionRequest({ startDeck: [ace] }), DECISION_CHARS)).toBe(`${heading}\n\n(none)`);
    });

    it("does not count the deck line toward decisionLogChars", () => {
      const alone = decisionsOf(pastDecision());
      const block = alone.slice(alone.indexOf("#12 reward"));
      const deck: CardView[] = [];
      for (let index = 0; index < 40; index += 1) {
        deck.push(cardView(`card-${String(index)}`, { name: `Card ${String(index)}` }));
      }
      const json = deck.map((card) => `{"id":"${card.id}","name":"${card.name}","suit":"hearts","value":5,"x":1}`);
      const text = decisionsSection(directionRequest({ decisions: [pastDecision()], startDeck: deck }), block.length);
      expect(text).toBe(`${heading}\n\n${intro}\n\n${deckBlock(40, json)}\n\n${block}`);
    });
  });
});

// A floor room as the bridge sends it in run.floorRooms. The section shows the name, so the id is the name here.
function floorRoom(name: string, type: string): { id: string; name: string; type: string } {
  return { id: name, name, type };
}

// A request in a run on the Lounge floor with these rooms, at slot encounterCount, in the phase (an event by default). The
// events are left out of the run when floorEvents is undefined, as an observation stored before the field has them.
function floorRequest(
  floorRooms: ({ id: string; name: string; type: string } | null)[],
  encounterCount: number,
  phase: DirectionRequest["phase"] = "event",
  floorEvents?: { id: string; name: string; type: string }[],
): DirectionRequest {
  const run = runState("Lounge", encounterCount, {
    floorRooms,
    ...(floorEvents === undefined ? {} : { floorEvents }),
  });
  return directionRequest({ phase, observation: makeObservation(7, ["a"], { run }) });
}

// The section's heading line and the given parts, the way floorSection joins them.
function sectionText(...parts: string[]): string {
  return ["## Events left on this floor (Lounge)", ...parts].join("\n\n");
}

describe("floorSection", () => {
  it("lists the certain events from the room in progress on, marks that one now, and the possible events in the undecided slots", () => {
    const section = floorSection(
      floorRequest(
        [
          floorRoom("Start of floor", "start_of_floor"),
          floorRoom("Stay a Night", "event"),
          null,
          floorRoom("Get a Lucky Charm!", "unique_event"),
          floorRoom("The Teacher", "boss"),
          floorRoom("Tarot Reading", "fortune_teller"),
          floorRoom("Win", "win_screen"),
        ],
        1,
        "event",
        [floorRoom("Have a Drink", "event")],
      ),
    );
    expect(section).toBe(
      sectionText(
        "Certain, in order:\n- now: Stay a Night\n- Get a Lucky Charm!\n- Tarot Reading",
        "Possible: some, all or none of these will come, in the 1 room not picked yet (each at most once):\n- Have a Drink",
      ),
    );
  });

  it("marks no event now on the room choice, where the slot at encounterCount is undecided, and lists a fixed room there with no now", () => {
    const section = floorSection(
      floorRequest(
        [floorRoom("Start of floor", "start_of_floor"), floorRoom("Stay a Night", "event"), null, floorRoom("Tarot Reading", "fortune_teller")],
        1,
        "room_choice",
        [floorRoom("Have a Drink", "event")],
      ),
    );
    expect(section).toBe(
      sectionText(
        "Certain, in order:\n- Stay a Night\n- Tarot Reading",
        "Possible: some, all or none of these will come, in the 1 room not picked yet (each at most once):\n- Have a Drink",
      ),
    );
  });

  it("drops the passed rooms, the markers, the fights and the screens, and says possible is none when no slot is undecided", () => {
    const section = floorSection(
      floorRequest(
        [
          floorRoom("Passed", "event"),
          floorRoom("Start of floor", "start_of_floor"),
          floorRoom("Interface", "interface"),
          floorRoom("The Manager", "opponent"),
          floorRoom("Unique", "unique_event"),
          floorRoom("Fortune", "fortune_teller"),
          floorRoom("Win", "win_screen"),
        ],
        2,
        "event",
        [floorRoom("Have a Drink", "event")],
      ),
    );
    expect(section).toBe(sectionText("Certain, in order:\n- Unique\n- Fortune", "Possible: none."));
  });

  it("says certain is none when only fights are left, and counts the undecided slots", () => {
    const section = floorSection(
      floorRequest([floorRoom("Passed", "event"), floorRoom("Foe", "opponent"), null, floorRoom("Win", "win_screen")], 1, "event", [
        floorRoom("Have a Drink", "event"),
      ]),
    );
    expect(section).toBe(
      sectionText(
        "Certain: none.",
        "Possible: some, all or none of these will come, in the 1 room not picked yet (each at most once):\n- Have a Drink",
      ),
    );
  });

  it("counts the undecided slots from encounterCount on in the plural, and lists every possible event in the given order", () => {
    const section = floorSection(
      floorRequest(
        [floorRoom("Start of floor", "start_of_floor"), floorRoom("Stay a Night", "event"), null, null, null, null, floorRoom("Win", "win_screen")],
        1,
        "event",
        [floorRoom("Have a Drink", "event"), floorRoom("Shop: 8 Cards", "shop")],
      ),
    );
    expect(section).toBe(
      sectionText(
        "Certain, in order:\n- now: Stay a Night",
        "Possible: some, all or none of these will come, in the 4 rooms not picked yet (each at most once):\n- Have a Drink\n- Shop: 8 Cards",
      ),
    );
  });

  it("says possible is none when no event is left to come, and when the run has no events field", () => {
    const rooms = [floorRoom("Start", "start_of_floor"), null, floorRoom("Win", "win_screen")];
    expect(floorSection(floorRequest(rooms, 1, "event", []))).toBe(sectionText("Certain: none.", "Possible: none."));
    expect(floorSection(floorRequest(rooms, 1))).toBe(sectionText("Certain: none.", "Possible: none."));
  });

  it("gives no section without a run, or without floor rooms", () => {
    expect(floorSection(directionRequest({ observation: makeObservation(7, ["a"]) }))).toBeNull();
    expect(floorSection(directionRequest())).toBeNull();
    expect(floorSection(floorRequest([], 0))).toBeNull();
  });

  it("has one heading line, and is the section the director sees, after the run state", () => {
    const request = floorRequest([floorRoom("Stay a Night", "event"), null], 0, "event", [floorRoom("Have a Drink", "event")]);
    const section = floorSection(request) ?? "";
    expect(section.split("\n").filter((line) => line.startsWith("#"))).toEqual(["## Events left on this floor (Lounge)"]);
    expect(directionSections(request, LOG_LIMITS).map((part) => part.heading)).toEqual([
      "## Run state",
      "## Events left on this floor (Lounge)",
      "## Round statistics",
      "## Decisions outside encounters since the last direction",
      "## Sleeve decisions since the last direction",
      "## Earlier directions",
    ]);
    const text = directionMessage(request, null, LOG_LIMITS);
    expect(text.indexOf("## Run state")).toBeLessThan(text.indexOf("## Events left on this floor (Lounge)"));
    expect(text.indexOf("## Events left on this floor (Lounge)")).toBeLessThan(text.indexOf("## Round statistics"));
    expect(text).toContain("- now: Stay a Night");
  });

  it("is in the director's message, and not in the memory auditor's", async () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const request = floorRequest([floorRoom("Stay a Night", "event"), null], 0, "event", [floorRoom("Have a Drink", "event")]);
    const audited = auditMessage(request, store, 40000);
    store.close();
    expect(audited).not.toContain("Events left on this floor");

    const h = harness({ director: [give("Play safer.")] });
    await runDirection(request, h.deps);
    expect(at(h.requests[0]?.messages ?? [], 1).content).toContain(
      "## Events left on this floor (Lounge)\n\nCertain, in order:\n- now: Stay a Night",
    );
  });
});
