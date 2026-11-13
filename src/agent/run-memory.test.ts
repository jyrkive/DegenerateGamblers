import { describe, expect, it } from "vitest";
import { MemoryStore } from "../memory/store.js";
import { memoryPromptText } from "./run.js";

function storeWith(...saves: { path: string; text: string; conditions: { kind: string; id: string | null }[] }[]): MemoryStore {
  const store = MemoryStore.open(":memory:", { maxTextChars: 2000 });
  for (const save of saves) {
    const outcome = store.apply(
      { op: "save", path: save.path, title: save.path, text: save.text, conditions: save.conditions },
      { runId: null, model: null },
    );
    if (!outcome.ok) {
      throw new Error(`save of ${save.path} failed: ${outcome.error}`);
    }
  }
  return store;
}

describe("memoryPromptText", () => {
  it("gives the index of every memory, then the full text of the always memories only", () => {
    const store = storeWith(
      { path: "floor", text: "Floor text, not shown in full.", conditions: [{ kind: "floor_offered", id: "tavern" }] },
      { path: "rules", text: "Always text.", conditions: [{ kind: "always", id: null }] },
    );
    expect(memoryPromptText(store)).toBe(
      "## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: floor [floor_offered:tavern]\nrules: rules [always]\n\n## Always memories\n\n### rules: rules\n\nAlways text.",
    );
    store.close();
  });

  it("says there are no always memories when none is saved", () => {
    const store = storeWith({ path: "floor", text: "Floor text.", conditions: [{ kind: "floor_offered", id: "tavern" }] });
    expect(memoryPromptText(store)).toBe(
      "## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: floor [floor_offered:tavern]\n\n## Always memories\n\n(none)",
    );
    store.close();
  });

  it("leaves the nested memories out of the index, and gives a nested always memory in full", () => {
    const store = storeWith(
      { path: "floor", text: "Floor text.", conditions: [{ kind: "floor_offered", id: "tavern" }] },
      { path: "floor/tavern", text: "Nested text.", conditions: [{ kind: "always", id: null }] },
    );
    expect(memoryPromptText(store)).toBe(
      "## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nfloor: floor [floor_offered:tavern]\n\n## Always memories\n\n### floor/tavern: floor/tavern\n\nNested text.",
    );
    store.close();
  });

  it("says there are no memories yet on an empty store", () => {
    const store = storeWith();
    expect(memoryPromptText(store)).toBe("## Memory index\n(no memories yet)\n\n## Always memories\n\n(none)");
    store.close();
  });
});
