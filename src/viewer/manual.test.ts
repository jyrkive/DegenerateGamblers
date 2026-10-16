import { describe, expect, it } from "vitest";
import type { BridgeClient } from "../bridge-client/index.js";
import { actOk, bridgeError, makeObservation } from "../agent/test-support.js";
import type { ActResult } from "../protocol/messages.js";
import type { ViewerEventBody, ViewerSink } from "./events.js";
import { ViewerHub } from "./hub.js";
import { hubSink, ManualSession } from "./manual.js";

function recording(): { sink: ViewerSink; events: ViewerEventBody[] } {
  const events: ViewerEventBody[] = [];
  return {
    sink: {
      emit: (event) => {
        events.push(event);
      },
    },
    events,
  };
}

// A bridge whose act answers with the given result or throws the given error.
function bridge(result: ActResult | Error): Pick<BridgeClient, "act"> {
  return {
    act: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)),
  };
}

describe("ManualSession", () => {
  it("starts a manual run with no model and zero numbers", () => {
    const { sink, events } = recording();
    new ManualSession(sink).start();
    expect(events).toEqual([
      {
        type: "run_started",
        runDir: "",
        model: "",
        reasoningEffort: "",
        summarizeAtTokens: 0,
        maxCostUsdPerRun: 0,
        driver: "manual",
      },
    ]);
  });

  it("reports each observation under the current decision number, with no frame", () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    session.observed(makeObservation(7, ["a", "b"]));
    expect(events).toEqual([expect.objectContaining({ type: "observation", seq: 1, frame: null })]);
  });

  it("answers and reports an accepted act, then moves to the next decision number", async () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    const observation = makeObservation(1, ["a", "b"]);
    session.observed(observation);
    const label = observation.decision?.actions.find((action) => action.id === "a")?.label;
    const next = makeObservation(2, ["a"]);
    const log = [
      { kind: "dialogue" as const, text: "Hello" },
      { kind: "phase" as const, from: "encounter" as const, to: "run_won" as const },
      { kind: "note" as const, text: "noted" },
    ];

    const result = await session.act(bridge(actOk(next, log)), "a");

    expect(result).toEqual(actOk(next, log));
    expect(events.slice(1)).toEqual([
      { type: "answer", seq: 1, actionId: "a", label, invalid: null },
      {
        type: "act_result",
        seq: 1,
        accepted: true,
        refusal: null,
        text: null,
        lines: ["## Result", `Accepted: a (${String(label)})`, "- Hello", "- phase encounter -> run_won", "- noted"],
        entries: [
          { kind: "dialogue", text: "Hello" },
          { kind: "phase", text: "phase encounter -> run_won" },
          { kind: "note", text: "noted" },
        ],
      },
    ]);
    session.observed(next);
    expect(events[events.length - 1]).toEqual(expect.objectContaining({ type: "observation", seq: 2 }));
  });

  it("reports a refusal and throws it again, with the decision number kept", async () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    session.observed(makeObservation(1, ["a"]));
    const refused = bridgeError("illegal_action", "not legal", { errorText: "That is not a legal move." });

    await expect(session.act(bridge(refused), "a")).rejects.toBe(refused);

    expect(events.slice(2)).toEqual([
      {
        type: "act_result",
        seq: 1,
        accepted: false,
        refusal: "illegal_action",
        text: "That is not a legal move.",
        lines: ["## Result", "Refused (illegal_action): That is not a legal move.", "- (no messages)"],
        entries: [],
      },
    ]);
    session.observed(makeObservation(2, ["a"]));
    expect(events[events.length - 1]).toEqual(expect.objectContaining({ type: "observation", seq: 1 }));
  });

  it("reports no result for an error that is not a refusal, and throws it", async () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    const slow = bridgeError("timeout", "too slow");

    await expect(session.act(bridge(slow), "a")).rejects.toBe(slow);

    expect(events.map((event) => event.type)).toEqual(["answer"]);
  });

  it("uses the action id as its label when the latest observation does not list it", async () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    session.observed(makeObservation(1, ["a"]));

    await session.act(bridge(actOk(makeObservation(2, ["a"]))), "zz");

    expect(events[1]).toEqual({ type: "answer", seq: 1, actionId: "zz", label: "zz", invalid: null });
  });

  it("ends the run once, with zero totals and the interrupted outcome", () => {
    const { sink, events } = recording();
    const session = new ManualSession(sink);
    session.finish();
    session.finish();
    expect(events).toEqual([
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
        costUsd: 0,
        wallMs: expect.any(Number) as number,
      },
    ]);
  });

  it("publishes to a hub that has no run folder, stamping each event with its time", () => {
    const hub = new ViewerHub("live");
    const session = new ManualSession(hubSink(hub));
    session.start();
    session.observed(makeObservation(1, ["a"]));
    expect(hub.runDirectory).toBeNull();
    const events = hub.snapshot();
    expect(events.map((event) => event.type)).toEqual(["run_started", "observation"]);
    expect(events.every((event) => typeof event.t === "number")).toBe(true);
  });
});
