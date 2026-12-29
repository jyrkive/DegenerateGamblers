import { describe, expect, it } from "vitest";
import type { TurnKind } from "../agent/outcome.js";
import { makeObservation } from "../agent/test-support.js";
import type { ScriptEntryView, ViewerEvent } from "./events.js";
import {
  applyEvent,
  clipScriptEntries,
  currentDecision,
  decisionCards,
  decodeTokensPerSecond,
  emptyFeed,
  headerTitle,
  modelTilesShown,
  outcomeLabel,
  phaseLabel,
  runElapsedMs,
  selectDecision,
  statusText,
  type FeedState,
  type ScriptCard,
} from "./feed.js";

const usage = { promptTokens: 1000, completionTokens: 200, reasoningTokens: 50, cachedTokens: 400 };

function run(state: FeedState, events: ViewerEvent[]): FeedState {
  return events.reduce(applyEvent, state);
}

function started(t = 1000): ViewerEvent {
  return {
    type: "run_started",
    runDir: "run",
    model: "xiaomi/mimo",
    reasoningEffort: "high",
    summarizeAtTokens: 2000,
    t,
  };
}

function observation(seq: number, t: number, frame: string | null = null): ViewerEvent {
  return { type: "observation", seq, observation: makeObservation(seq, ["a", "b"]), frame, t };
}

function reply(seq: number, t: number, overrides: Partial<Extract<ViewerEvent, { type: "reply" }>> = {}): ViewerEvent {
  return {
    type: "reply",
    seq,
    kind: "move",
    attempt: 1,
    reasoning: "think",
    content: "{}",
    usage,
    latencyMs: 1500,
    provider: "p",
    t,
    ...overrides,
  };
}

