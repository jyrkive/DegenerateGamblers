import { describe, expect, it } from "vitest";
import { makeObservation } from "../agent/test-support.js";
import type { ViewerEvent } from "./events.js";
import {
  applyEvent,
  currentDecision,
  decisionCards,
  emptyFeed,
  headerTitle,
  outcomeLabel,
  phaseLabel,
  runCostUsd,
  runElapsedMs,
  selectDecision,
  statusText,
  type FeedState,
} from "./feed.js";

const usage = { promptTokens: 1000, completionTokens: 200, reasoningTokens: 50, cachedTokens: 400, costUsd: 0.01 };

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
    maxCostUsdPerRun: 1,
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
  it("builds a decision card through request, reply, answer and result", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1100, "1.png"),
      { type: "request_started", seq: 1, kind: "move", attempt: 1, structuredOutput: true, t: 1101 },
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
    });
    expect(state.status).toBe("acting");
    expect(state.pending).toBeNull();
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
    state = applyEvent(state, { type: "request_started", seq: 1, kind: "move", attempt: 1, structuredOutput: false, t: 1 });
    expect(statusText(state)).toBe("THINKING");
    expect(state.pending).toEqual({ kind: "move", since: 1 });
    state = applyEvent(state, reply(1, 2));
    expect(statusText(state)).toBe("ACTING");
    state = applyEvent(state, { type: "request_started", seq: 1, kind: "summary", attempt: 1, structuredOutput: false, t: 3 });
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
      costUsd: 0.5,
      wallMs: 9000,
      t: 4,
    });
    expect(statusText(state)).toBe("FINISHED: max decisions reached");
    expect(runElapsedMs(state, 99_999)).toBe(9000);
    expect(runCostUsd(state)).toBe(0.5);
  });

  it("adds up usage over every reply, and keeps the last prompt size for the context gauge", () => {
    const state = run(emptyFeed(), [
      started(),
      observation(1, 1),
      reply(1, 2, { usage: { ...usage, promptTokens: 1000, cachedTokens: 400, costUsd: 0.01 } }),
      reply(1, 3, { attempt: 2, usage: { ...usage, promptTokens: 1200, cachedTokens: 0, costUsd: 0.02 }, latencyMs: 500 }),
      reply(1, 4, { usage: null, latencyMs: null }),
    ]);
    expect(state.totals.promptTokens).toBe(2200);
    expect(state.totals.cachedTokens).toBe(400);
    expect(state.totals.costUsd).toBeCloseTo(0.03);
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

  it("reports the keys each event touched", () => {
    const state = run(emptyFeed(), [started(), observation(3, 2)]);
    expect(state.touched).toEqual(["d3"]);
    const next = applyEvent(state, { type: "answer", seq: 3, actionId: "a", label: "Hit", invalid: null, t: 3 });
    expect(next.touched).toEqual(["d3"]);
    expect(applyEvent(next, { type: "request_started", seq: 3, kind: "move", attempt: 1, structuredOutput: true, t: 4 }).touched).toEqual([]);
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

describe("feed labels", () => {
  it("builds the title from the model and the effort", () => {
    const state = run(emptyFeed(), [started()]);
    expect(headerTitle(state.run)).toBe("xiaomi/mimo (high) plays Dungeons & Degenerate Gamblers");
    expect(headerTitle(null)).toBe("Dungeons & Degenerate Gamblers");
  });

  it("names the outcomes and phases in words", () => {
    expect(outcomeLabel("won")).toBe("won");
    expect(outcomeLabel("bridge_error")).toBe("bridge error");
    expect(phaseLabel("encounter_choice")).toBe("encounter choice");
  });

  it("lists decision cards only", () => {
    const state = run(emptyFeed(), [started(), observation(1, 2), { type: "summary", index: 1, text: "s", t: 3 }]);
    expect(decisionCards(state.cards).map((card) => card.key)).toEqual(["d1"]);
  });
});
