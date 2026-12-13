import { describe, expect, it } from "vitest";
import type { ToolCall } from "../chat/types.js";
import { memoryOpsValueSchema } from "../memory/op-schema.js";
import type { MemoryOpOutcome } from "../memory/types.js";
import {
  CHOOSE_ACTION,
  chooseActionTool,
  memoryResultSection,
  notExecutedResult,
  parseToolAnswer,
  TOOL_TIMEOUT_RESULT,
  VIEW_CARDS,
  viewCardsTool,
} from "./replay-legacy.js";

describe("chooseActionTool", () => {
  it("offers the constant choose_action tool with its fixed description", () => {
    expect(CHOOSE_ACTION).toBe("choose_action");
    const tool = chooseActionTool(false);
    expect(tool.name).toBe("choose_action");
    expect(tool.description).toBe(
      "Choose exactly one action for the current decision. Call it exactly once per decision, with the id of the " +
        "action to take from decision.actions[].id in the latest observation.",
    );
  });

  it("offers actionId alone when memory is off: a plain string, never an enum", () => {
    expect(chooseActionTool(false).parameters).toEqual({
      type: "object",
      properties: {
        actionId: { type: "string", description: "One of decision.actions[].id from the latest observation." },
      },
      required: ["actionId"],
      additionalProperties: false,
    });
  });

  it("offers the same memory value schema as the JSON answer when memory is on", () => {
    const parameters = chooseActionTool(true).parameters as {
      properties: Record<string, object>;
      required: string[];
      additionalProperties: boolean;
    };
    expect(Object.keys(parameters.properties)).toEqual(["actionId", "memory"]);
    expect(parameters.properties.memory).toEqual(memoryOpsValueSchema());
    expect(parameters.required).toEqual(["actionId", "memory"]);
    expect(parameters.additionalProperties).toBe(false);
  });

  it("uses the same tool definition on every call, so the prompt prefix stays cacheable", () => {
    expect(chooseActionTool(true)).toEqual(chooseActionTool(true));
  });
});

describe("viewCardsTool", () => {
  it("offers the view_cards tool with its fixed description", () => {
    expect(VIEW_CARDS).toBe("view_cards");
    const tool = viewCardsTool();
    expect(tool.name).toBe("view_cards");
    expect(tool.description).toBe(
      "Show the current cards of one pile: your sleeve (your hand), the draw pile, the discard pile, your deck, or the " +
        "opponent's draw pile, discard pile or deck. The sleeve, the draw and discard piles and the opponent's cards are " +
        "shown only during an encounter.",
    );
  });

  it("takes one pile name, required and nothing else", () => {
    expect(viewCardsTool().parameters).toEqual({
      type: "object",
      properties: {
        pile: {
          type: "string",
          enum: [
            "sleeve",
            "draw_pile",
            "discard_pile",
            "deck",
            "opponent_draw_pile",
            "opponent_discard_pile",
            "opponent_deck",
          ],
          description: "The pile to show.",
        },
      },
      required: ["pile"],
      additionalProperties: false,
    });
  });

  it("uses the same tool definition on every call, so the prompt prefix stays cacheable", () => {
    expect(viewCardsTool()).toEqual(viewCardsTool());
  });
});

const IDS = ["a", "b"];
const SHAPE_ERROR = 'the answer must be {"actionId": string, "memory"?: [ops]} with no other keys.';

function call(actionId: unknown, name = CHOOSE_ACTION, id = "call-1"): ToolCall {
  return { id, name, arguments: JSON.stringify({ actionId }) };
}