describe("applyEvent", () => {
  it("ignores a speech event: the alert is not a feed card", () => {
    const before = run(emptyFeed(), [started(), observation(1, 1100)]);
    const after = applyEvent(before, { type: "speech", seq: 1, emotion: "weary", text: "tough break", name: 1, audio: "/speech/1.wav", t: 1200 });
    expect(after).toEqual({ ...before, touched: [] });
  });

  it("builds a decision card through request, reply, answer and result", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100, "1.png"),
      { type: "request_started", seq: 1, kind: "move", attempt: 1, t: 1101 },
      reply(1, 1200),
      { type: "answer", seq: 1, actionId: "a", label: "Hit", invalid: null, t: 1201 },
      {
        type: "act_result",
        seq: 1,
        accepted: true,
        refusal: null,
        text: null,
        lines: ["## Result", "Accepted: a (Hit)", "- You drew a 5."],
        entries: [{ kind: "dialogue", text: "You drew a 5." }],
        t: 1300,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card).toMatchObject({
      key: "d1",
      seq: 1,
      frame: "1.png",
      reasoning: "think",
      thinkingMs: 1500,
      actionId: "a",
      label: "Hit",
      invalid: null,
      result: { accepted: true, refusal: null, entries: [{ kind: "dialogue", text: "You drew a 5." }] },
      warnings: [],
      memory: [],
    });
    expect(state.status).toBe("acting");
    expect(state.pending).toBeNull();
  });

  it("keeps the game entries of an act with its dialogue, in order", () => {
    const entries = [
      { kind: "dialogue" as const, text: "You drew a 5." },
      { kind: "game" as const, event: "card" as const, text: "You: Ace of Spades draw pile -> play pile" },
      { kind: "game" as const, event: "damage" as const, text: "Queen of the Stone Age (yours) dealt 8 damage to the foe" },
      { kind: "game" as const, event: "hp" as const, text: "Foe HP 45 -> 37 (-8)" },
      { kind: "game" as const, event: "charm" as const, text: "Your charm Lucky Coin activated" },
      { kind: "game" as const, event: "lock" as const, text: "You: Queen of Chess locked" },
    ];
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      { type: "answer", seq: 1, actionId: "hit", label: "Hit", invalid: null, t: 1201 },
      {
        type: "act_result",
        seq: 1,
        accepted: true,
        refusal: null,
        text: null,
        lines: [],
        entries: entries.map(({ kind, text }) => ({ kind, text })),
        t: 1300,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.kind === "decision" && card.result?.entries).toEqual(entries.map(({ kind, text }) => ({ kind, text })));
  });

  it("never takes the reply's content as reasoning", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      reply(1, 1200, { reasoning: null, content: '{"actionId":"hit"}' }),
    ]);
    const [card] = decisionCards(state.cards);
    expect(card).toMatchObject({ reasoning: null });
  });

  it("keeps a refusal's kind and text on the card, with no entries", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      { type: "act_result", seq: 1, accepted: false, refusal: "action_rejected", text: "no", lines: [], entries: [], t: 1300 },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.kind === "decision" && card.result).toEqual({ accepted: false, refusal: "action_rejected", text: "no", entries: [] });
  });

  it("follows the status through thinking, acting, summarizing and finishing", () => {
    let state = run(emptyFeed(), [started()]);
    expect(statusText(state)).toBe("STARTING");
    state = applyEvent(state, { type: "request_started", seq: 1, kind: "move", attempt: 1, t: 1 });
    expect(statusText(state)).toBe("THINKING");
    expect(state.pending).toEqual({ kind: "move", since: 1, speed: null });
    state = applyEvent(state, reply(1, 2));
    expect(statusText(state)).toBe("ACTING");
    state = applyEvent(state, { type: "request_started", seq: 1, kind: "summary", attempt: 1, t: 3 });
    expect(statusText(state)).toBe("SUMMARIZING");
    state = applyEvent(state, {
      type: "run_finished",
      outcome: "max_decisions",
      message: "done",
      decisions: 1,
      reAsks: 0,
      rejections: 0,
      requests: 2,
      summaries: 0,
      tokens: { prompt: 1, completion: 1, reasoning: 0, cached: 0 },
      wallMs: 9000,
      t: 4,
    });
    expect(statusText(state)).toBe("FINISHED: max decisions reached");
    expect(runElapsedMs(state, 99_999)).toBe(9000);
  });

  it("adds up usage over every reply, and keeps the last prompt size for the context gauge", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1),
      reply(1, 2, { usage: { ...usage, promptTokens: 1000, cachedTokens: 400 } }),
      reply(1, 3, { attempt: 2, usage: { ...usage, promptTokens: 1200, cachedTokens: 0 }, latencyMs: 500 }),
      reply(1, 4, { usage: null, latencyMs: null }),
    ]);
    expect(state.totals.promptTokens).toBe(2200);
    expect(state.totals.cachedTokens).toBe(400);
    expect(state.totals.thinkingMs).toBe(2000);
    expect(state.totals.lastPromptTokens).toBe(1200);
    expect(state.totals.decisions).toBe(1);
  });

  it("keeps the latest reasoning of a re-asked decision and records the invalid answer", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(2, 1),
      reply(2, 2, { reasoning: "first try" }),
      { type: "answer", seq: 2, actionId: null, label: null, invalid: "no action id", t: 3 },
      reply(2, 4, { attempt: 2, reasoning: "second try", content: "{}" }),
      { type: "notice", seq: 2, text: "re-asked the model", t: 5 },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.reasoning).toBe("second try");
    expect(card?.invalid).toBe("no action id");
    expect(card?.warnings).toEqual(["re-asked the model"]);
  });

  it("puts the memory rows of a move on its card, with a failed op as a bad row", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      {
        type: "memory",
        seq: 1,
        loaded: [{ path: "floor/tavern", title: "Tavern" }],
        ops: [
          { op: "save", path: "floor/tavern/note", ok: true },
          { op: "edit", path: "floor/x", ok: false, error: 'no memory at "floor/x"' },
        ],
        t: 3,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory).toEqual([
      { text: "Recalled floor/tavern: Tavern", bad: false },
      { text: "Saved floor/tavern/note", bad: false },
      { text: 'Failed edit floor/x: no memory at "floor/x"', bad: true },
    ]);
    expect(state.touched).toEqual(["d1"]);
  });

  it("names the parents a save created on its row", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      {
        type: "memory",
        seq: 1,
        loaded: [],
        ops: [
          { op: "save", path: "cards/glitched_card", ok: true, created: ["cards"] },
          { op: "save", path: "cards/bard", ok: true },
        ],
        t: 3,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory.map((row) => row.text)).toEqual([
      "Saved cards/glitched_card (created cards)",
      "Saved cards/bard",
    ]);
  });

  it("shows a link op as a linked row, with its path", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      {
        type: "memory",
        seq: 1,
        loaded: [],
        ops: [{ op: "link", path: "shops/slot_machine", ok: true }],
        t: 3,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory.map((row) => row.text)).toEqual(["Linked shops/slot_machine"]);
  });

  it("shows a conditions op as an updated row, and a failed one as a bad row", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      {
        type: "memory",
        seq: 1,
        loaded: [],
        ops: [
          { op: "conditions", path: "cards/glitched_card", ok: true },
          {
            op: "conditions",
            path: "cards/glitched_card",
            ok: false,
            error: "cannot remove card_owned 999: it is not a condition of \"cards/glitched_card\"",
          },
        ],
        t: 3,
      },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory).toEqual([
      { text: "Updated conditions of cards/glitched_card", bad: false },
      {
        text: 'Failed conditions cards/glitched_card: cannot remove card_owned 999: it is not a condition of "cards/glitched_card"',
        bad: true,
      },
    ]);
  });

  it("adds memory rows to the card of a later memory event, and ignores an event with nothing to show", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      { type: "memory", seq: 1, loaded: [], ops: [{ op: "load", path: "a", ok: true }], t: 3 },
      { type: "memory", seq: 1, loaded: [], ops: [{ op: "delete", path: "a", ok: true }], t: 4 },
      { type: "memory", seq: 1, loaded: [], ops: [], t: 5 },
      { type: "memory", seq: 9, loaded: [], ops: [{ op: "save", path: "b", ok: true }], t: 6 },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory.map((row) => row.text)).toEqual(["Loaded a", "Deleted a"]);
    expect(state.cards).toHaveLength(1);
  });

  it("puts the memory rows of a summary on the decision that came after it, and the summary in its own card", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(2, 2),
      { type: "summary", index: 1, text: "Summary text", t: 3 },
      { type: "memory", seq: 2, loaded: [], ops: [{ op: "save", path: "other", ok: true }], t: 4 },
    ]);
    const [card] = decisionCards(state.cards);
    expect(card?.memory).toEqual([{ text: "Saved other", bad: false }]);
    expect(state.cards.filter((existing) => existing.kind === "summary")).toHaveLength(1);
  });

  it("puts a notice without a decision in its own card, and summaries in theirs", () => {
    const state = run(emptyFeed(), [
      started(),
      { type: "notice", seq: null, text: "stall: waiting for the game", t: 2 },
      { type: "summary", index: 1, text: "Summary text", t: 3 },
    ]);
    expect(state.cards.map((card) => [card.kind, card.key])).toEqual([
      ["notice", "n0"],
      ["summary", "s1"],
    ]);
    expect(state.totals.summaries).toBe(1);
    expect(state.touched).toEqual(["s1"]);
  });

  it("shows each setup action the harness took as its own card, keyed by its screen and action", () => {
    const state = run(emptyFeed(), [
      started(),
      { type: "setup", seq: 1, actionId: "deck:glitched", label: "Play the Glitched deck", reason: "first offered priority deck", t: 2 },
      { type: "setup", seq: 2, actionId: "difficulty:0", label: "Difficulty: Play It Safe", reason: "configured difficulty", t: 3 },
      { type: "observation", seq: 3, observation: makeObservation(3, ["a"]), t: 4 },
    ]);
    expect(state.cards.map((card) => [card.kind, card.key])).toEqual([
      ["setup", "setup:1:deck:glitched"],
      ["setup", "setup:2:difficulty:0"],
      ["decision", "d3"],
    ]);
    expect(state.cards[0]).toMatchObject({ kind: "setup", label: "Play the Glitched deck", reason: "first offered priority deck" });
    expect(state.touched).toEqual(["d3"]);
  });

  it("reports the keys each event touched", () => {
    const state = run(emptyFeed(), [started(), observation(3, 2)]);
    expect(state.touched).toEqual(["d3"]);
    const next = applyEvent(state, { type: "answer", seq: 3, actionId: "a", label: "Hit", invalid: null, t: 3 });
    expect(next.touched).toEqual(["d3"]);
    expect(applyEvent(next, { type: "request_started", seq: 3, kind: "move", attempt: 1, t: 4 }).touched).toEqual([]);
  });

  it("starts over on a new run, so a second run in one stream gets its own feed", () => {
    const first = run(emptyFeed(), [started(), observation(1, 2)]);
    const second = run(first, [started(5000), observation(1, 6000)]);
    expect(second.generation).toBe(first.generation + 1);
    expect(decisionCards(second.cards)).toHaveLength(1);
    expect(second.run?.t).toBe(5000);
  });

  it("ignores a reply or answer for a decision it has not seen", () => {
    const state = run(emptyFeed(), [started(), reply(9, 2), { type: "answer", seq: 9, actionId: "a", label: "x", invalid: null, t: 3 }]);
    expect(state.cards).toEqual([]);
    expect(state.totals.thinkingMs).toBe(1500);
  });
});

describe("selection", () => {
  it("shows the newest decision until one is selected, then the selected one", () => {
    let state = run(emptyFeed(), [started(), observation(1, 2), observation(2, 3)]);
    expect(currentDecision(state)?.seq).toBe(2);
    state = selectDecision(state, 1);
    expect(currentDecision(state)?.seq).toBe(1);
    state = selectDecision(state, null);
    expect(currentDecision(state)?.seq).toBe(2);
  });

  it("has no current decision before the first observation", () => {
    expect(currentDecision(run(emptyFeed(), [started()]))).toBeNull();
  });
});

function streamDelta(overrides: Partial<Extract<ViewerEvent, { type: "reply_delta" }>> = {}): ViewerEvent {
  return { type: "reply_delta", seq: 1, kind: "move", attempt: 1, httpAttempt: 1, reasoning: "", content: "", t: 1500, ...overrides };
}

function requestStarted(seq: number, kind: "move" | "summary", t: number): ViewerEvent {
  return { type: "request_started", seq, kind, attempt: 1, t };
}

function provisionalCard(state: FeedState): Extract<FeedState["cards"][number], { kind: "provisional" }> | undefined {
  return state.cards.find((card) => card.key === "ps") as Extract<FeedState["cards"][number], { kind: "provisional" }> | undefined;
}

