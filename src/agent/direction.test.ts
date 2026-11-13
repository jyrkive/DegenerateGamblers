import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatRequest, ChatResult } from "../chat/types.js";
import { MemoryStore } from "../memory/store.js";
import type { TurnRecord } from "./loop.js";
import {
  DIRECTION_REQUEST_HEADING,
  DIRECTION_REVIEW_REQUEST_HEADING,
  DirectionTrigger,
  GIVE_DIRECTION,
  READ_MEMORIES,
  SEARCH_MEMORIES,
  directionMessage,
  directionSections,
  floorSection,
  reviewMessage,
  runDirection,
  type DirectionDeps,
  type DirectionRequest,
  type RequestMeta,
} from "./direction.js";
import type { DirectionConfig } from "./config.js";
import { renderMemory } from "./memory-search.js";
import { ENABLED_DIRECTION_CONFIG, callReply, makeObservation, reply, runState, testConfig } from "./test-support.js";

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

interface Harness {
  deps: DirectionDeps;
  requests: ChatRequest[];
  metas: RequestMeta[];
  turns: TurnRecord[];
}

// A director with scripted replies. Each request (the director's, the memory reviewer's and the memory search's) takes the
// next reply in order; an Error reply makes that request fail.
function harness(
  replies: (ChatResult | Error)[],
  options: { store?: MemoryStore | null; direction?: Partial<DirectionConfig>; random?: () => number } = {},
): Harness {
  const queue = [...replies];
  const requests: ChatRequest[] = [];
  const metas: RequestMeta[] = [];
  const turns: TurnRecord[] = [];
  const deps: DirectionDeps = {
    config: testConfig({ direction: { ...ENABLED_DIRECTION_CONFIG, ...options.direction } }),
    prompts: { system: "DIRECTOR SYSTEM", review: "REVIEW SYSTEM", search: "SEARCH SYSTEM" },
    store: options.store ?? null,
    complete: (request, meta) => {
      requests.push({ ...request, messages: request.messages.map((message) => ({ ...message })) });
      metas.push(meta);
      const next = queue.shift();
      if (next === undefined) {
        return Promise.reject(new Error("no reply left"));
      }
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    record: (turn) => {
      turns.push(turn);
      return Promise.resolve();
    },
    now: () => 0,
    random: options.random ?? Math.random,
  };
  return { deps, requests, metas, turns };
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
    observation: makeObservation(7, ["a"], { run: runState("floor 2", 3, { hp: 12 }) }),
    report: "## Round statistics\n(statistics)",
    summary: null,
    earlier: [],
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

describe("runDirection", () => {
  it("gives the trimmed direction of a give_direction call, with memory off offering only that tool and no review", async () => {
    const h = harness([callReply(GIVE_DIRECTION, { direction: "  Play safer.  " })]);
    const outcome = await runDirection(directionRequest(), h.deps);
    expect(outcome).toEqual({ kind: "given", text: "Play safer.", note: null });

    const [first] = h.requests;
    expect(first?.tools.map((tool) => tool.name)).toEqual([GIVE_DIRECTION]);
    expect(first?.model).toBe("test/model");
    expect(first?.maxOutputTokens).toBe(ENABLED_DIRECTION_CONFIG.maxOutputTokens);
    expect(first?.messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(at(first?.messages ?? [], 0).content).toBe("DIRECTOR SYSTEM");
    expect(at(first?.messages ?? [], 1).content.startsWith(DIRECTION_REQUEST_HEADING)).toBe(true);

    expect(h.metas).toEqual([{ seq: 7, kind: "direction", attempt: 1 }]);
    expect(h.turns.map((turn) => turn.kind)).toEqual(["direction"]);
    expect(h.turns[0]?.appended).toHaveLength(2);
    expect(h.turns[0]?.historyLength).toBe(2);
    expect(h.turns[0]?.toolCalls).toEqual([{ name: GIVE_DIRECTION, arguments: '{"direction":"  Play safer.  "}' }]);
  });

  it("searches and reads memories, then the memory reviewer gives the final direction", async () => {
    const store = memoryStore();
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "bluffing" }),
        reply('["notes/bluff"]'),
        callReply(READ_MEMORIES, { paths: ["notes/bluff"] }),
        callReply(GIVE_DIRECTION, { direction: "Stop bluffing." }),
        callReply(GIVE_DIRECTION, { direction: "Stop bluffing at low HP." }),
      ],
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Stop bluffing at low HP.", note: null });

    expect(h.metas.map((meta) => meta.kind)).toEqual(["direction", "memory_search", "direction", "direction", "direction_review"]);
    expect(h.turns.map((turn) => turn.kind)).toEqual(["direction", "memory_search", "direction", "direction", "direction_review"]);
    expect(h.requests[0]?.tools.map((tool) => tool.name)).toEqual([SEARCH_MEMORIES, READ_MEMORIES, GIVE_DIRECTION]);
    expect(h.requests[4]?.tools.map((tool) => tool.name)).toEqual([SEARCH_MEMORIES, READ_MEMORIES, GIVE_DIRECTION]);

    const search = h.requests[1];
    expect(search?.tools).toEqual([]);
    expect(at(search?.messages ?? [], 0)).toEqual({ role: "system", content: "SEARCH SYSTEM" });

    // The director's third request ends with the search's matches, its fourth with the read memory.
    expect(lastMessage(at(h.requests, 2)).content).toContain("notes/bluff");
    expect(lastMessage(at(h.requests, 3)).content).toContain("### notes/bluff: Bluffing");
  });

  it("reminds a reply with no tool call once, then gives up", async () => {
    const h = harness([reply("Just text."), reply("More text.")]);
    const outcome = await runDirection(directionRequest(), h.deps);
    expect(outcome).toEqual({ kind: "none", reason: `the director did not call ${GIVE_DIRECTION}` });
    expect(h.requests).toHaveLength(2);
    expect(lastMessage(at(h.requests, 1)).content).toContain(GIVE_DIRECTION);
  });

  it("takes a give that follows a reminder", async () => {
    const h = harness([reply("Thinking."), callReply(GIVE_DIRECTION, { direction: "Go." })]);
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", note: null });
  });

  it("refuses a give with an empty direction and asks again", async () => {
    const h = harness([callReply(GIVE_DIRECTION, { direction: "  " }), callReply(GIVE_DIRECTION, { direction: "Go." })]);
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Go.", note: null });
    expect(lastMessage(at(h.requests, 1)).content).toContain("needs a direction");
  });

  it("asks once more with give_direction alone after the tool rounds are used up", async () => {
    const h = harness(
      [callReply("unknown_tool", {}), callReply("unknown_tool", {}), callReply(GIVE_DIRECTION, { direction: "Forced." })],
      { direction: { maxToolRounds: 2 } },
    );
    expect(await runDirection(directionRequest(), h.deps)).toEqual({ kind: "given", text: "Forced.", note: null });
    const forced = at(h.requests, 2);
    expect(forced.tools.map((tool) => tool.name)).toEqual([GIVE_DIRECTION]);
    expect(lastMessage(forced).content).toContain("tool rounds are used up");
  });

  it("gives none when the forced request gives no direction", async () => {
    const h = harness([callReply("unknown_tool", {}), callReply("unknown_tool", {}), reply("Text only.")], {
      direction: { maxToolRounds: 2 },
    });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: `the director did not call ${GIVE_DIRECTION}`,
    });
  });

  it("gives none when the forced request calls a tool but gives no direction", async () => {
    const h = harness([callReply("unknown_tool", {}), callReply("unknown_tool", {}), callReply("unknown_tool", {})], {
      direction: { maxToolRounds: 2 },
    });
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: "the director gave no direction after its last tool round",
    });
  });

  it("gives none when a request fails, and records the failed request", async () => {
    const h = harness([new Error("connection reset")]);
    expect(await runDirection(directionRequest(), h.deps)).toEqual({
      kind: "none",
      reason: "the director failed: connection reset",
    });
    expect(h.turns).toHaveLength(1);
    expect(h.turns[0]?.modelError).toBe("connection reset");
    expect(h.turns[0]?.content).toBeNull();
  });

  it("returns a failed search as a tool result, and the director goes on", async () => {
    const store = memoryStore();
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        new Error("search down"),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go, reviewed." }),
      ],
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Go, reviewed.", note: null });
    expect(lastMessage(at(h.requests, 2)).content).toBe(`${sampleLine(1, 1)}\n\nThe search failed: search down`);
    expect(h.turns.map((turn) => turn.kind)).toEqual(["direction", "memory_search", "direction", "direction_review"]);
  });

  it("tells the director when a search matches nothing", async () => {
    const store = memoryStore();
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        reply("[]"),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
      ],
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(lastMessage(at(h.requests, 2)).content).toBe(`${sampleLine(1, 1)}\n\nNo memory under any path matches "x".`);
  });

  it("searches a random sample of the memories when the path is empty, and says so first", async () => {
    const store = storeOf(5);
    // The store also holds the empty parent notes, which the sample leaves out.
    const withText = store.list().filter((memory) => memory.text !== "");
    // The sample budget holds exactly two memories. A rng of 0 gives every memory the same key, so the sample keeps the
    // path order: notes/m1 and notes/m2.
    const pair = renderMemory(at(withText, 0)).length + 2 + renderMemory(at(withText, 1)).length;
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        reply('["notes/m2"]'),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
      ],
      { store, direction: { searchSampleChars: pair }, random: () => 0 },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const userMessage = at(at(h.requests, 1).messages, 1).content;
    expect(userMessage).toContain("### notes/m1: Memory 1");
    expect(userMessage).toContain("### notes/m2: Memory 2");
    expect(userMessage).not.toContain("notes/m3");
    expect(lastMessage(at(h.requests, 2)).content).toBe(
      `${sampleLine(2, 5)}\n\nMatches (1):\n\n### notes/m2: Memory 2\n\nText 2.`,
    );
  });

  it("searches every memory under a path, with no sample line, whatever the sample size", async () => {
    const store = storeOf(5);
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "notes", criteria: "x" }),
        reply("[]"),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
      ],
      { store, direction: { searchSampleChars: 1 } },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    const userMessage = at(at(h.requests, 1).messages, 1).content;
    for (let index = 1; index <= 5; index += 1) {
      expect(userMessage).toContain(`### notes/m${String(index)}: Memory ${String(index)}`);
    }
    expect(lastMessage(at(h.requests, 2)).content).toBe('No memory under "notes" matches "x".');
  });

  it("says the sample covers every memory when they all fit", async () => {
    const store = storeOf(2);
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        reply("[]"),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
      ],
      { store },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();
    expect(lastMessage(at(h.requests, 2)).content).toBe(`${sampleLine(2, 2)}\n\nNo memory under any path matches "x".`);
  });

  it("sends the memory search's requests with the search reasoning effort, and the conversations' with the player's", async () => {
    const store = memoryStore();
    const h = harness(
      [
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        reply("[]"),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
        callReply(GIVE_DIRECTION, { direction: "Go." }),
      ],
      { store, direction: { searchReasoningEffort: "minimal" } },
    );
    await runDirection(directionRequest(), h.deps);
    store.close();

    expect(h.metas.map((meta) => meta.kind)).toEqual(["direction", "memory_search", "direction", "direction_review"]);
    expect(h.requests.map((request) => request.reasoningEffort)).toEqual(["high", "minimal", "high", "high"]);
    expect(h.requests[1]?.maxOutputTokens).toBe(ENABLED_DIRECTION_CONFIG.maxOutputTokens);
  });

  it("makes the memory reviewer's draft the final direction, with its own system prompt and request", async () => {
    const store = memoryStore();
    const h = harness([callReply(GIVE_DIRECTION, { direction: "Draft direction." }), callReply(GIVE_DIRECTION, { direction: "Final." })], {
      store,
    });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Final.", note: null });

    expect(h.metas).toEqual([
      { seq: 7, kind: "direction", attempt: 1 },
      { seq: 7, kind: "direction_review", attempt: 2 },
    ]);
    expect(h.turns.map((turn) => turn.kind)).toEqual(["direction", "direction_review"]);
    const review = at(h.requests, 1);
    expect(at(review.messages, 0).content).toBe("REVIEW SYSTEM");
    const userMessage = at(review.messages, 1).content;
    expect(userMessage.startsWith(DIRECTION_REVIEW_REQUEST_HEADING)).toBe(true);
    expect(userMessage).toContain("## Draft direction\n\nDraft direction.");
    expect(h.turns[1]?.historyLength).toBe(2);
  });

  it("keeps the draft, with a note, when the memory reviewer's request fails", async () => {
    const store = memoryStore();
    const h = harness([callReply(GIVE_DIRECTION, { direction: "Draft." }), new Error("connection reset")], { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Draft.", note: "the memory reviewer failed: connection reset" });
    expect(h.turns[1]?.modelError).toBe("connection reset");
  });

  it("keeps the draft, with a note, when the memory reviewer gives no direction", async () => {
    const store = memoryStore();
    const h = harness([callReply(GIVE_DIRECTION, { direction: "Draft." }), reply("Just text."), reply("More text.")], {
      store,
    });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({
      kind: "given",
      text: "Draft.",
      note: "the memory reviewer did not call give_direction",
    });
  });

  it("does not run the memory reviewer when the director gives no draft", async () => {
    const store = memoryStore();
    const h = harness([reply("Just text."), reply("More text.")], { store });
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "none", reason: `the director did not call ${GIVE_DIRECTION}` });
    expect(h.metas.map((meta) => meta.kind)).toEqual(["direction", "direction"]);
  });

  it("numbers the attempts of both conversations in one count", async () => {
    const store = memoryStore();
    const h = harness(
      [
        callReply(GIVE_DIRECTION, { direction: "Draft." }),
        callReply(SEARCH_MEMORIES, { path: "", criteria: "x" }),
        reply("[]"),
        callReply(GIVE_DIRECTION, { direction: "Final." }),
      ],
      { store },
    );
    const outcome = await runDirection(directionRequest(), h.deps);
    store.close();
    expect(outcome).toEqual({ kind: "given", text: "Final.", note: null });
    expect(h.metas).toEqual([
      { seq: 7, kind: "direction", attempt: 1 },
      { seq: 7, kind: "direction_review", attempt: 2 },
      { seq: 7, kind: "memory_search", attempt: 3 },
      { seq: 7, kind: "direction_review", attempt: 4 },
    ]);
  });
});

