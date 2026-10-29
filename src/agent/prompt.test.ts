import { describe, expect, it } from "vitest";
import { cardView, encounterState, makeObservation, runState, sideState } from "./test-support.js";
import { HIDDEN_PILES, modelObservation } from "./model-view.js";
import {
  alwaysMemoriesSection,
  autoLoadedSection,
  buildMoveSchema,
  buildSystemPrompt,
  memoryIndexSection,
  memoryReAskMessage,
  memoryResultSection,
  moveMessage,
  observationSection,
  reAskMessage,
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
    expect(moveMessage(observation, null, "json")).toBe(observationSection(view, "json"));
    expect(observationSection(view, "json").startsWith('## Observation\n```json\n{"seq":7,"settled":true,')).toBe(true);
    expect(observationSection(view, "json").endsWith(
      'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.',
    )).toBe(true);
  });

  it("asks for a choose_action call instead of JSON in tool mode", () => {
    const section = observationSection(view, "tool");
    expect(section.startsWith('## Observation\n```json\n{"seq":7,')).toBe(true);
    expect(section.endsWith("Call choose_action exactly once with one of decision.actions[].id.")).toBe(true);
    expect(section).not.toContain("one JSON object");
    expect(moveMessage(observation, null, "tool")).toBe(section);
  });

  it("sends the observation as compact JSON inside the fence", () => {
    const section = moveMessage(observation, null, "json");
    expect(section).not.toContain("\n  ");
    expect(section).toContain(`\`\`\`json\n${JSON.stringify(view)}\n\`\`\``);
  });

  it("shows the deck only when the show options ask for it", () => {
    const withDeck = makeObservation(8, ["a"], { run: runState("Floor 1", 1, { deck: [cardView("c1")] }) });
    expect(moveMessage(withDeck, null, "json")).not.toContain('"deck"');
    expect(moveMessage(withDeck, null, "json", null, null, null, { decks: true, piles: false, sleeve: false })).toContain(
      '"deck":[{"id":"c1","name":"card c1","suit":"hearts","value":5,"x":1}]',
    );
  });

  it("shows neither the draw piles, the discard piles nor the sleeve in a normal move, and each when shown", () => {
    const withPiles = makeObservation(9, ["a"], {
      encounter: encounterState({
        player: sideState({ hand: [cardView("h1")], drawPile: [cardView("p1")], discardPile: [cardView("p2")] }),
      }),
    });
    const normal = moveMessage(withPiles, null, "json");
    expect(normal).not.toContain("drawPile");
    expect(normal).not.toContain("discardPile");
    expect(normal).not.toContain('"hand":[{"id":"h1"');
    const shown = moveMessage(withPiles, null, "json", null, null, null, { decks: false, piles: true, sleeve: true });
    expect(shown).toContain('"drawPile":[{"id":"p1"');
    expect(shown).toContain('"discardPile":[{"id":"p2"');
    expect(shown).toContain('"hand":[{"id":"h1"');
  });

  it("puts the previous result before the observation", () => {
    const result = resultSection({ kind: "accepted", actionId: "a", label: "label a" }, ["- x"]);
    expect(moveMessage(observation, result, "json")).toBe(`${result}\n\n${observationSection(view, "json")}`);
  });

  it("puts the setup section after the result and before the memories and the observation", () => {
    const setup = setupSection(["Play the Glitched deck"]) ?? "";
    expect(moveMessage(observation, "RESULT", "json", "MEMORIES", setup)).toBe(
      `RESULT\n\n${setup}\n\nMEMORIES\n\n${observationSection(view, "json")}`,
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

  it("builds the re-ask and summary messages", () => {
    expect(reAskMessage("the answer was empty.", ["a", "b"])).toBe(
      "Your answer was invalid: the answer was empty. Valid ids: a, b. Answer again with one JSON object.",
    );
    expect(summaryMessage("S", "P")).toBe("## Summary of the run so far\n\nS\n\nP");
  });

  it("asks for the tool answer again with the valid ids", () => {
    expect(toolReAskMessage("the answer contained no tool call.", ["a", "b"])).toBe(
      "Your answer was invalid: the answer contained no tool call. Valid ids: a, b. Call choose_action exactly once with one of them.",
    );
  });

  it("puts the memory block of a summary's ops after the summary and before the index", () => {
    expect(summaryMessage("S", "P", "## Memory index\nx", "## Memory\n- saved x")).toBe(
      "## Summary of the run so far\n\nS\n\n## Memory\n- saved x\n\n## Memory index\nx\n\nP",
    );
    expect(summaryMessage("S", "P", null, "## Memory\n- saved x")).toBe(
      "## Summary of the run so far\n\nS\n\n## Memory\n- saved x\n\nP",
    );
  });

  it("composes the summary request with the memory prompt after a blank line only when memory is on", () => {
    expect(summaryRequestText("Summarize.\n", null, false)).toBe("Summarize.\n");
    expect(summaryRequestText("Summarize.\n", "Write memory first.\n", false)).toBe("Summarize.\n\nWrite memory first.");
  });

  it("ends a tool-mode summary request with the note not to call the tool", () => {
    expect(summaryRequestText("Summarize.\n", null, true)).toBe(`Summarize.\n\n${SUMMARY_TOOL_NOTE}`);
    expect(summaryRequestText("Summarize.\n", "Write memory first.\n", true)).toBe(
      `Summarize.\n\nWrite memory first.\n\n${SUMMARY_TOOL_NOTE}`,
    );
    expect(SUMMARY_TOOL_NOTE).toBe("Write the summary as plain text. Do not call any tool in this request.");
  });
});

describe("buildMoveSchema", () => {
  it("offers exactly the given ids and nothing else", () => {
    const { name, schema } = buildMoveSchema(["x", "y"], false);
    expect(name).toBe("move");
    expect(schema).toEqual({
      type: "object",
      properties: { actionId: { type: "string", enum: ["x", "y"] } },
      required: ["actionId"],
      additionalProperties: false,
    });
  });

  it("adds a memory list with every property required and every op key present, when memory is on", () => {
    const { schema } = buildMoveSchema(["x"], true);
    const root = schema as { properties: Record<string, object>; required: string[]; additionalProperties: boolean };
    expect(root.required).toEqual(["actionId", "memory"]);
    expect(Object.keys(root.properties)).toEqual(["actionId", "memory"]);
    expect(root.additionalProperties).toBe(false);
    const { memory: memoryShape } = root.properties;
    const ops = JSON.stringify(memoryShape);
    for (const name of ["save", "edit", "conditions", "delete", "load"]) {
      expect(ops).toContain(`"enum":["${name}"]`);
    }
    // Each of the five op shapes lists all nine keys as required, strict mode.
    const allKeys = '"required":["op","path","title","text","conditions","add","remove","old","new"]';
    expect(ops.split(allKeys)).toHaveLength(6);
    expect(ops).toContain('"additionalProperties":false');
  });

  it("gives the conditions op nullable add and remove lists of conditions, and null for the rest of its keys", () => {
    const { schema } = buildMoveSchema(["x"], true);
    const root = schema as { properties: { memory: { anyOf: { items: { anyOf: { properties: Record<string, unknown> }[] } }[] } } };
    const shapes = root.properties.memory.anyOf[1]?.items.anyOf ?? [];
    const conditionsOp = shapes.find((shape) => JSON.stringify(shape.properties.op) === '{"type":"string","enum":["conditions"]}');
    expect(conditionsOp?.properties).toMatchObject({
      path: { type: "string" },
      title: { type: "null" },
      conditions: { type: "null" },
      old: { type: "null" },
      add: { anyOf: [{ type: "null" }, { type: "array", items: { required: ["kind", "id"], additionalProperties: false } }] },
      remove: { anyOf: [{ type: "null" }, { type: "array", items: { required: ["kind", "id"], additionalProperties: false } }] },
    });
  });
});

describe("memory sections", () => {
  it("lists the index with each memory's conditions, or says there are none", () => {
    expect(memoryIndexSection([])).toBe("## Memory index\n(no memories yet)");
    const index = memoryIndexSection([
      memory("floor/tavern", "Tavern", "t", [{ kind: "floor_offered", id: "tavern" }]),
      memory("always", "Rules", "r", [{ kind: "always", id: null }]),
    ]);
    expect(index).toBe("## Memory index\nfloor/tavern: Tavern [floor_offered:tavern]\nalways: Rules [always]");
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

  it("asks for the corrected ops in the re-ask, naming only the failed ones", () => {
    const outcomes: MemoryOpOutcome[] = [
      { ok: true, op: "save", path: "a" },
      { ok: false, op: "delete", path: "b", error: "has child memories" },
    ];
    expect(memoryReAskMessage(outcomes, "rejoice")).toBe(
      'Some of your memory operations failed:\n- error in op 2: has child memories\nAnswer again with one JSON object: {"actionId": "rejoice", "memory": [...]} with the corrected operations.',
    );
  });

  it("asks for the corrected ops through the tool in the final turn's re-ask", () => {
    const outcomes: MemoryOpOutcome[] = [
      { ok: true, op: "save", path: "a" },
      { ok: false, op: "delete", path: "b", error: "has child memories" },
    ];
    expect(toolMemoryReAskMessage(outcomes, "rejoice")).toBe(
      'Some of your memory operations failed:\n- error in op 2: has child memories\nCall choose_action again with actionId "rejoice" and the corrected memory operations.',
    );
  });
});