describe("streamed text", () => {
  it("grows a move's reasoning while the attempt holds, and starts again when the attempt changes", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestStarted(1, "move", 1200),
      streamDelta({ reasoning: "pick" }),
    ]);
    expect(currentDecision(state)).toMatchObject({ reasoning: "pick", streamKey: "1/1" });

    const grown = run(state, [streamDelta({ reasoning: "ed a" })]);
    expect(currentDecision(grown)).toMatchObject({ reasoning: "picked a", streamKey: "1/1" });
    expect(grown.touched).toEqual(["d1"]);

    const retried = run(grown, [streamDelta({ httpAttempt: 2, reasoning: "fresh" })]);
    expect(currentDecision(retried)).toMatchObject({ reasoning: "fresh", streamKey: "1/2" });
  });

  it("counts a discarded reply's usage and time, and keeps its streamed text until the reply that replaces it", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestStarted(1, "move", 1200),
      streamDelta({ reasoning: "loop loop" }),
      reply(1, 1300, { discarded: true, reasoning: "loop loop", content: null, latencyMs: 300 }),
    ]);
    expect(state.totals.promptTokens).toBe(usage.promptTokens);
    expect(state.totals.thinkingMs).toBe(300);
    expect(currentDecision(state)).toMatchObject({ reasoning: "loop loop", streamKey: "1/1" });

    const retried = run(state, [streamDelta({ httpAttempt: 2, reasoning: "clean" })]);
    expect(currentDecision(retried)).toMatchObject({ reasoning: "clean", streamKey: "1/2" });
  });

  it("ends the streaming when the reply arrives, keeping the shown text when the reply has no reasoning", () => {
    const streaming = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      streamDelta({ reasoning: "picked a" }),
    ]);
    const kept = run(streaming, [reply(1, 1800, { reasoning: null })]);
    expect(currentDecision(kept)).toMatchObject({ reasoning: "picked a", streamKey: null });

    const replaced = run(streaming, [reply(1, 1800, { reasoning: "final" })]);
    expect(currentDecision(replaced)).toMatchObject({ reasoning: "final", streamKey: null });
  });

  it("leaves a card alone for a delta with no text, which only feeds the speed meter", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      streamDelta({ reasoning: "picked" }),
      streamDelta({ httpAttempt: 2 }),
    ]);
    expect(currentDecision(state)).toMatchObject({ reasoning: "picked", streamKey: "1/1" });
    expect(state.touched).toEqual([]);
  });

  it("ignores deltas for a decision the feed has not seen", () => {
    const state = run(emptyFeed(), [started(), streamDelta({ seq: 9, reasoning: "x" })]);
    expect(state.cards).toEqual([]);
  });

  it("shows a summary being written on one provisional card, replaced by the summary card", () => {
    let state = run(emptyFeed(), [started(), requestStarted(1, "summary", 1200), streamDelta({ kind: "summary", reasoning: "w" })]);
    expect(provisionalCard(state)).toMatchObject({ kind: "provisional", reasoning: "w", text: "", streamKey: "1/1" });
    expect(state.touched).toEqual(["ps"]);

    state = run(state, [
      streamDelta({ kind: "summary", content: "Sum" }),
      streamDelta({ kind: "summary", content: "mary" }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "w", text: "Summary", streamKey: "1/1" });

    state = run(state, [{ type: "summary", index: 1, text: "Summary", t: 1900 }]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.cards.map((card) => card.key)).toEqual(["s1"]);
    expect(state.touched).toEqual(["ps", "s1"]);
  });

  it("ends the provisional card's streaming with the summary reply, and removes it when the run finishes first", () => {
    const streaming = run(emptyFeed(), [
      started(),
      requestStarted(1, "summary", 1200),
      streamDelta({ kind: "summary", content: "S" }),
    ]);
    const replied = run(streaming, [reply(1, 1800, { kind: "summary", reasoning: null })]);
    expect(provisionalCard(replied)).toMatchObject({ text: "S", streamKey: null });

    const finished = run(replied, [
      {
        type: "run_finished",
        outcome: "won",
        message: "done",
        decisions: 0,
        reAsks: 0,
        rejections: 0,
        requests: 0,
        summaries: 0,
        tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
        wallMs: 1,
        t: 2000,
      },
    ]);
    expect(provisionalCard(finished)).toBeUndefined();
    expect(finished.touched).toEqual(["ps"]);
  });

  it("stops a move's streaming when the run ends with no reply, keeping its text and touching its key", () => {
    const streaming = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestStarted(1, "move", 1200),
      streamDelta({ reasoning: "picked a" }),
    ]);
    const finished = run(streaming, [
      {
        type: "run_finished",
        outcome: "agent_error",
        message: "request failed",
        decisions: 1,
        reAsks: 0,
        rejections: 0,
        requests: 1,
        summaries: 0,
        tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
        wallMs: 1,
        t: 1900,
      },
    ]);
    expect(currentDecision(finished)).toMatchObject({ reasoning: "picked a", streamKey: null });
    expect(finished.touched).toEqual(["d1"]);
  });
});

describe("direction and memory search", () => {
  it("shows a direction as its own card, numbered within the run, and touches only its key", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      { type: "direction", seq: 1, text: "Play safer at low HP.", t: 1200 },
    ]);
    expect(state.cards.map((card) => [card.kind, card.key])).toEqual([
      ["decision", "d1"],
      ["direction", "dir1"],
    ]);
    expect(state.cards[1]).toMatchObject({ kind: "direction", index: 1, text: "Play safer at low HP." });
    expect(state.touched).toEqual(["dir1"]);
    expect(state.totals.decisions).toBe(1);
  });

  it("keeps a direction card apart from a decision with the same number", () => {
    const state = run(emptyFeed(), [
      started(),
      { type: "direction", seq: 1, text: "First.", t: 1000 },
      observation(1, 1100),
    ]);
    expect(state.cards.map((card) => card.key)).toEqual(["dir1", "d1"]);
  });

  it("leaves the decision card alone when a direction request streams and replies, and keeps the player's prompt size", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), reply(1, 1150, { usage: { ...usage, promptTokens: 900 } })]);
    const before = currentDecision(state);
    state = run(state, [
      { type: "request_started", seq: 1, kind: "direction", attempt: 1, t: 1200 },
      streamDelta({ seq: 1, kind: "direction", reasoning: "weighing" }),
      reply(1, 1300, { kind: "direction", reasoning: "director thoughts", usage: { ...usage, promptTokens: 4000 }, latencyMs: 700 }),
    ]);
    expect(currentDecision(state)).toEqual(before);
    expect(state.pending).toBeNull();
    expect(state.status).toBe("thinking");
    expect(state.touched).toEqual(["ps"]);
    expect(state.totals.lastPromptTokens).toBe(900);
    expect(state.totals.promptTokens).toBe(900 + 4000);
    expect(state.totals.thinkingMs).toBe(1500 + 700);
  });

  it("shows a memory search as a pending request and ignores its reply for the decision it shares a seq with", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), { type: "request_started", seq: 1, kind: "memory_search", attempt: 1, t: 1200 }]);
    expect(state.pending).toEqual({ kind: "memory_search", since: 1200, speed: null });
    expect(state.status).toBe("thinking");
    state = run(state, [reply(1, 1300, { kind: "memory_search", reasoning: null, content: "[]" })]);
    expect(state.pending).toBeNull();
    expect(currentDecision(state)).toMatchObject({ reasoning: null, thinkingMs: 0 });
  });

  it("shows a direction reply's reasoning on a provisional direction card, never a summary card", () => {
    const state = run(emptyFeed(), [
      started(),
      { type: "request_started", seq: 1, kind: "direction", attempt: 1, t: 1200 },
      reply(1, 1300, { kind: "direction", reasoning: "r", content: null }),
    ]);
    expect(state.cards).toEqual([
      {
        kind: "provisional",
        key: "ps",
        t: 1300,
        source: "direction",
        waiting: false,
        reasoning: "r",
        text: "",
        streamKey: null,
        searches: 0,
      },
    ]);
  });
});

