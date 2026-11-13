import { describe, expect, it } from "vitest";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";
import { HIDDEN_PILES, modelObservation } from "./model-view.js";
import {
  alwaysMemoriesSection,
  autoLoadedSection,
  buildSystemPrompt,
  directorIndexSection,
  fullMemoryIndexSection,
  memoryIndexSection,
  memoryResultSection,
  moveMessage,
  observationSection,
  renderLogEntry,
  resultSection,
  setupSection,
  SUMMARY_TOOL_NOTE,
  summaryMessage,
  summaryRequestText,
  toolMemoryReAskMessage,
  toolReAskMessage,
} from "./prompt.js";
import type { Memory, MemoryOpOutcome } from "../memory/types.js";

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

describe("move messages", () => {
  const observation = makeObservation(7, ["a"]);
  const view = modelObservation(observation, HIDDEN_PILES);

  it("opens with the observation alone when there is no previous result", () => {
    expect(moveMessage(observation, null)).toBe(observationSection(view));
    expect(observationSection(view).startsWith('## Observation\n```json\n{"seq":7,"settled":true,')).toBe(true);
  });

  it("ends the observation with the instruction to call choose_action exactly once", () => {
    const section = observationSection(view);
    expect(section.endsWith("Call choose_action exactly once with one of decision.actions[].id.")).toBe(true);
    expect(section).not.toContain("JSON object");
  });

  it("sends the observation as compact JSON inside the fence", () => {
    const section = moveMessage(observation, null);
    expect(section).not.toContain("\n  ");
    expect(section).toContain(`\`\`\`json\n${JSON.stringify(view)}\n\`\`\``);
  });

  it("shows the deck only when the show options ask for it", () => {
    const withDeck = makeObservation(8, ["a"], { run: runState("Floor 1", 1, { deck: [cardView("c1")] }) });
    expect(moveMessage(withDeck, null)).not.toContain('"deck"');
    expect(moveMessage(withDeck, null, null, null, null, { decks: true, piles: false, sleeve: false })).toContain(
      '"deck":[{"id":"c1","name":"card c1","suit":"hearts","value":5,"x":1}]',
    );
  });

  it("shows neither the draw piles, the discard piles nor the sleeve in a normal move, and each when shown", () => {
    const withPiles = makeObservation(9, ["a"], {
      encounter: encounterState({
        player: sideState({ hand: [cardView("h1")], drawPile: [cardView("p1")], discardPile: [cardView("p2")] }),
      }),
    });
    const normal = moveMessage(withPiles, null);
    expect(normal).not.toContain("drawPile");
    expect(normal).not.toContain("discardPile");
    expect(normal).not.toContain('"hand":[{"id":"h1"');
    const shown = moveMessage(withPiles, null, null, null, null, { decks: false, piles: true, sleeve: true });
    expect(shown).toContain('"drawPile":[{"id":"p1"');
    expect(shown).toContain('"discardPile":[{"id":"p2"');
    expect(shown).toContain('"hand":[{"id":"h1"');
  });

  it("puts the previous result before the observation", () => {
    const result = resultSection({ kind: "accepted", actionId: "a", label: "label a" }, ["- x"]);
    expect(moveMessage(observation, result)).toBe(`${result}\n\n${observationSection(view)}`);
  });

  it("puts the setup section after the result and before the memories and the observation", () => {
    const setup = setupSection(["Play the Glitched deck"]) ?? "";
    expect(moveMessage(observation, "RESULT", "MEMORIES", setup)).toBe(
      `RESULT\n\n${setup}\n\nMEMORIES\n\n${observationSection(view)}`,
    );
  });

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

  it("asks for the tool answer again with the valid ids", () => {
    expect(toolReAskMessage("the answer contained no tool call.", ["a", "b"])).toBe(
      "Your answer was invalid: the answer contained no tool call. Valid ids: a, b. Call choose_action exactly once with one of them.",
    );
  });

  it("builds the summary message from the summary and the pending move", () => {
    expect(summaryMessage("S", "P")).toBe("## Summary of the run so far\n\nS\n\nP");
  });

  it("puts the memory block of a summary's ops after the summary and before the index", () => {
    expect(summaryMessage("S", "P", "## Memory index\nx", "## Memory\n- saved x")).toBe(
      "## Summary of the run so far\n\nS\n\n## Memory\n- saved x\n\n## Memory index\nx\n\nP",
    );
    expect(summaryMessage("S", "P", null, "## Memory\n- saved x")).toBe(
      "## Summary of the run so far\n\nS\n\n## Memory\n- saved x\n\nP",
    );
  });

  it("composes the summary request with the memory prompt after a blank line, then the note that asks for plain text", () => {
    expect(summaryRequestText("Summarize.\n", null)).toBe(`Summarize.\n\n${SUMMARY_TOOL_NOTE}`);
    expect(summaryRequestText("Summarize.\n", "Write memory first.\n")).toBe(
      `Summarize.\n\nWrite memory first.\n\n${SUMMARY_TOOL_NOTE}`,
    );
    expect(SUMMARY_TOOL_NOTE).toBe("Write the summary as plain text. Do not call any tool in this request.");
  });
});

