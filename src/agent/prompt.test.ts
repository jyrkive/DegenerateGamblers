import { describe, expect, it } from "vitest";
import type { Memory, MemoryLink } from "../memory/types.js";
import type { EnvKind, EnvSummary } from "../repl/env-store.js";
import {
  alwaysMemoriesSection,
  autoLoadedSection,
  buildSystemPrompt,
  CALL_RUN_CODE,
  directorIndexSection,
  finalReAsk,
  fullMemoryIndexSection,
  memoryIndexSection,
  NEW_RUN,
  notRunText,
  ONLY_RUN_CODE,
  renderLogEntry,
  resetMessage,
  restoredEnvSection,
  resultSection,
  setupSection,
  SUMMARY_NUDGE,
  summaryRequestText,
} from "./prompt.js";

function memory(path: string, title: string, text: string, conditions: Memory["conditions"] = []): Memory {
  return {
    path,
    title,
    text,
    conditions,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    authorRunId: null,
    authorModel: null,
  };
}

describe("buildSystemPrompt", () => {
  it("joins the prompt files in order with a blank line", () => {
    expect(buildSystemPrompt(["first", "second"])).toBe("first\n\nsecond");
  });
});

describe("result and setup sections", () => {
  it("builds the setup section from the labels, or nothing when there are none", () => {
    expect(setupSection([])).toBeNull();
    expect(setupSection(["Play the Glitched deck", "Difficulty: Play It Safe"])).toBe(
      "## Setup\nThe harness chose your starting deck: Play the Glitched deck; Difficulty: Play It Safe.",
    );
  });

  it("formats accepted and refused results", () => {
    expect(resultSection({ kind: "accepted", actionId: "a", label: "Go" }, [])).toBe(
      "## Result\nAccepted: a (Go)\n- (no messages)",
    );
    expect(
      resultSection({ kind: "refused", refusal: "action_rejected", text: "no" }, ["one", "two"]),
    ).toBe("## Result\nRefused (action_rejected): no\n- one\n- two");
  });

  it("renders log entries as text", () => {
    expect(renderLogEntry({ kind: "dialogue", text: "hi" } as never)).toBe("hi");
    expect(renderLogEntry({ kind: "phase", from: "encounter", to: "reward" } as never)).toBe(
      "phase encounter -> reward",
    );
    expect(renderLogEntry({ kind: "game", event: "hp", text: "Foe HP 45 -> 37 (-8)" })).toBe("Foe HP 45 -> 37 (-8)");
  });

  it("renders a card value change as a game entry", () => {
    expect(
      renderLogEntry({
        kind: "game",
        event: "value",
        text: "You: The Victim Card raised the value of the foe's Jack of Diamonds 10 -> 11",
      }),
    ).toBe("You: The Victim Card raised the value of the foe's Jack of Diamonds 10 -> 11");
  });

  it("indents the continuation lines of a multi-line entry under its bullet", () => {
    const lines = [
      renderLogEntry({ kind: "dialogue", text: "You beat me...\nPick a card as your reward." } as never),
      renderLogEntry({ kind: "game", event: "hp", text: "Foe HP 1 -> -9 (-10)" }),
    ];
    expect(resultSection({ kind: "accepted", actionId: "stand", label: "Stand" }, lines)).toBe(
      [
        "## Result",
        "Accepted: stand (Stand)",
        "- You beat me...",
        "  Pick a card as your reward.",
        "- Foe HP 1 -> -9 (-10)",
      ].join("\n"),
    );
  });

  it("lists game entries as result lines, in log order with the others", () => {
    const lines = [
      "You: Ace of Spades draw pile -> play pile",
      "Foe HP 45 -> 37 (-8)",
      "You: Dis-Card hand -> play pile",
    ].map((text) => renderLogEntry({ kind: "game", event: "card", text }));
    expect(resultSection({ kind: "accepted", actionId: "hit", label: "Hit" }, ["You drew a 5.", ...lines])).toBe(
      [
        "## Result",
        "Accepted: hit (Hit)",
        "- You drew a 5.",
        "- You: Ace of Spades draw pile -> play pile",
        "- Foe HP 45 -> 37 (-8)",
        "- You: Dis-Card hand -> play pile",
      ].join("\n"),
    );
  });

  it("composes the summary request from the summary prompt, then the memory prompt after a blank line", () => {
    expect(summaryRequestText("Summarize.\n", null)).toBe("Summarize.");
    expect(summaryRequestText("Summarize.\n", "Write memory first.\n")).toBe("Summarize.\n\nWrite memory first.");
  });
});