describe("director's text", () => {
  function searchStarted(attempt: number, t: number): ViewerEvent {
    return { type: "request_started", seq: 1, kind: "memory_search", attempt, t };
  }

  function directorStarted(attempt: number, t: number): ViewerEvent {
    return { type: "request_started", seq: 1, kind: "direction", attempt, t };
  }

  function directorDelta(attempt: number, overrides: Partial<Extract<ViewerEvent, { type: "reply_delta" }>> = {}): ViewerEvent {
    return streamDelta({ seq: 1, kind: "direction", attempt, ...overrides });
  }

  function auditorStarted(attempt: number, t: number): ViewerEvent {
    return { type: "request_started", seq: 1, kind: "direction_review", attempt, t };
  }

  function auditorSearchStarted(attempt: number, t: number): ViewerEvent {
    return { type: "request_started", seq: 1, kind: "audit_search", attempt, t };
  }

  function auditorDelta(attempt: number, overrides: Partial<Extract<ViewerEvent, { type: "reply_delta" }>> = {}): ViewerEvent {
    return streamDelta({ seq: 1, kind: "direction_review", attempt, ...overrides });
  }

  function directionCard(state: FeedState): FeedState["cards"][number] | undefined {
    return state.cards.find((card) => card.key === "dir1");
  }

  it("streams the director's reasoning and text into a provisional card, which the direction card then replaces", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), directorStarted(1, 1200), directorDelta(1, { reasoning: "weigh" })]);
    expect(provisionalCard(state)).toMatchObject({ source: "direction", reasoning: "weigh", text: "", streamKey: "1/1/1" });
    expect(state.touched).toEqual(["ps"]);

    state = run(state, [directorDelta(1, { content: "Play" }), directorDelta(1, { content: " safer." })]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "weigh", text: "Play safer.", streamKey: "1/1/1" });

    state = run(state, [reply(1, 1800, { kind: "direction", reasoning: null, content: null })]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "weigh", text: "Play safer.", streamKey: null });

    state = run(state, [{ type: "direction", seq: 1, text: "Play safer.", t: 1900 }]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.cards.map((card) => card.key)).toEqual(["d1", "dir1"]);
    expect(directionCard(state)).toMatchObject({ kind: "direction", text: "Play safer.", reasoning: "weigh" });
    expect(state.touched).toEqual(["ps", "dir1"]);
  });

  it("keeps the reasoning of the director's last request, and starts each request's text again", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "first thoughts", content: "tool" }),
      reply(1, 1300, { kind: "direction", reasoning: "first thoughts", content: null }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "first thoughts", text: "tool", streamKey: null });

    state = run(state, [directorStarted(2, 1400)]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "", text: "", streamKey: null });

    state = run(state, [directorDelta(2, { reasoning: "final" })]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "final", text: "", streamKey: "1/2/1" });

    state = run(state, [
      reply(1, 1600, { attempt: 2, kind: "direction", reasoning: null, content: null }),
      { type: "direction", seq: 1, text: "Hold.", t: 1700 },
    ]);
    expect(directionCard(state)).toMatchObject({ reasoning: "final", text: "Hold." });
  });

  it("replaces the text of a request with the text of the next one, rather than appending to it", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { content: "first" }),
      directorDelta(2, { content: "second" }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ text: "second", streamKey: "1/2/1" });
  });

  it("keeps the director's text while its memory search runs, counting the search instead of showing it", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), directorStarted(1, 1200), directorDelta(1, { content: "Play" })]);
    state = run(state, [searchStarted(2, 1300), directorDelta(2, { kind: "memory_search", reasoning: "looking", content: '["floor/tavern"]' })]);
    expect(provisionalCard(state)).toMatchObject({ source: "direction", text: "Play", reasoning: "", streamKey: null, searches: 1 });
    expect(state.touched).toEqual([]);

    state = run(state, [reply(1, 1400, { attempt: 2, kind: "memory_search", reasoning: "looking", content: '["floor/tavern"]' })]);
    expect(provisionalCard(state)).toMatchObject({ text: "Play", searches: 1 });
    expect(state.touched).toEqual([]);
  });

  it("drops a direction card that never got its direction when the next move starts", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "weigh" }),
      reply(1, 1300, { kind: "direction", reasoning: "weigh", content: null }),
      { type: "request_started", seq: 1, kind: "move", attempt: 1, t: 1400 },
    ]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.touched).toEqual(["ps"]);
    expect(state.cards.map((card) => card.key)).toEqual(["d1"]);
  });

  it("drops a lingering direction card when a summary request starts, and the summary then streams on its own card", () => {
    const lingering = [started(), observation(1, 1100), directorStarted(1, 1200), directorDelta(1, { reasoning: "weigh" })];
    let state = run(emptyFeed(), [...lingering, requestStarted(1, "summary", 1300)]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.touched).toEqual(["ps"]);

    state = run(state, [streamDelta({ kind: "summary", content: "Sum" })]);
    expect(provisionalCard(state)).toMatchObject({ source: "summary", reasoning: "", text: "Sum", streamKey: "1/1" });

    state = run(state, [{ type: "summary", index: 1, text: "Sum", t: 1500 }]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.cards.map((card) => card.key)).toEqual(["d1", "s1"]);
  });

  it("drops a lingering direction card when the run finishes without a direction", () => {
    const finished = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "weigh" }),
      {
        type: "run_finished",
        outcome: "agent_error",
        message: "director failed",
        decisions: 1,
        reAsks: 0,
        rejections: 0,
        requests: 1,
        summaries: 0,
        tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
        wallMs: 1,
        t: 1400,
      },
    ]);
    expect(provisionalCard(finished)).toBeUndefined();
    expect(finished.touched).toEqual(["ps"]);
  });

  it("takes a replayed director's reasoning from its reply, since a replay has no deltas", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      reply(1, 1300, { kind: "direction", reasoning: "replayed thoughts", content: null }),
      { type: "direction", seq: 1, text: "Hold.", t: 1400 },
    ]);
    expect(directionCard(state)).toMatchObject({ kind: "direction", reasoning: "replayed thoughts", text: "Hold." });
    expect(state.cards.some((card) => card.kind === "provisional")).toBe(false);
  });

  it("gives a direction card no reasoning when its director sent none", () => {
    const state = run(emptyFeed(), [started(), observation(1, 1100), { type: "direction", seq: 1, text: "Hold.", t: 1200 }]);
    expect(directionCard(state)).toMatchObject({ kind: "direction", reasoning: null });
  });

  it("makes the provisional direction card from a direction reply when nothing streamed, as a reload or replay has it", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      reply(1, 1300, { kind: "direction", reasoning: "replayed thoughts", content: "Let me look." }),
    ]);
    expect(provisionalCard(state)).toMatchObject({
      source: "direction",
      reasoning: "replayed thoughts",
      text: "Let me look.",
      streamKey: null,
      searches: 0,
    });
    expect(state.touched).toEqual(["ps"]);
  });

  it("replaces the text streamed for a direction request with the reply's full text, without appending or duplicating", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "weigh", content: "Let" }),
      reply(1, 1300, { kind: "direction", reasoning: "weigh", content: "Let me look." }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "weigh", text: "Let me look.", streamKey: null });
    expect(state.cards.filter((card) => card.kind === "provisional")).toHaveLength(1);
  });

  it("keeps the streamed text when the direction reply has no text", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { content: "Let me look." }),
      reply(1, 1300, { kind: "direction", reasoning: null, content: "" }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ text: "Let me look.", streamKey: null });
  });

  it("leaves the card, its search count and the pending request alone while the memory auditor's requests run", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "weigh", content: "Play" }),
      searchStarted(2, 1300),
    ]);
    const before = state;
    expect(provisionalCard(state)).toMatchObject({ reasoning: "weigh", text: "Play", searches: 1, waiting: false });

    state = run(state, [auditorStarted(1, 1400), auditorSearchStarted(2, 1450)]);
    expect(provisionalCard(state)).toEqual(provisionalCard(before));
    expect(state.pending).toEqual({ kind: "memory_search", since: 1300, speed: null });
    expect(state.status).toBe(before.status);
    expect(state.touched).toEqual([]);

    state = run(state, [
      auditorDelta(1, { reasoning: "checking", content: "x" }),
      auditorDelta(2, { kind: "audit_search", reasoning: "looking" }),
    ]);
    expect(state).toEqual({ ...before, touched: [] });

    state = run(state, [
      reply(1, 1600, { attempt: 1, kind: "direction_review", reasoning: "audit thoughts", content: "x", usage: null }),
    ]);
    expect(provisionalCard(state)).toEqual(provisionalCard(before));
    expect(state.pending).toEqual({ kind: "memory_search", since: 1300, speed: null });
    expect(state.directorReasoning).toBe(before.directorReasoning);
    expect(state.touched).toEqual([]);
  });

  it("makes no card for the memory auditor's requests when the director has none yet", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      auditorStarted(1, 1200),
      auditorSearchStarted(2, 1250),
      auditorDelta(1, { reasoning: "checking" }),
      reply(1, 1300, { attempt: 1, kind: "direction_review", reasoning: "checked", content: "Final." }),
      reply(1, 1350, { attempt: 2, kind: "audit_search", reasoning: "looked", content: "[]" }),
    ]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(state.cards.map((card) => card.key)).toEqual(["d1"]);
    expect(state.pending).toBeNull();
    expect(state.status).toBe("starting");
    expect(state.directorReasoning).toBeNull();
  });

  it("does not drop the direction card when an auditor request starts, unlike any other request", () => {
    const lingering = [started(), observation(1, 1100), directorStarted(1, 1200), directorDelta(1, { reasoning: "weigh" })];
    for (const kind of ["direction_review", "audit_search"] as const) {
      const state = run(emptyFeed(), [...lingering, { type: "request_started", seq: 1, kind, attempt: 2, t: 1300 }]);
      expect(provisionalCard(state)).toMatchObject({ reasoning: "weigh", streamKey: "1/1/1" });
      expect(state.touched).toEqual([]);
    }
    const dropped = run(emptyFeed(), [...lingering, requestStarted(1, "move", 1300)]);
    expect(provisionalCard(dropped)).toBeUndefined();
  });

  it("counts the auditor's replies in the totals, but not as the player's context size or the director's reasoning", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), reply(1, 1150, { usage: { ...usage, promptTokens: 900 } })]);
    state = run(state, [
      directorStarted(1, 1200),
      reply(1, 1300, {
        kind: "direction",
        reasoning: "director thoughts",
        content: null,
        usage: { ...usage, promptTokens: 4000 },
        latencyMs: 700,
      }),
      reply(1, 1400, {
        kind: "direction_review",
        reasoning: "audit thoughts",
        content: null,
        usage: { ...usage, promptTokens: 6000 },
        latencyMs: 400,
      }),
      reply(1, 1450, {
        attempt: 2,
        kind: "audit_search",
        reasoning: null,
        content: "[]",
        usage: { ...usage, promptTokens: 300 },
        latencyMs: 100,
      }),
    ]);
    expect(state.totals.lastPromptTokens).toBe(900);
    expect(state.totals.promptTokens).toBe(900 + 4000 + 6000 + 300);
    expect(state.totals.completionTokens).toBe(4 * 200);
    expect(state.totals.thinkingMs).toBe(1500 + 700 + 400 + 100);
    expect(state.directorReasoning).toBe("director thoughts");
    expect(provisionalCard(state)).toMatchObject({ reasoning: "director thoughts", waiting: false });
  });

  it("marks the direction card as waiting for the memory audit, and stops its caret", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "weigh", content: "Play" }),
    ]);
    expect(provisionalCard(state)).toMatchObject({ waiting: false, streamKey: "1/1/1" });

    state = run(state, [{ type: "direction_waiting", seq: 1, t: 1500 }]);
    expect(provisionalCard(state)).toMatchObject({
      source: "direction",
      waiting: true,
      reasoning: "weigh",
      text: "Play",
      streamKey: null,
    });
    expect(state.touched).toEqual(["ps"]);
  });

  it("makes an empty waiting card when the director gave nothing before the wait", () => {
    const state = run(emptyFeed(), [started(), observation(1, 1100), { type: "direction_waiting", seq: 1, t: 1500 }]);
    expect(provisionalCard(state)).toEqual({
      kind: "provisional",
      key: "ps",
      t: 1500,
      source: "direction",
      waiting: true,
      reasoning: "",
      text: "",
      streamKey: null,
      searches: 0,
    });
    expect(state.touched).toEqual(["ps"]);
  });

  it("gives the merged direction in place of the waiting card, with the director's reasoning and not the auditor's", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { reasoning: "final thoughts" }),
      auditorStarted(1, 1210),
      reply(1, 1400, { attempt: 1, kind: "direction", reasoning: "final thoughts", content: null }),
      reply(1, 1450, { attempt: 1, kind: "direction_review", reasoning: "audit thoughts", content: null }),
      { type: "direction_waiting", seq: 1, t: 1500 },
    ]);
    expect(provisionalCard(state)).toMatchObject({ waiting: true, reasoning: "final thoughts" });

    state = run(state, [
      reply(1, 1600, { attempt: 2, kind: "direction_review", reasoning: "late audit", content: null }),
      { type: "direction", seq: 1, text: "Hold.\n- Delete tavern/x", t: 1700 },
    ]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(directionCard(state)).toMatchObject({
      kind: "direction",
      reasoning: "final thoughts",
      text: "Hold.\n- Delete tavern/x",
    });
    expect(state.touched).toEqual(["ps", "dir1"]);
  });

  it("starts a new director request without the waiting mark", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      directorDelta(1, { content: "Play" }),
      { type: "direction_waiting", seq: 1, t: 1500 },
    ]);
    expect(provisionalCard(state)).toMatchObject({ waiting: true });

    state = run(state, [directorStarted(2, 1600)]);
    expect(provisionalCard(state)).toMatchObject({ waiting: false, text: "", searches: 0, streamKey: null });

    state = run(state, [directorDelta(2, { reasoning: "again" })]);
    expect(provisionalCard(state)).toMatchObject({ waiting: false, reasoning: "again" });
  });

  it("counts a director's memory searches on its card, and a search with no card yet makes one", () => {
    let state = run(emptyFeed(), [started(), observation(1, 1100), searchStarted(2, 1200)]);
    expect(provisionalCard(state)).toMatchObject({ source: "direction", reasoning: "", text: "", streamKey: null, searches: 1 });
    expect(state.touched).toEqual(["ps"]);

    state = run(state, [searchStarted(3, 1300), searchStarted(4, 1400)]);
    expect(provisionalCard(state)).toMatchObject({ searches: 3 });
  });

  it("shows a replayed director's reasoning and search count, then restarts the count with its next request, then gives its direction", () => {
    let state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      directorStarted(1, 1200),
      reply(1, 1300, { kind: "direction", reasoning: "search for it", content: null }),
      searchStarted(2, 1400),
      searchStarted(3, 1500),
      searchStarted(4, 1600),
    ]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "search for it", searches: 3, streamKey: null });

    state = run(state, [directorStarted(5, 1700)]);
    expect(provisionalCard(state)).toMatchObject({ reasoning: "", text: "", searches: 0, streamKey: null });

    state = run(state, [
      reply(1, 1800, { attempt: 5, kind: "direction", reasoning: "final", content: null }),
      { type: "direction", seq: 1, text: "Hold.", t: 1900 },
    ]);
    expect(provisionalCard(state)).toBeUndefined();
    expect(directionCard(state)).toMatchObject({ kind: "direction", reasoning: "final", text: "Hold." });
  });
});

