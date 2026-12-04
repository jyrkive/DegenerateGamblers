import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeObservation } from "../agent/test-support.js";
import type { LiveViewerEvent, ViewerEvent, ViewerEventBody } from "./events.js";
import { ViewerHub } from "./hub.js";
import { DECISION_FRAME_MAX_AGE_MS, DEFAULT_DELTA_INTERVAL_MS, RunViewer, type RunEventStore } from "./run-viewer.js";

interface FakeStore extends RunEventStore {
  frames: { seq: number; bytes: number }[];
  lines: ViewerEvent[];
}

function fakeStore(options: { failAppend?: boolean } = {}): FakeStore {
  const store: FakeStore = {
    frames: [],
    lines: [],
    appendEvent: async (event) => {
      await Promise.resolve();
      if (options.failAppend === true) {
        throw new Error("disk full");
      }
      store.lines.push(event);
    },
    saveFrame: async (seq, png) => {
      await Promise.resolve();
      store.frames.push({ seq, bytes: png.length });
    },
  };
  return store;
}

const runStarted: ViewerEventBody = {
  type: "run_started",
  runDir: "run",
  model: "stub",
  reasoningEffort: "high",
  summarizeAtTokens: 1000,
};

function observation(seq: number): ViewerEventBody {
  return { type: "observation", seq, observation: makeObservation(seq, ["a"]) };
}

interface Built {
  hub: ViewerHub;
  store: FakeStore;
  logs: string[];
  viewer: RunViewer;
}

function build(options: {
  now?: number;
  frame?: { png: Buffer; receivedAt: number } | null;
  saveDecisionFrames?: boolean;
  store?: FakeStore;
  logs?: string[];
}): Built {
  const hub = new ViewerHub("live");
  const store = options.store ?? fakeStore();
  const logs = options.logs ?? [];
  const viewer = new RunViewer({
    hub,
    store,
    saveDecisionFrames: options.saveDecisionFrames ?? true,
    latestFrame: () => options.frame ?? null,
    log: (line) => logs.push(line),
    clock: () => options.now ?? 10_000,
  });
  return { hub, store, logs, viewer };
}

describe("RunViewer", () => {
  it("stamps every event with the clock and publishes it to the hub in order", async () => {
    const { hub, store, viewer } = build({ now: 42 });
    viewer.emit(runStarted);
    viewer.emit(observation(1));
    expect(hub.snapshot().map((event) => event.type)).toEqual(["run_started", "observation"]);
    expect(hub.snapshot().every((event) => event.t === 42)).toBe(true);
    await viewer.flush();
    expect(store.lines.map((event) => event.type)).toEqual(["run_started", "observation"]);
  });

  it("attaches the latest frame to a decision that has a fresh one, and saves it as that decision's frame", async () => {
    const png = Buffer.from([1, 2, 3]);
    const { hub, store, viewer } = build({ now: 10_000, frame: { png, receivedAt: 10_000 - 500 } });
    viewer.emit(observation(5));
    await viewer.flush();
    const published = hub.snapshot()[0];
    expect(published?.type === "observation" && published.frame).toBe("5.png");
    expect(store.frames).toEqual([{ seq: 5, bytes: 3 }]);
    expect(store.lines[0]?.type === "observation" && store.lines[0].frame).toBe("5.png");
  });

  it("leaves the frame empty when the latest frame is older than the limit", async () => {
    const { hub, store, viewer } = build({
      now: 10_000,
      frame: { png: Buffer.from([1]), receivedAt: 10_000 - DECISION_FRAME_MAX_AGE_MS - 1 },
    });
    viewer.emit(observation(6));
    await viewer.flush();
    const published = hub.snapshot()[0];
    expect(published?.type === "observation" && published.frame).toBeNull();
    expect(store.frames).toEqual([]);
  });

  it("saves no decision frames when they are switched off, even with a fresh frame", async () => {
    const { store, viewer } = build({
      frame: { png: Buffer.from([1]), receivedAt: 10_000 },
      saveDecisionFrames: false,
    });
    viewer.emit(observation(7));
    await viewer.flush();
    expect(store.frames).toEqual([]);
    expect(store.lines[0]?.type === "observation" && store.lines[0].frame).toBeNull();
  });

  it("logs a failed write once and keeps the run's events in the hub", async () => {
    const logs: string[] = [];
    const { hub, viewer } = build({ store: fakeStore({ failAppend: true }), logs });
    viewer.emit(runStarted);
    viewer.emit(observation(1));
    await viewer.flush();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("disk full");
    expect(hub.snapshot()).toHaveLength(2);
  });
});

