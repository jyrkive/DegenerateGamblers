import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EnvStore } from "./env-store.js";

const LIMITS = { maxEntryBytes: 100, maxTotalBytes: 150 };
const FIXED = "2026-11-22T10:00:00.000Z";

const stores: EnvStore[] = [];
const dirs: string[] = [];

// A store with a clock that gives each call the next time in the list, and the last one after that.
function storeWithClock(times: string[] = [FIXED], options: { maxEntryBytes?: number; maxTotalBytes?: number } = {}): EnvStore {
  let index = 0;
  const store = EnvStore.open(":memory:", {
    ...LIMITS,
    ...options,
    now: () => {
      const time = times[Math.min(index, times.length - 1)] ?? FIXED;
      index += 1;
      return time;
    },
  });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("EnvStore commit", () => {
  it("stores a write with its kind, size, source and run", () => {
    const store = storeWithClock();
    const result = store.commit([{ name: "a", kind: "data", source: "[1]" }], [], "run-1");
    expect(result).toEqual({ saved: [{ name: "a", kind: "data" }], rejected: [], deleted: [] });
    expect(store.get("a")).toEqual({
      name: "a",
      kind: "data",
      bytes: 3,
      broken: false,
      runId: "run-1",
      createdAt: FIXED,
      updatedAt: FIXED,
      source: "[1]",
    });
  });

  it("counts a value's size in UTF-8 bytes", () => {
    const store = storeWithClock();
    store.commit([{ name: "a", kind: "data", source: "éé" }], [], "run-1");
    expect(store.get("a")?.bytes).toBe(4);
  });

  it("refuses an entry over the entry cap and keeps the old entry", () => {
    const store = storeWithClock();
    store.commit([{ name: "a", kind: "data", source: "old" }], [], "run-1");
    const result = store.commit([{ name: "a", kind: "data", source: "x".repeat(101) }], [], "run-2");
    expect(result.saved).toEqual([]);
    expect(result.rejected).toEqual([{ name: "a", reason: "over the entry cap of 100 bytes" }]);
    expect(store.get("a")?.source).toBe("old");
  });

  it("refuses a write that would take the store over its total cap, and counts a rewrite by its new size only", () => {
    const store = storeWithClock();
    const first = store.commit(
      [
        { name: "a", kind: "data", source: "x".repeat(60) },
        { name: "b", kind: "data", source: "x".repeat(60) },
        { name: "c", kind: "data", source: "x".repeat(40) },
      ],
      [],
      "run-1",
    );
    expect(first.saved.map(item => item.name)).toEqual(["a", "b"]);
    expect(first.rejected).toEqual([{ name: "c", reason: "over the store cap of 150 bytes" }]);
    const rewrite = store.commit([{ name: "a", kind: "data", source: "y".repeat(60) }], [], "run-2");
    expect(rewrite.rejected).toEqual([]);
  });

  it("keeps created_at when a name is written again and moves updated_at", () => {
    const store = storeWithClock(["2026-11-22T10:00:00.000Z", "2026-11-22T11:00:00.000Z"]);
    store.commit([{ name: "a", kind: "data", source: "1" }], [], "run-1");
    store.commit([{ name: "a", kind: "data", source: "2" }], [], "run-2");
    const record = store.get("a");
    expect(record?.createdAt).toBe("2026-11-22T10:00:00.000Z");
    expect(record?.updatedAt).toBe("2026-11-22T11:00:00.000Z");
    expect(record?.runId).toBe("run-2");
  });

  it("deletes the named rows that exist and reports only those", () => {
    const store = storeWithClock();
    store.commit([{ name: "a", kind: "function", source: "function a() {}" }], [], "run-1");
    const result = store.commit([], ["a", "zz"], "run-2");
    expect(result.deleted).toEqual(["a"]);
    expect(store.get("a")).toBeNull();
  });
});

describe("EnvStore reads", () => {
  it("lists names sorted by name, without their source", () => {
    const store = storeWithClock();
    store.commit(
      [
        { name: "b", kind: "data", source: "2" },
        { name: "a", kind: "class", source: "class a {}" },
      ],
      [],
      "run-1",
    );
    const listed = store.list();
    expect(listed.map(item => item.name)).toEqual(["a", "b"]);
    expect(Object.keys(listed[0] ?? {})).not.toContain("source");
  });

  it("gives every entry with its source and broken flag for the restore", () => {
    const store = storeWithClock();
    store.commit([{ name: "a", kind: "data", source: "1" }], [], "run-1");
    store.setBroken("a", true);
    expect(store.entries()).toEqual([{ name: "a", kind: "data", source: "1", broken: true }]);
    store.setBroken("a", false);
    expect(store.entries()[0]?.broken).toBe(false);
  });

  it("forgets one name and clears every name", () => {
    const store = storeWithClock();
    store.commit(
      [
        { name: "a", kind: "data", source: "1" },
        { name: "b", kind: "data", source: "2" },
      ],
      [],
      "run-1",
    );
    expect(store.forget("a")).toBe(true);
    expect(store.forget("a")).toBe(false);
    expect(store.clear()).toBe(1);
    expect(store.list()).toEqual([]);
  });
});

describe("EnvStore on a file", () => {
  it("keeps what was committed when the file is opened again", () => {
    const dir = mkdtempSync(join(tmpdir(), "repl-env-"));
    dirs.push(dir);
    const path = join(dir, "repl.sqlite");
    const first = EnvStore.open(path, { ...LIMITS });
    first.commit([{ name: "a", kind: "data", source: "[1]" }], [], "run-1");
    first.close();
    const second = EnvStore.open(path, { ...LIMITS });
    stores.push(second);
    expect(second.get("a")?.source).toBe("[1]");
  });
});