describe("directionMessage", () => {
  it("shows the request, the run state, the statistics, the latest summary and the earlier directions", () => {
    const text = directionMessage(
      directionRequest({ summary: "The run so far.", earlier: ["Stop bluffing.", "Rest first."] }),
      null,
    );
    expect(text.startsWith(DIRECTION_REQUEST_HEADING)).toBe(true);
    expect(text).toContain('"floor":"floor 2"');
    expect(text).toContain('"hp":12');
    expect(text).toContain("## Round statistics\n(statistics)");
    expect(text).toContain("## Latest run summary\n\nThe run so far.");
    expect(text).toContain("## Earlier directions\n\n1. Stop bluffing.\n\n2. Rest first.");
    expect(text).not.toContain("## Memory index");
  });

  it("says the player can't see nextDraw when nothing in the run has foresight", () => {
    const text = directionMessage(directionRequest(), null);
    expect(text).toContain("can't see `nextDraw`");
  });

  it("says there are none earlier, and leaves the summary out when there is none", () => {
    const text = directionMessage(directionRequest(), null);
    expect(text).toContain("## Earlier directions\n\n(none yet)");
    expect(text).not.toContain("## Latest run summary");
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
    const text = directionMessage(directionRequest(), store);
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

describe("reviewMessage", () => {
  it("shows the request, the director's sections, the draft, the full memory index and the always memories", () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    store.apply(
      { op: "save", path: "rules", title: "Rules", text: "ALWAYS TEXT", conditions: [{ kind: "always", id: null }] },
      { runId: null, model: null },
    );
    store.apply(
      { op: "save", path: "notes/bluff/detail", title: "Detail", text: "NESTED TEXT", conditions: [] },
      { runId: null, model: null },
    );
    const text = reviewMessage(
      directionRequest({ summary: "The run so far.", earlier: ["Stop bluffing."] }),
      "Draft text.",
      store,
      4000,
    );
    store.close();
    expect(text.startsWith(DIRECTION_REVIEW_REQUEST_HEADING)).toBe(true);
    expect(text).toContain("## Run state");
    expect(text).toContain("## Round statistics\n(statistics)");
    expect(text).toContain("## Latest run summary\n\nThe run so far.");
    expect(text).toContain("## Earlier directions\n\n1. Stop bluffing.");
    expect(text).toContain("## Draft direction\n\nDraft text.");
    expect(text).toContain("notes/bluff/detail: Detail");
    expect(text).toContain("## Always memories\n\n### rules: Rules\n\nALWAYS TEXT");
    expect(text).not.toContain("NESTED TEXT");
    expect(text.indexOf("## Draft direction")).toBeLessThan(text.indexOf("## Memory index"));
    expect(text).not.toContain("Left out for length");
  });

  it("names the sections it leaves out for length, and leaves their text out", () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const text = reviewMessage(directionRequest(), "Draft text.", store, 40);
    store.close();
    expect(text).toContain("Left out for length (over 40 characters): ## Run state.");
    expect(text).toContain("## Round statistics\n(statistics)");
    expect(text).not.toContain("```json");
  });
});

describe("directionSections", () => {
  it("cuts the statistics report before each heading, and adds the run state, the summary and the earlier directions", () => {
    const sections = directionSections(
      directionRequest({
        report: "## Round statistics\n(statistics)\n### Cards\nrow one\n\n",
        summary: "The run so far.",
        earlier: ["Stop bluffing."],
      }),
    );
    expect(sections.map((section) => section.heading)).toEqual([
      "## Run state",
      "## Round statistics",
      "### Cards",
      "## Latest run summary",
      "## Earlier directions",
    ]);
    expect(at(sections, 1).text).toBe("## Round statistics\n(statistics)");
    expect(at(sections, 2).text).toBe("### Cards\nrow one");
    expect(at(sections, 3).text).toBe("## Latest run summary\n\nThe run so far.");
  });

  it("keeps the lines before the first heading as their own part", () => {
    const sections = directionSections(directionRequest({ report: "Lead line\n## Round statistics\n(statistics)" }));
    expect(sections.map((section) => section.heading)).toEqual(["## Run state", "Lead line", "## Round statistics", "## Earlier directions"]);
  });

  it("has no statistics part for an empty report", () => {
    const sections = directionSections(directionRequest({ report: "" }));
    expect(sections.map((section) => section.heading)).toEqual(["## Run state", "## Earlier directions"]);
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

  it("has one heading line, and is the section the director and the reviewer see, after the run state", () => {
    const request = floorRequest([floorRoom("Stay a Night", "event"), null], 0, "event", [floorRoom("Have a Drink", "event")]);
    const section = floorSection(request) ?? "";
    expect(section.split("\n").filter((line) => line.startsWith("#"))).toEqual(["## Events left on this floor (Lounge)"]);
    expect(directionSections(request).map((part) => part.heading)).toEqual([
      "## Run state",
      "## Events left on this floor (Lounge)",
      "## Round statistics",
      "## Earlier directions",
    ]);
    const text = directionMessage(request, null);
    expect(text.indexOf("## Run state")).toBeLessThan(text.indexOf("## Events left on this floor (Lounge)"));
    expect(text.indexOf("## Events left on this floor (Lounge)")).toBeLessThan(text.indexOf("## Round statistics"));
    expect(text).toContain("- now: Stay a Night");
  });

  it("is in the reviewer's message, and the director's conversation gets it", async () => {
    const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
    const request = floorRequest([floorRoom("Stay a Night", "event"), null], 0, "event", [floorRoom("Have a Drink", "event")]);
    const review = reviewMessage(request, "Draft text.", store, 4000);
    store.close();
    expect(review).toContain("## Events left on this floor (Lounge)\n\nCertain, in order:\n- now: Stay a Night");
    expect(review).not.toContain("Left out for length");

    const h = harness([callReply(GIVE_DIRECTION, { direction: "Play safer." })]);
    await runDirection(request, h.deps);
    expect(at(h.requests[0]?.messages ?? [], 1).content).toContain("## Events left on this floor (Lounge)");
  });
});