function streamed(seq: number, reasoning: string, content = "", kind: "move" | "summary" = "move"): ViewerEventBody {
  return { type: "reply_delta", seq, kind, attempt: 1, httpAttempt: 1, reasoning, content };
}

// The events the hub publishes to listeners, in order, from now on.
function listen(hub: ViewerHub): LiveViewerEvent[] {
  const seen: LiveViewerEvent[] = [];
  hub.subscribeEvents((event) => {
    seen.push(event);
  });
  return seen;
}

function reasoningOf(events: LiveViewerEvent[]): (string | null)[] {
  return events.map((event) => (event.type === "reply_delta" ? event.reasoning : null));
}

describe("RunViewer streamed text", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("merges a request's deltas and publishes the merged text at most once per interval, never storing it", async () => {
    const { hub, store, viewer } = build({});
    const seen = listen(hub);
    viewer.emit(streamed(1, "a"));
    viewer.emit(streamed(1, "b"));
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(reasoningOf(seen)).toEqual(["ab"]);

    viewer.emit(streamed(1, "c"));
    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(reasoningOf(seen)).toEqual(["ab", "c"]);
    expect(hub.snapshot()).toEqual([expect.objectContaining({ type: "reply_delta", reasoning: "abc" })]);

    await viewer.flush();
    expect(store.lines).toEqual([]);
  });

  it("publishes the waiting text before any other event, so the order is kept", () => {
    const { hub, viewer } = build({});
    const seen = listen(hub);
    viewer.emit(streamed(1, "a"));
    viewer.emit(observation(1));
    expect(seen.map((event) => event.type)).toEqual(["reply_delta", "observation"]);

    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(seen).toHaveLength(2);
  });

  it("publishes the waiting text at once when a delta of another request arrives", () => {
    const { hub, viewer } = build({});
    const seen = listen(hub);
    viewer.emit(streamed(1, "a"));
    viewer.emit(streamed(2, "b"));
    expect(seen.map((event) => [event.type === "reply_delta" && event.seq, event.type === "reply_delta" && event.reasoning]))
      .toEqual([[1, "a"]]);

    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(reasoningOf(seen)).toEqual(["a", "b"]);
  });

  it("sums the tool-call characters of merged deltas, and leaves the key out when none were added", () => {
    const { hub, viewer } = build({});
    const seen = listen(hub);
    const toolOnly = (toolCallChars: number): ViewerEventBody => ({
      type: "reply_delta",
      seq: 1,
      kind: "move",
      attempt: 1,
      httpAttempt: 1,
      reasoning: "",
      content: "",
      toolCallChars,
    });
    viewer.emit(toolOnly(5));
    viewer.emit(toolOnly(7));
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(seen).toEqual([expect.objectContaining({ type: "reply_delta", toolCallChars: 12 })]);

    viewer.emit(streamed(1, "text"));
    vi.advanceTimersByTime(DEFAULT_DELTA_INTERVAL_MS);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toHaveProperty("toolCallChars");
  });

  it("flush publishes the waiting text", async () => {
    const { hub, viewer } = build({});
    const seen = listen(hub);
    viewer.emit(streamed(1, "", "text"));
    await viewer.flush();
    expect(seen).toEqual([expect.objectContaining({ type: "reply_delta", content: "text" })]);
  });
});

describe("ViewerHub", () => {
  it("keeps the run's events, drops them on a new run, and keeps the latest frame", () => {
    const hub = new ViewerHub("live");
    hub.beginRun("first");
    hub.publish({ type: "notice", seq: 1, text: "a", t: 1 });
    expect(hub.snapshot()).toHaveLength(1);
    hub.beginRun("second");
    expect(hub.snapshot()).toEqual([]);
    expect(hub.runDirectory).toBe("second");
    hub.publishFrame(Buffer.from([9]));
    expect(hub.latestFrame()).toEqual(Buffer.from([9]));
  });

  it("keeps notifying other listeners when one throws", () => {
    const hub = new ViewerHub("live");
    const seen: number[] = [];
    hub.subscribeEvents(() => {
      throw new Error("broken connection");
    });
    hub.subscribeEvents((event) => seen.push(event.t));
    hub.publish({ type: "notice", seq: 1, text: "a", t: 5 });
    expect(seen).toEqual([5]);
  });

  it("stops notifying a listener after it unsubscribes", () => {
    const hub = new ViewerHub("live");
    let calls = 0;
    const unsubscribe = hub.subscribeFrames(() => {
      calls += 1;
    });
    hub.publishFrame(Buffer.from([1]));
    unsubscribe();
    hub.publishFrame(Buffer.from([2]));
    expect(calls).toBe(1);
  });
});