describe("memory sections", () => {
  it("lists the top-level memories with each one's conditions, or says there are none", () => {
    expect(memoryIndexSection([])).toBe("## Memory index\n(no memories yet)");
    const index = memoryIndexSection([
      memory("always", "Rules", "r", [{ kind: "always", id: null }]),
      memory("floor", "Tavern", "t", [{ kind: "floor_offered", id: "tavern" }]),
    ]);
    expect(index).toBe("## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\nalways: Rules [always]\nfloor: Tavern [floor_offered:tavern]");
  });

  it("leaves the nested memories out of the index, at any depth", () => {
    const index = memoryIndexSection([
      memory("cards", "Cards", "", []),
      memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
      memory("cards/bard/hearts", "Hearts", "h", []),
      memory("rules", "Rules", "r", [{ kind: "always", id: null }]),
    ]);
    expect(index).toBe("## Memory index\nTop-level notes only, as `path: title [conditions]`; sub-notes are under them. `no conditions` means the note is never shown unless loaded.\ncards: Cards [no conditions]\nrules: Rules [always]");
  });

  it("gives the director the top-level index with the count of notes below each note, at any depth", () => {
    expect(directorIndexSection([])).toBe("## Memory index\n(no memories yet)");
    const index = directorIndexSection([
      memory("cards", "Cards", "", []),
      memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
      memory("cards/bard/hearts", "Hearts", "h", []),
      memory("cardsharp", "Sharp", "s", []),
      memory("rules", "Rules", "r", [{ kind: "always", id: null }]),
      memory("rules/one", "One", "o", []),
    ]);
    expect(index.split("\n").slice(2)).toEqual([
      "cards: Cards [no conditions] (2 notes below)",
      "cardsharp: Sharp [no conditions]",
      "rules: Rules [always] (1 note below)",
    ]);
    expect(index).toContain("(notes below)");
  });

  it("gives the full index with every memory at any depth, for the memory reviewer", () => {
    expect(fullMemoryIndexSection([])).toBe("## Memory index\n(no memories yet)");
    expect(
      fullMemoryIndexSection([
        memory("cards", "Cards", "", []),
        memory("cards/bard", "Bard", "b", [{ kind: "card_owned", id: "185" }]),
        memory("cards/bard/hearts", "Hearts", "h", []),
      ]),
    ).toBe("## Memory index\nEvery note, at any depth, as `path: title [conditions]`. `no conditions` means the note is never shown unless loaded.\ncards: Cards [no conditions]\ncards/bard: Bard [card_owned:185]\ncards/bard/hearts: Hearts [no conditions]");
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

  it("shows the outcomes of the ops in the Result, with a load's text, and nothing without ops", () => {
    expect(memoryResultSection([])).toBeNull();
    const outcomes: MemoryOpOutcome[] = [
      { ok: true, op: "save", path: "a" },
      { ok: true, op: "load", path: "b", title: "B", text: "one\ntwo" },
      { ok: false, op: "edit", path: "c", error: "no memory" },
    ];
    expect(memoryResultSection(outcomes)).toBe(
      "## Memory\n- saved a\n- loaded b: B\n  one\n  two\n- error in op 3: no memory",
    );
  });

  it("names the parents a save created in its line, and leaves the line bare when it created none", () => {
    expect(
      memoryResultSection([
        { ok: true, op: "save", path: "cards/glitched_card", created: ["cards"] },
        { ok: true, op: "save", path: "cards/bard" },
        { ok: true, op: "save", path: "floor/tavern/rules", created: ["floor", "floor/tavern"] },
      ]),
    ).toBe(
      "## Memory\n- saved cards/glitched_card (created cards)\n- saved cards/bard\n- saved floor/tavern/rules (created floor, floor/tavern)",
    );
  });

  it("shows a list's header with its pattern and note count, then one indented line per child", () => {
    expect(
      memoryResultSection([
        {
          ok: true,
          op: "list",
          path: "cards",
          pattern: "*",
          entries: [
            { path: "cards/bard", title: "Bard", conditions: [{ kind: "card_owned", id: "185" }] },
            { path: "cards/knife", title: "Knife", conditions: [] },
          ],
        },
        { ok: true, op: "list", path: "cards", entries: [{ path: "cards/bard", title: "Bard", conditions: [] }] },
        { ok: true, op: "list", path: "", entries: [] },
        { ok: true, op: "list", path: "rules", pattern: "zz*", entries: [] },
      ]),
    ).toBe(
      "## Memory\n- listed cards matching *: 2 notes\n  cards/bard: Bard [card_owned:185]\n  cards/knife: Knife [no conditions]\n- listed cards: 1 note\n  cards/bard: Bard [no conditions]\n- listed (top level): 0 notes\n- listed rules matching zz*: 0 notes",
    );
  });

  it("says what a conditions op added and removed, or that it changed nothing", () => {
    expect(
      memoryResultSection([
        {
          ok: true,
          op: "conditions",
          path: "cards/glitched_card",
          added: [{ kind: "card_offered", id: "166" }],
          removed: [{ kind: "card_owned", id: "166" }],
        },
        { ok: true, op: "conditions", path: "cards/bard", added: [], removed: [] },
        { ok: true, op: "conditions", path: "cards/x", added: [{ kind: "always", id: null }], removed: [] },
        {
          ok: true,
          op: "conditions",
          path: "cards/y",
          added: [{ kind: "chip_owned", id: "305" }],
          removed: [{ kind: "card_owned", id: "1" }, { kind: "card_owned", id: "2" }],
        },
      ]),
    ).toBe(
      "## Memory\n- conditions cards/glitched_card: added card_offered 166; removed card_owned 166\n- conditions cards/bard: no change\n- conditions cards/x: added always\n- conditions cards/y: added chip_owned 305; removed card_owned 1, card_owned 2",
    );
  });

  it("asks for the corrected ops through the tool in the final turn's re-ask, naming only the failed ones", () => {
    const outcomes: MemoryOpOutcome[] = [
      { ok: true, op: "save", path: "a" },
      { ok: false, op: "delete", path: "b", error: "has child memories" },
    ];
    expect(toolMemoryReAskMessage(outcomes, "rejoice")).toBe(
      'Some of your memory operations failed:\n- error in op 2: has child memories\nCall choose_action again with actionId "rejoice" and the corrected memory operations.',
    );
  });
});