describe("parseToolAnswer", () => {
  it("accepts exactly one choose_action call whose arguments name an offered id", () => {
    const parsed = parseToolAnswer([call("b")], IDS);
    expect(parsed).toEqual({ ok: true, call: call("b"), actionId: "b", memory: [], views: [] });
  });

  it("parses the memory ops of the call", () => {
    const content = JSON.stringify({
      actionId: "a",
      memory: [{ op: "load", path: "x/y" }, { op: "nope", path: "z" }],
    });
    const parsed = parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: content }], IDS);
    expect(parsed).toEqual({
      ok: true,
      call: { id: "c", name: CHOOSE_ACTION, arguments: content },
      actionId: "a",
      memory: [
        { ok: true, op: { op: "load", path: "x/y" } },
        { ok: false, op: "nope", path: "z", error: 'unknown op "nope"; use save, edit, conditions, delete, load, list or link' },
      ],
      views: [],
    });
  });

  it("takes a null memory as no ops, and a memory that is not a list as one error entry", () => {
    const nullMemory = { id: "c", name: CHOOSE_ACTION, arguments: '{"actionId":"a","memory":null}' };
    expect(parseToolAnswer([nullMemory], IDS)).toEqual({
      ok: true,
      call: nullMemory,
      actionId: "a",
      memory: [],
      views: [],
    });
    const notList = { id: "c", name: CHOOSE_ACTION, arguments: '{"actionId":"a","memory":"save"}' };
    expect(parseToolAnswer([notList], IDS)).toEqual({
      ok: true,
      call: notList,
      actionId: "a",
      memory: [{ ok: false, op: "", path: "", error: '"memory" must be a list of ops' }],
      views: [],
    });
  });

  it("reads a view_cards call beside the choice without making the reply invalid", () => {
    const view = { id: "v", name: VIEW_CARDS, arguments: '{"pile":"deck"}' };
    expect(parseToolAnswer([view, call("b")], IDS)).toEqual({
      ok: true,
      call: call("b"),
      actionId: "b",
      memory: [],
      views: [{ call: view, pile: "deck" }],
    });
  });

  it("takes a reply of view calls alone as a views-only round", () => {
    const view = { id: "v", name: VIEW_CARDS, arguments: '{"pile":"opponent_deck"}' };
    expect(parseToolAnswer([view], IDS)).toEqual({
      ok: true,
      kind: "views_only",
      views: [{ call: view, pile: "opponent_deck" }],
    });
  });

  it("gives each view call that cannot be read its own one-sentence error", () => {
    const badPile = { id: "v1", name: VIEW_CARDS, arguments: '{"pile":"hand"}' };
    const badJson = { id: "v2", name: VIEW_CARDS, arguments: "{" };
    const missingPile = { id: "v3", name: VIEW_CARDS, arguments: "{}" };
    expect(parseToolAnswer([badPile, badJson, missingPile], IDS)).toEqual({
      ok: true,
      kind: "views_only",
      views: [
        {
          call: badPile,
          error: "the view_cards pile must be one of sleeve, draw_pile, discard_pile, deck, opponent_draw_pile, opponent_discard_pile, opponent_deck.",
        },
        { call: badJson, error: "the view_cards arguments were not valid JSON." },
        {
          call: missingPile,
          error: "the view_cards pile must be one of sleeve, draw_pile, discard_pile, deck, opponent_draw_pile, opponent_discard_pile, opponent_deck.",
        },
      ],
    });
  });

  it("counts only the calls that are not view calls when rejecting several", () => {
    const view = { id: "v", name: VIEW_CARDS, arguments: '{"pile":"deck"}' };
    expect(parseToolAnswer([view, call("a"), call("b")], IDS)).toEqual({
      ok: false,
      error: "the answer contained 2 tool calls; call choose_action exactly once.",
    });
  });

  it("rejects a reply with no call", () => {
    expect(parseToolAnswer([], IDS)).toEqual({ ok: false, error: "the answer contained no tool call." });
  });

  it("rejects more than one call, naming the count", () => {
    expect(parseToolAnswer([call("a"), call("b")], IDS)).toEqual({
      ok: false,
      error: "the answer contained 2 tool calls; call choose_action exactly once.",
    });
  });

  it("rejects a call to another tool, naming it", () => {
    expect(parseToolAnswer([call("a", "pick_card")], IDS)).toEqual({
      ok: false,
      error: 'the answer called "pick_card"; call choose_action.',
    });
  });

  it("rejects arguments that are not valid JSON", () => {
    expect(parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: "not json" }], IDS)).toEqual({
      ok: false,
      error: "the choose_action arguments were not valid JSON.",
    });
  });

  it("rejects arguments that are JSON but not an object", () => {
    for (const args of ["42", '"a"', "[]", "null"]) {
      expect(parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: args }], IDS)).toEqual({
        ok: false,
        error: "the choose_action arguments were not a JSON object.",
      });
    }
  });

  it("rejects an id that is not offered, and arguments with a key other than actionId and memory", () => {
    expect(parseToolAnswer([call("zzz")], IDS)).toEqual({ ok: false, error: 'actionId "zzz" is not offered.' });
    expect(
      parseToolAnswer([{ id: "c", name: CHOOSE_ACTION, arguments: '{"actionId":"a","notes":1}' }], IDS),
    ).toEqual({ ok: false, error: SHAPE_ERROR });
  });
});

describe("memoryResultSection", () => {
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

  it("shows a link with its target, and a link outcome with no target as the path alone", () => {
    expect(
      memoryResultSection([
        { ok: true, op: "link", path: "shops/slot_machine", target: "events/slot_machine" },
        { ok: true, op: "link", path: "shops/bard" },
      ]),
    ).toBe("## Memory\n- linked shops/slot_machine -> events/slot_machine\n- linked shops/bard");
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
});

describe("notExecutedResult and TOOL_TIMEOUT_RESULT", () => {
  it("prefixes the error with Not executed", () => {
    expect(notExecutedResult("the only tool is run_code")).toBe("Not executed: the only tool is run_code");
  });

  it("gives the timed-out act its Result section", () => {
    expect(TOOL_TIMEOUT_RESULT).toBe("## Result\nThe action timed out; waiting for the game to settle.");
  });
});
