import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteMemories, linkMemory } from "./memory-commands.js";
import { MemoryStore } from "../memory/store.js";
import type { MemoryAuthor } from "../memory/store.js";

const AUTHOR: MemoryAuthor = { runId: "run-1", model: "test/model" };

function openStore(): MemoryStore {
  return MemoryStore.open(":memory:", { maxTextChars: 200, now: (): string => "2026-01-01T00:00:00.000Z" });
}

function save(store: MemoryStore, path: string): void {
  store.apply({ op: "save", path, title: `Title of ${path}`, text: `Text of ${path}`, conditions: [] }, AUTHOR);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// The lines a command printed to stdout or stderr, as one string each.
function captured(spy: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } }): string[] {
  return spy.mock.calls.map((call) => call.map(String).join(" "));
}

describe("linkMemory", () => {
  it("links the path to the target, prints both paths and exits 0", () => {
    const store = openStore();
    save(store, "events/slot_machine");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(linkMemory(store, "shops/slot_machine", "events/slot_machine")).toBe(0);
    expect(captured(log)).toEqual(["linked shops/slot_machine -> events/slot_machine", "created parents: shops"]);
    expect(store.get("shops/slot_machine")?.path).toBe("events/slot_machine");
    store.close();
  });

  it("prints no created line when the path's parents already exist", () => {
    const store = openStore();
    save(store, "events/slot_machine");
    save(store, "shops");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(linkMemory(store, "shops/slot_machine", "events/slot_machine")).toBe(0);
    expect(captured(log)).toEqual(["linked shops/slot_machine -> events/slot_machine"]);
    store.close();
  });

  it("reports a missing target on stderr and exits 1, without making the link", () => {
    const store = openStore();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(linkMemory(store, "shops/slot_machine", "events/gone")).toBe(1);
    expect(captured(error)).toEqual(['not linked shops/slot_machine: no memory at "events/gone"']);
    expect(captured(log)).toEqual([]);
    expect(store.links()).toEqual([]);
    store.close();
  });
});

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

  it("names the links a delete removes with its target", () => {
    const store = openStore();
    save(store, "events/slot_machine");
    store.apply({ op: "link", path: "shops/slot_machine", target: "events/slot_machine" }, AUTHOR);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(deleteMemories(store, ["events/slot_machine"])).toBe(0);
    expect(captured(log)).toEqual([
      "deleted events/slot_machine; links removed with it: shops/slot_machine",
      "2 memories left in the store",
    ]);
    expect(store.links()).toEqual([]);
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