describe("feed labels", () => {
  it("builds the title from the model and the effort", () => {
    const state = run(emptyFeed(), [started()]);
    expect(headerTitle(state.run)).toBe("xiaomi/mimo (high) plays Dungeons & Degenerate Gamblers");
    expect(headerTitle(null)).toBe("Dungeons & Degenerate Gamblers");
  });

  it("names the outcomes and phases in words", () => {
    expect(outcomeLabel("won")).toBe("won");
    expect(outcomeLabel("bridge_error")).toBe("bridge error");
    expect(outcomeLabel("floor_complete")).toBe("floor complete");
    expect(phaseLabel("encounter_choice")).toBe("encounter choice");
  });

  it("lists decision cards only", () => {
    const state = run(emptyFeed(), [started(), observation(1, 2), { type: "summary", index: 1, text: "s", t: 3 }]);
    expect(decisionCards(state.cards).map((card) => card.key)).toEqual(["d1"]);
  });
});

describe("final turn", () => {
  // A won run: one decision, then the final turn at the won phase, offering only rejoice.
  const finalTurn: ViewerEvent[] = [
    { type: "observation", seq: 2, observation: makeObservation(2, ["rejoice"], { phase: "run_won" }), frame: null, t: 4 },
    { type: "request_started", seq: 2, kind: "final", attempt: 1, t: 5 },
    reply(2, 6, { kind: "final", reasoning: "looked back", content: '{"actionId":"rejoice"}' }),
    { type: "answer", seq: 2, actionId: "rejoice", label: "Rejoice", invalid: null, t: 7 },
  ];

  it("shows the final turn as a decision card with its reasoning and label, and does not count it as a decision", () => {
    const state = run(emptyFeed(), [started(), observation(1, 2), { type: "answer", seq: 1, actionId: "a", label: "label a", invalid: null, t: 3 }, ...finalTurn]);
    expect(decisionCards(state.cards).map((card) => card.key)).toEqual(["d1", "d2"]);
    expect(decisionCards(state.cards)[1]).toMatchObject({
      phase: "run_won",
      reasoning: "looked back",
      actionId: "rejoice",
      label: "Rejoice",
      result: null,
    });
    expect(state.totals.decisions).toBe(1);
  });

  it("shows thinking while the final turn is asked, and acting once it has replied", () => {
    const asking = run(emptyFeed(), [started(), ...finalTurn.slice(0, 2)]);
    expect(statusText(asking)).toBe("THINKING");
    const answering = run(asking, finalTurn.slice(2, 3));
    expect(statusText(answering)).toBe("ACTING");
  });
});

