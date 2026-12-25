import { describe, expect, it } from "vitest";
import { compressText } from "../db/compress.js";
import { LogStore } from "../logs/store.js";
import { parseEventLine, readRunEvents } from "./replay.js";

const RUN_ID = "agent-1";
const good = JSON.stringify({ type: "notice", seq: 1, text: "hello", t: 1 });

// Stores a body as-is, the way a damaged or hand-edited row would hold it.
function insertRawEvent(store: LogStore, n: number, text: string): void {
  store.db
    .prepare("INSERT INTO events (run_id, n, t, type, seq, body) VALUES (?, ?, ?, ?, ?, ?)")
    .run(RUN_ID, n, 0, "notice", null, compressText(text));
}

function openStoreWithRun(): LogStore {
  const store = LogStore.open(":memory:", []);
  store.createRun({ id: RUN_ID, kind: "agent", startedAt: new Date("2026-10-16T08:30:03Z"), model: null, framesDir: null });
  return store;
}

describe("parseEventLine", () => {
  it("accepts a known event with a numeric time", () => {
    expect(parseEventLine(good)).toEqual({ type: "notice", seq: 1, text: "hello", t: 1 });
  });

  it("accepts a direction event, so a stored direction replays", () => {
    const direction = JSON.stringify({ type: "direction", seq: 2, text: "Stop bluffing.", t: 5 });
    expect(parseEventLine(direction)).toEqual({ type: "direction", seq: 2, text: "Stop bluffing.", t: 5 });
  });

  it("accepts a direction_waiting event, so a stored wait for the memory audit replays", () => {
    const waiting = JSON.stringify({ type: "direction_waiting", seq: 2, t: 6 });
    expect(parseEventLine(waiting)).toEqual({ type: "direction_waiting", seq: 2, t: 6 });
  });

  it("accepts the code events of a run_code call, so a stored script replays", () => {
    const started = JSON.stringify({ type: "code_started", seq: 3, callId: "call-1", code: "await hit();", t: 7 });
    const finished = JSON.stringify({
      type: "code_finished",
      seq: 3,
      callId: "call-1",
      outcome: "ok",
      output: "> hit",
      entries: [],
      cpuMs: 4,
      wallMs: 90,
      killReason: null,
      env: { saved: [], forgot: [], notSaved: [] },
      t: 8,
    });
    expect(parseEventLine(started)).toEqual({ type: "code_started", seq: 3, callId: "call-1", code: "await hit();", t: 7 });
    expect(parseEventLine(finished)).toMatchObject({ type: "code_finished", outcome: "ok", output: "> hit", t: 8 });
  });

  it("accepts a speech event, so a stored spoken line replays", () => {
    const speech = JSON.stringify({ type: "speech", seq: 3, emotion: "weary", text: "tough break", audio: "/speech/1.wav", t: 9 });
    expect(parseEventLine(speech)).toEqual({
      type: "speech",
      seq: 3,
      emotion: "weary",
      text: "tough break",
      audio: "/speech/1.wav",
      t: 9,
    });
  });

  it("rejects text that is not JSON, unknown types, missing times and non-objects", () => {
    expect(parseEventLine("{ partly written")).toBeNull();
    expect(parseEventLine(JSON.stringify({ type: "mystery", t: 1 }))).toBeNull();
    expect(parseEventLine(JSON.stringify({ type: "notice", seq: 1, text: "x" }))).toBeNull();
    expect(parseEventLine(JSON.stringify({ type: "notice", t: "1" }))).toBeNull();
    expect(parseEventLine("42")).toBeNull();
    expect(parseEventLine("null")).toBeNull();
  });
});

describe("readRunEvents", () => {
  it("reads the events in order and counts the rows it skips", () => {
    const store = openStoreWithRun();
    store.appendEvent(RUN_ID, { type: "notice", seq: 1, text: "hello", t: 1 });
    insertRawEvent(store, 2, "not json");
    insertRawEvent(store, 3, '{"type":"notice","t"');
    store.appendEvent(RUN_ID, { type: "notice", seq: 2, text: "again", t: 2 });

    const log = readRunEvents(store, RUN_ID);
    expect(log.events.map((event) => event.type)).toEqual(["notice", "notice"]);
    expect(log.skipped).toBe(2);
    store.close();
  });

  it("reads a run without events as no events", () => {
    const store = openStoreWithRun();
    expect(readRunEvents(store, RUN_ID)).toEqual({ events: [], skipped: 0 });
    store.close();
  });

  it("reads an unknown run as no events", () => {
    const store = openStoreWithRun();
    expect(readRunEvents(store, "missing")).toEqual({ events: [], skipped: 0 });
    store.close();
  });
});
