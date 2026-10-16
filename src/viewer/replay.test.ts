import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseEventLine, readRunEvents } from "./replay.js";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-viewer-replay-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const good = JSON.stringify({ type: "notice", seq: 1, text: "hello", t: 1 });

describe("parseEventLine", () => {
  it("accepts a known event with a numeric time", () => {
    expect(parseEventLine(good)).toEqual({ type: "notice", seq: 1, text: "hello", t: 1 });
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
  it("reads the events in order and counts the lines it skips", async () => {
    const second = JSON.stringify({ type: "summary", index: 1, text: "s", t: 2 });
    await writeFile(join(dir, "events.jsonl"), [good, "", "not json", second, '{"type":"notice","t"'].join("\n"));
    const log = await readRunEvents(dir);
    expect(log.events.map((event) => event.type)).toEqual(["notice", "summary"]);
    expect(log.skipped).toBe(2);
  });

  it("reads an empty log as no events", async () => {
    await writeFile(join(dir, "events.jsonl"), "");
    expect(await readRunEvents(dir)).toEqual({ events: [], skipped: 0 });
  });

  it("fails when the run has no events.jsonl", async () => {
    await expect(readRunEvents(dir)).rejects.toThrow(/events\.jsonl/);
  });
});