function manualStarted(t = 1000): ViewerEvent {
  return {
    type: "run_started",
    runDir: "",
    model: "",
    reasoningEffort: "",
    summarizeAtTokens: 0,
    driver: "manual",
    t,
  };
}

describe("manual runs", () => {
  it("names the player in the title and shows MANUAL until the run finishes", () => {
    const playing = run(emptyFeed(), [manualStarted(), observation(1, 2)]);
    expect(headerTitle(playing.run)).toBe("Manual play: Dungeons & Degenerate Gamblers");
    expect(statusText(playing)).toBe("MANUAL");
    const finished = run(playing, [
      {
        type: "run_finished",
        outcome: "interrupted",
        message: "manual session ended",
        decisions: 0,
        reAsks: 0,
        rejections: 0,
        requests: 0,
        summaries: 0,
        tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
        wallMs: 5,
        t: 9,
      },
    ]);
    expect(statusText(finished)).toBe("FINISHED: interrupted");
  });

  it("hides the model tiles for a manual run, and keeps them for an agent run", () => {
    expect(modelTilesShown(run(emptyFeed(), [manualStarted()]))).toBe(false);
    expect(modelTilesShown(run(emptyFeed(), [started()]))).toBe(true);
    expect(modelTilesShown(emptyFeed())).toBe(true);
  });

  it("keeps the agent's title and status when the run is the agent's", () => {
    const state = run(emptyFeed(), [started()]);
    expect(statusText(state)).toBe("STARTING");
    expect(headerTitle(state.run)).toBe("xiaomi/mimo (high) plays Dungeons & Degenerate Gamblers");
  });

  it("adds one card per decision number, however often it is observed", () => {
    const state = run(emptyFeed(), [manualStarted(), observation(1, 2), observation(1, 3), observation(2, 4)]);
    expect(decisionCards(state.cards).map((card) => card.key)).toEqual(["d1", "d2"]);
    expect(state.totals.decisions).toBe(2);
  });

  it("replaces the observation of a decision observed again, keeping its answer and result", () => {
    const again = makeObservation(1, ["a"]);
    const state = run(emptyFeed(), [
      manualStarted(),
      observation(1, 2),
      { type: "answer", seq: 1, actionId: "a", label: "Take it", invalid: null, t: 3 },
      { type: "act_result", seq: 1, accepted: false, refusal: "illegal_action", text: "No.", lines: [], entries: [], t: 4 },
      { type: "observation", seq: 1, observation: again, frame: null, t: 5 },
    ]);
    const cards = decisionCards(state.cards);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.observation).toBe(again);
    expect(cards[0]?.t).toBe(2);
    expect(cards[0]?.label).toBe("Take it");
    expect(cards[0]?.result?.refusal).toBe("illegal_action");
    expect(state.touched).toEqual(["d1"]);
  });
});

