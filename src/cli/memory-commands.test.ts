import { describe, expect, it } from "vitest";
import { deleteMemories } from "./memory-commands.js";
import { MemoryStore } from "../memory/store.js";
import type { MemoryAuthor } from "../memory/store.js";

const AUTHOR: MemoryAuthor = { runId: "run-1", model: "test/model" };

function openStore(): MemoryStore {
  return MemoryStore.open(":memory:", { maxTextChars: 200, now: (): string => "2026-01-01T00:00:00.000Z" });
}

function save(store: MemoryStore, path: string): void {
  store.apply({ op: "save", path, title: `Title of ${path}`, text: `Text of ${path}`, conditions: [] }, AUTHOR);
}

describe("deleteMemories", () => {
  it("deletes the memories at the given paths and leaves the others", () => {
    const store = openStore();
    save(store, "events/trade_offer");
    save(store, "cards/gold_card");

    expect(deleteMemories(store, ["events/trade_offer"])).toBe(0);
    expect(store.get("events/trade_offer")).toBeNull();
    expect(store.get("cards/gold_card")).not.toBeNull();
    store.close();
  });

  it("deletes several paths in one call", () => {
    const store = openStore();
    save(store, "a");
    save(store, "b");
    save(store, "c");

    expect(deleteMemories(store, ["a", "b"])).toBe(0);
    expect(store.list().map((m) => m.path)).toEqual(["c"]);
    store.close();
  });

  it("reports a path it does not know and fails, without deleting the others", () => {
    const store = openStore();
    save(store, "a");

    expect(deleteMemories(store, ["a", "no/such/memory"])).toBe(1);
    expect(store.get("a")).toBeNull();
    store.close();
  });

  it("refuses to delete a memory that has children, and fails", () => {
    const store = openStore();
    save(store, "events");
    save(store, "events/trade_offer");

    expect(deleteMemories(store, ["events"])).toBe(1);
    expect(store.get("events")).not.toBeNull();
    store.close();
  });
});