function envSummary(name: string, kind: EnvKind, bytes: number, broken: boolean): EnvSummary {
  return {
    name,
    kind,
    bytes,
    broken,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("run_code messages", () => {
  it("has the fixed texts of a run's messages", () => {
    expect(NEW_RUN).toBe("New run.");
    expect(CALL_RUN_CODE).toBe("Call run_code.");
    expect(ONLY_RUN_CODE).toBe("the only tool is run_code");
    expect(SUMMARY_NUDGE).toBe("Now write the summary as plain text, with no tool call.");
    expect(notRunText(ONLY_RUN_CODE)).toBe("not run: the only tool is run_code");
    expect(finalReAsk("grieve")).toBe("End the turn with `grieve()`.");
  });

  it("says nothing is stored when the environment is empty", () => {
    expect(restoredEnvSection([])).toBe("## Restored environment\nNothing is stored yet.");
  });

  it("lists each restored name with its kind, size and a broken flag", () => {
    const entries = [envSummary("total", "data", 12, false), envSummary("helper", "function", 40, true)];
    expect(restoredEnvSection(entries)).toBe(
      "## Restored environment\n- total: data, 12 bytes\n- helper: function, 40 bytes, broken",
    );
  });

  it("counts the restored names past the first hundred and points at env.list()", () => {
    const many = Array.from({ length: 102 }, (item, index) => envSummary(`n${String(index)}`, "data", 1, false));
    const lines = restoredEnvSection(many).split("\n");
    expect(lines).toHaveLength(1 + 100 + 1);
    expect(lines.at(-1)).toBe("… and 2 more (env.list() shows all)");
  });

  it("opens the history after a summary with the summary, then the last output when there is one", () => {
    expect(resetMessage("S", "out", null, null, null, null)).toBe(
      "## Summary of the run so far\n\nS\n\n## Last script output\n\nout",
    );
    expect(resetMessage("S", null, null, null, null, null)).toBe("## Summary of the run so far\n\nS");
  });

  it("orders the reset sections: direction, index, memories, then setup", () => {
    expect(
      resetMessage("S", null, "## Memory index\nx", "## Memories\n\n### a", "## Direction\nd", "## Setup\ns"),
    ).toBe("## Summary of the run so far\n\nS\n\n## Direction\nd\n\n## Memory index\nx\n\n## Memories\n\n### a\n\n## Setup\ns");
  });
});

describe("memory sections", () => {
  it("lists the top-level memories with each one's conditions, or says there are none", () => {
    expect(memoryIndexSection([], [])).toBe("## Memory index\n(no memories yet)");
    const index = memoryIndexSection([
      memory("always", "Rules", "r", [{ kind: "always", id: null }]),
      memory("floor", "Tavern", "t", [{ kind: "floor_offered", id: "tavern" }]),
    ], []);
    expect(index).toBe("## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nalways: Rules [always]\nfloor: Tavern [floor_offered:tavern]");
  });

  it("leaves the nested memories out of the index, at any depth", () => {
    const index = memoryIndexSection([
      memory("cards", "Cards", "", []),
      memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
      memory("cards/bard/hearts", "Hearts", "h", []),
      memory("rules", "Rules", "r", [{ kind: "always", id: null }]),
    ], []);
    expect(index).toBe("## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\ncards: Cards [no conditions]\nrules: Rules [always]");
  });

  it("gives the director the top-level index with the count of notes below each note, at any depth", () => {
    expect(directorIndexSection([], [])).toBe("## Memory index\n(no memories yet)");
    const index = directorIndexSection([
      memory("cards", "Cards", "", []),
      memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
      memory("cards/bard/hearts", "Hearts", "h", []),
      memory("cardsharp", "Sharp", "s", []),
      memory("rules", "Rules", "r", [{ kind: "always", id: null }]),
      memory("rules/one", "One", "o", []),
    ], []);
    expect(index.split("\n").slice(2)).toEqual([
      "cards: Cards [no conditions] (2 notes below)",
      "cardsharp: Sharp [no conditions]",
      "rules: Rules [always] (1 note below)",
    ]);
    expect(index).toContain("(notes below)");
  });

  it("gives the full index with every memory at any depth, for the memory auditor", () => {
    expect(fullMemoryIndexSection([], [])).toBe("## Memory index\n(no memories yet)");
    expect(
      fullMemoryIndexSection([
        memory("cards", "Cards", "", []),
        memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
        memory("cards/bard/hearts", "Hearts", "h", []),
      ], []),
    ).toBe("## Memory index\nEvery note, at any depth, as `path: title [conditions]`. `no conditions` means the note is never shown unless loaded.\ncards: Cards [no conditions]\ncards/bard: Bard [card_owned:185]\ncards/bard/hearts: Hearts [no conditions]");
  });

  it("shows a link in the index as its path, its target, its title and its conditions", () => {
    const link: MemoryLink = {
      path: "shops/slot_machine",
      target: "events/slot_machine",
      title: "Slot machine",
      conditions: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(
      fullMemoryIndexSection([memory("shops", "Shops", "", [])], [link]),
    ).toBe("## Memory index\nEvery note, at any depth, as `path: title [conditions]`. `no conditions` means the note is never shown unless loaded.\nshops: Shops [no conditions]\nshops/slot_machine -> events/slot_machine: Slot machine [no conditions]");
    expect(
      memoryIndexSection([memory("tavern_menu", "Menu", "", [{ kind: "floor_offered", id: "tavern" }])], [
        { ...link, path: "tavern_snacks", target: "shops/tavern", title: "Snacks", conditions: [{ kind: "floor_offered", id: "tavern" }] },
      ]),
    ).toBe("## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\ntavern_menu: Menu [floor_offered:tavern]\ntavern_snacks -> shops/tavern: Snacks [floor_offered:tavern]");
  });

  it("gives the always memories in full, or none", () => {
    expect(alwaysMemoriesSection([])).toBe("## Always memories\n\n(none)");
    expect(alwaysMemoriesSection([memory("always", "Rules", "Line one\nLine two")])).toBe(
      "## Always memories\n\n### always: Rules\n\nLine one\nLine two",
    );
  });

  it("lists the auto-loaded memories in full under one heading", () => {
    expect(autoLoadedSection([memory("a", "A", "text a"), memory("a/b", "B", "text b")])).toBe(
      "## Memories\n\n### a: A\n\ntext a\n\n### a/b: B\n\ntext b",
    );
  });
});