describe("run_code scripts", () => {
  function scriptCards(state: FeedState): ScriptCard[] {
    return state.cards.filter((card): card is ScriptCard => card.kind === "script");
  }

  function codeStarted(seq: number, callId: string, code: string, t: number): ViewerEvent {
    return { type: "code_started", seq, callId, code, t };
  }

  function codeFinished(callId: string, overrides: Partial<Extract<ViewerEvent, { type: "code_finished" }>> = {}): ViewerEvent {
    return {
      type: "code_finished",
      seq: 1,
      callId,
      outcome: "ok",
      output: "",
      entries: [],
      cpuMs: 3,
      wallMs: 40,
      killReason: null,
      env: { saved: [], forgot: [], notSaved: [] },
      t: 5,
      ...overrides,
    };
  }

  it("adds a script card when a call starts, and sets the status to acting", () => {
    const state = run(emptyFeed(), [started(), observation(1, 2), codeStarted(1, "call-1", "await hit();", 3)]);
    expect(scriptCards(state)).toMatchObject([{ kind: "script", key: "c1", seq: 1, callId: "call-1", code: "await hit();", finished: null }]);
    expect(state.status).toBe("acting");
    expect(state.touched).toEqual(["c1"]);
  });

  it("fills the finish of the card with the same call id, and touches only that card", () => {
    const state = run(emptyFeed(), [
      started(),
      codeStarted(1, "call-1", "console.log('hi');", 3),
      codeFinished("call-1", {
        output: "hi",
        entries: [{ kind: "text", style: "console", text: "hi" }],
        wallMs: 1200,
        t: 4,
      }),
    ]);
    expect(scriptCards(state)[0]?.finished).toEqual({
      outcome: "ok",
      output: "hi",
      entries: [{ kind: "text", style: "console", text: "hi" }],
      cpuMs: 3,
      wallMs: 1200,
      killReason: null,
      env: { saved: [], forgot: [], notSaved: [] },
    });
    expect(state.touched).toEqual(["c1"]);
  });

  it("gives two scripts with one call id two cards, and each finish fills its own", () => {
    const state = run(emptyFeed(), [
      started(),
      codeStarted(1, "call-1", "first();", 2),
      codeFinished("call-1", { output: "one", t: 3 }),
      codeStarted(2, "call-1", "second();", 4),
      codeFinished("call-1", { seq: 2, output: "two", t: 5 }),
    ]);
    const cards = scriptCards(state);
    expect(cards.map((card) => [card.key, card.code])).toEqual([
      ["c1", "first();"],
      ["c2", "second();"],
    ]);
    expect(cards.map((card) => card.finished?.output)).toEqual(["one", "two"]);
  });

  it("ignores a finish with no open card of its call id, including a second finish of one call", () => {
    const state = run(emptyFeed(), [
      started(),
      codeStarted(1, "call-1", "x();", 2),
      codeFinished("call-2", { output: "stray", t: 3 }),
      codeFinished("call-1", { output: "first", t: 4 }),
      codeFinished("call-1", { output: "second", t: 5 }),
    ]);
    expect(scriptCards(state)).toHaveLength(1);
    expect(scriptCards(state)[0]?.finished?.output).toBe("first");
    expect(state.touched).toEqual([]);
  });

  it("numbers the script cards from one in each run", () => {
    const first = run(emptyFeed(), [started(), codeStarted(1, "call-1", "a();", 2), codeStarted(1, "call-2", "b();", 3)]);
    expect(scriptCards(first).map((card) => card.key)).toEqual(["c1", "c2"]);
    const second = run(first, [started(9000), codeStarted(1, "call-1", "c();", 9001)]);
    expect(scriptCards(second).map((card) => card.key)).toEqual(["c1"]);
  });

  it("builds no script card from a list with no code events, as before", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 2),
      reply(1, 3),
      { type: "answer", seq: 1, actionId: "a", label: "Hit", invalid: null, t: 4 },
      { type: "act_result", seq: 1, accepted: true, refusal: null, text: null, lines: [], entries: [], t: 5 },
    ]);
    expect(state.cards.map((card) => card.kind)).toEqual(["decision"]);
    expect(state.scripts).toBe(0);
  });
});

describe("clipScriptEntries", () => {
  const act = (seq: number): ScriptEntryView => ({ kind: "act", seq, actionId: "a", label: "Hit", entries: [] });
  const text = (value: string): ScriptEntryView => ({ kind: "text", style: "console", text: value });
  const lines = (count: number): string => {
    const rows: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      rows.push(`line ${String(i)}`);
    }
    return rows.join("\n");
  };

  it("shows everything under the cap, with nothing hidden", () => {
    const entries = [act(1), text("a\nb")];
    expect(clipScriptEntries(entries, 25)).toEqual({ entries, hiddenLines: 0 });
  });

  it("shows everything exactly at the cap", () => {
    const entries = [act(1), text(lines(24))];
    expect(clipScriptEntries(entries, 25)).toEqual({ entries, hiddenLines: 0 });
  });

  it("cuts a text entry that crosses the cap to the lines that fit", () => {
    const clipped = clipScriptEntries([act(1), text(lines(30))], 25);
    expect(clipped).toEqual({ entries: [act(1), text(lines(24))], hiddenLines: 6 });
  });

  it("counts an act or a pick as one line", () => {
    const clipped = clipScriptEntries([act(1), act(2), act(3)], 2);
    expect(clipped).toEqual({ entries: [act(1), act(2)], hiddenLines: 1 });
  });

  it("hides the whole entries after the cap is used, and counts their lines", () => {
    const entries = [text(lines(25)), act(1), text("x\ny\nz")];
    expect(clipScriptEntries(entries, 25)).toEqual({ entries: [text(lines(25))], hiddenLines: 4 });
  });

  it("cuts a text entry to the lines left", () => {
    expect(clipScriptEntries([text("a\nb\nc\nd")], 2)).toEqual({ entries: [text("a\nb")], hiddenLines: 2 });
  });

  it("returns no entries and nothing hidden for no entries", () => {
    expect(clipScriptEntries([], 25)).toEqual({ entries: [], hiddenLines: 0 });
  });
});

describe("decode speed", () => {
  // A request of any kind starts, and its deltas stream at the given times.
  function requestOf(kind: TurnKind, t: number, seq = 1): ViewerEvent {
    return { type: "request_started", seq, kind, attempt: 1, t };
  }

  function deltaOf(kind: TurnKind, t: number, chars: { reasoning?: number; content?: number } = {}): ViewerEvent {
    return streamDelta({
      kind,
      t,
      reasoning: "r".repeat(chars.reasoning ?? 0),
      content: "c".repeat(chars.content ?? 0),
    });
  }

  it("meters the pending request's streamed characters, not counting its first delta", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      deltaOf("move", 1500, { reasoning: 100 }),
      deltaOf("move", 2500, { reasoning: 100 }),
      deltaOf("move", 3500, { content: 100 }),
    ]);
    expect(state.pending).toMatchObject({
      kind: "move",
      speed: { key: "1/1/1", startT: 1500, samples: [{ t: 2500, chars: 100 }, { t: 3500, chars: 100 }] },
    });
    // 200 characters over the 2 s from the first delta to the last; no calibration yet, so 4 characters a token.
    expect(decodeTokensPerSecond(state)).toBeCloseTo(25);
  });

  it("has no speed with no pending request, or before the span is a second", () => {
    expect(decodeTokensPerSecond(emptyFeed())).toBeNull();
    const early = run(emptyFeed(), [started(), observation(1, 1100), requestOf("move", 1200), deltaOf("move", 1500, { reasoning: 9 })]);
    expect(decodeTokensPerSecond(early)).toBeNull();
  });

  it("leaves the meter alone for the memory auditor's deltas, which run beside the director's", () => {
    const before = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      deltaOf("move", 1500, { reasoning: 10 }),
      deltaOf("move", 2500, { reasoning: 10 }),
    ]);
    const after = run(before, [deltaOf("direction_review", 3000, { reasoning: 5000 })]);
    expect(after.pending?.speed).toEqual(before.pending?.speed);
  });

  it("starts a new meter when the HTTP attempt changes, so a retry's text is not counted at once", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      deltaOf("move", 1500, { reasoning: 100 }),
      deltaOf("move", 2500, { reasoning: 100 }),
      streamDelta({ t: 4000, httpAttempt: 2, reasoning: "r".repeat(100) }),
    ]);
    expect(state.pending?.speed).toEqual({ key: "1/1/2", startT: 4000, samples: [] });
    // The figure of the first attempt stays until the retry measures its own.
    expect(decodeTokensPerSecond(state)).toBe(25);
  });

  it("meters a memory search's deltas, whose text is never shown", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("memory_search", 1200),
      deltaOf("memory_search", 1500, { reasoning: 100 }),
      deltaOf("memory_search", 2500, { content: 100 }),
    ]);
    expect(state.pending?.speed?.samples).toEqual([{ t: 2500, chars: 100 }]);
    expect(state.cards.some((card) => card.kind === "decision" && card.reasoning !== null)).toBe(false);
  });

  it("calibrates the characters per token from a reply, counting its tool-call characters", () => {
    const calibrated = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      reply(1, 1300, { reasoning: "r".repeat(30), content: "c".repeat(10), toolCallChars: 20, usage: { ...usage, completionTokens: 10 } }),
      requestOf("move", 2000),
      deltaOf("move", 2500, { reasoning: 100 }),
      deltaOf("move", 3500, { reasoning: 100 }),
    ]);
    // 60 characters in 10 tokens: 6 characters a token. The pending speed is 100 characters a second, so 100 / 6.
    expect(calibrated.calibration).toEqual({ move: { chars: 60, tokens: 10 } });
    expect(decodeTokensPerSecond(calibrated)).toBeCloseTo(100 / 6);
  });

  it("adds a reply's characters to the calibration of its kind, and keeps the director's apart", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      reply(1, 1300, { reasoning: "r".repeat(40), content: null, usage: { ...usage, completionTokens: 10 } }),
      requestOf("direction", 2000),
      deltaOf("direction", 2500, { content: 100 }),
      deltaOf("direction", 3500, { content: 100 }),
    ]);
    expect(state.calibration).toEqual({ move: { chars: 40, tokens: 10 } });
    // The director has no calibration of its own, so its speed uses the default of 4 characters a token.
    expect(decodeTokensPerSecond(state)).toBeCloseTo(25);
  });

  it("does not calibrate from a discarded reply, whose request is sent again", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      reply(1, 1300, { discarded: true, reasoning: "r".repeat(400), content: null, usage: { ...usage, completionTokens: 10 } }),
    ]);
    expect(state.calibration).toEqual({});
    expect(state.totals.completionTokens).toBe(10);
  });

  it("does not calibrate from a reply with no characters or no completion tokens", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      reply(1, 1300, { reasoning: null, content: null, usage: { ...usage, completionTokens: 10 } }),
      requestOf("move", 2000),
      reply(1, 2300, { reasoning: "r".repeat(40), content: null, usage: { ...usage, completionTokens: 0 } }),
    ]);
    expect(state.calibration).toEqual({});
  });

  it("meters a chunk of tool-call text alone, and leaves the cards and their touched keys alone", () => {
    const before = run(emptyFeed(), [started(), observation(1, 1100), requestOf("move", 1200), streamDelta({ reasoning: "picked" })]);
    const after = run(before, [streamDelta({ t: 2500, toolCallChars: 100 }), streamDelta({ t: 3500, toolCallChars: 100 })]);
    expect(after.pending?.speed?.samples).toEqual([
      { t: 2500, chars: 100 },
      { t: 3500, chars: 100 },
    ]);
    // 200 characters over the 2 s from the first delta to the last, at the default 4 characters a token.
    expect(decodeTokensPerSecond(after)).toBeCloseTo(25);
    expect(after.cards).toEqual(before.cards);
    expect(after.touched).toEqual([]);
  });

  it("creates no provisional direction card for a chunk of the director's tool-call text", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("direction", 1200),
      streamDelta({ kind: "direction", t: 1500, toolCallChars: 50 }),
      streamDelta({ kind: "direction", t: 2500, toolCallChars: 50 }),
    ]);
    expect(state.cards.some((card) => card.kind === "provisional")).toBe(false);
    expect(state.pending?.speed?.samples).toEqual([{ t: 2500, chars: 50 }]);
  });

  it("keeps the latest speed across a reply, a new request and a retry, and resets it on a new run", () => {
    const measured = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      streamDelta({ t: 1500, reasoning: "r".repeat(100) }),
      streamDelta({ t: 2500, reasoning: "r".repeat(100) }),
    ]);
    // 100 characters a second at the default 4 characters a token.
    expect(measured.lastSpeed).toBe(25);

    const replied = run(measured, [reply(1, 2600)]);
    expect(decodeTokensPerSecond(replied)).toBeNull();
    expect(replied.lastSpeed).toBe(25);

    const next = run(replied, [requestOf("move", 3000)]);
    expect(decodeTokensPerSecond(next)).toBe(25);

    const retried = run(next, [streamDelta({ t: 3200, httpAttempt: 2, reasoning: "fresh" })]);
    expect(decodeTokensPerSecond(retried)).toBe(25);

    const newRun = run(retried, [started(5000)]);
    expect(newRun.lastSpeed).toBeNull();
    expect(decodeTokensPerSecond(run(newRun, [requestOf("move", 5100)]))).toBeNull();
  });

  it("freezes a figure against the calibration that comes after it", () => {
    const measured = run(emptyFeed(), [
      started(),
      observation(1, 1100),
      requestOf("move", 1200),
      streamDelta({ t: 1500, reasoning: "r".repeat(100) }),
      streamDelta({ t: 2500, reasoning: "r".repeat(100) }),
    ]);
    // 60 characters in 10 tokens would be 6 characters a token, but the figure was measured before that reply.
    const calibrated = run(measured, [reply(1, 2600, { reasoning: "r".repeat(60), content: null, usage: { ...usage, completionTokens: 10 } })]);
    expect(calibrated.calibration).toEqual({ move: { chars: 60, tokens: 10 } });
    expect(decodeTokensPerSecond(run(calibrated, [requestOf("move", 3000)]))).toBe(25);
  });
});
