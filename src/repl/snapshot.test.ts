import { describe, expect, it } from "vitest";
import type { Observation, OptionView } from "../protocol/index.js";
import { cardView, encounterState, makeObservation, runState, sideState } from "../agent/test-support.js";
import type { JsonRecord, JsonValue } from "../protocol/index.js";
import { buildPicker, buildSnapshot, type SnapshotContext } from "./snapshot.js";
import { LAZY_STATE_GLOBALS, STATE_GLOBALS } from "./names.js";

function context(overrides: Partial<SnapshotContext> = {}): SnapshotContext {
  return { timesTaken: new Map(), ...overrides };
}

function pairs(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

function rows(value: JsonValue | undefined): JsonRecord[] {
  return (value ?? []) as JsonRecord[];
}

function collectKeys(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectKeys(item, into);
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      into.push(key);
      collectKeys(item, into);
    }
  }
  return into;
}

function encounterObservation(): Observation {
  return makeObservation(7, ["hit", "stand"], {
    run: runState("f1", 2, { chips: 4, room: { id: "r", name: "Room", type: "fight" }, seed: "abc" }),
    encounter: encounterState({
      player: sideState({
        hp: 12,
        hand: [cardView("010", { text: "Does a thing", flags: ["locked"], foil: true })],
        playPile: [cardView("011"), { hidden: true }],
        discardPile: [cardView("a"), cardView("b"), cardView("c")],
        drawPile: [cardView("z", { value: 9 }), cardView("y", { value: 2 })],
        drawCount: 2,
        nextDraw: cardView("n"),
      }),
      opponentSide: sideState({ playPile: [cardView("073")], luckyCharms: [] }),
    }),
  });
}

describe("buildSnapshot", () => {
  it("has exactly the named state globals", () => {
    const state = buildSnapshot(encounterObservation(), context());
    expect(Object.keys(state).sort()).toEqual(STATE_GLOBALS.filter(name => !LAZY_STATE_GLOBALS.includes(name)).sort());
  });

  it("uses snake_case keys everywhere", () => {
    const keys = collectKeys(buildSnapshot(encounterObservation(), context()));
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) {
      expect(key).toMatch(/^[a-z0-9_]+$/);
    }
  });

  it("leaves out the hindsight and the fields that are not named", () => {
    const keys = collectKeys(buildSnapshot(encounterObservation(), context()));
    for (const hidden of ["odds", "card_stats", "hidden_busts", "floor_rooms", "floor_events", "seed", "draw_count", "debug", "bust_chance", "hit_would_bust"]) {
      expect(keys).not.toContain(hidden);
    }
  });

  it("gives a visible card every field, with the text as description", () => {
    const state = buildSnapshot(encounterObservation(), context());
    expect(rows(state.hand)[0]).toEqual(pairs([
      ["hidden", false],
      ["id", "010"],
      ["name", "card 010"],
      ["suit", "hearts"],
      ["value", 5],
      ["x", 1],
      ["foil", true],
      ["description", "Does a thing"],
      ["flags", ["locked"]],
    ]));
  });

  it("keeps a hidden card as hidden in a play pile", () => {
    const state = buildSnapshot(encounterObservation(), context());
    expect(rows(state.play_pile)[1]).toEqual({ hidden: true });
  });

  it("reverses the discard pile so the most recent card comes first", () => {
    const state = buildSnapshot(encounterObservation(), context());
    expect(rows(state.discard_pile).map(card => card.id)).toEqual(["c", "b", "a"]);
  });

  it("sorts the draw pile, not in draw order", () => {
    const state = buildSnapshot(encounterObservation(), context());
    expect(rows(state.draw_pile).map(card => card.id)).toEqual(["y", "z"]);
  });

  it("gives a null draw pile under the Moon", () => {
    const observation = encounterObservation();
    const moon = { ...observation, encounter: observation.encounter === null ? null : { ...observation.encounter, player: { ...observation.encounter.player, drawPile: null } } };
    expect(buildSnapshot(moon, context()).draw_pile).toBeNull();
  });

  it("maps each option kind, with the source of a picked card", () => {
    const options: OptionView[] = [
      { hidden: true },
      { ...cardView("011"), source: { owner: "opponent", zone: "playPile", isOrigin: true } },
      { id: "5", name: "Room", type: "event" },
      { name: "Pick", text: "Keep it", cards: [cardView("x")] },
    ];
    const observation = makeObservation(2, [], { decision: { phase: "encounter", prompt: "p", actions: [], options } });
    const out = rows(buildSnapshot(observation, context()).options);
    expect(out[0]).toEqual({ hidden: true });
    expect(out[1]?.source).toEqual(pairs([["owner", "foe"], ["zone", "play_pile"], ["is_origin", true]]));
    expect(out[2]).toEqual(pairs([["id", "5"], ["name", "Room"], ["type", "event"]]));
    expect(out[3]).toEqual(pairs([["name", "Pick"], ["description", "Keep it"], ["cards", [expect.any(Object)]]]));
  });

  it("does not copy the option actions, which only the REPL host reads", () => {
    const observation = makeObservation(2, [], {
      decision: {
        phase: "reward",
        prompt: "p",
        actions: [{ id: "reward:0", label: "Take it" }],
        options: [cardView("011"), { name: "Pick", text: "Keep it" }],
        optionActions: ["reward:0", null],
      },
    });
    const json = JSON.stringify(buildSnapshot(observation, context()));
    expect(json).not.toContain("optionActions");
    expect(json).not.toContain("option_actions");
  });

  it("gives times_taken for floors, chips and charms, and null for cards and foes", () => {
    const observation = makeObservation(3, [], {
      decision: {
        phase: "room_choice",
        prompt: "p",
        actions: [],
        offers: [
          { kind: "floor", id: "f2", name: "F" },
          { kind: "card", id: "c", name: "C" },
          { kind: "chip", id: "001", name: "Chip" },
          { kind: "foe", id: "x", name: "X" },
        ],
      },
    });
    const taken = new Map([["floor:f2", 3]]);
    const offers = rows(buildSnapshot(observation, context({ timesTaken: taken })).offers);
    expect(offers.map(offer => offer.times_taken)).toEqual([3, null, 0, null]);
    const off = rows(buildSnapshot(observation, context({ timesTaken: null })).offers);
    expect(off.map(offer => offer.times_taken)).toEqual([null, null, null, null]);
  });

  it("reads the decision fields, and gives null for the ones that do not apply", () => {
    const state = buildSnapshot(makeObservation(1, ["hit"]), context());
    expect(state.prompt).toBe("Choose an action");
    expect(rows(state.actions)).toEqual([pairs([["id", "hit"], ["label", "label hit"]])]);
    expect(state.options).toBeNull();
    expect(state.run).toBeNull();
    expect(state.encounter).toBeUndefined();
    expect(state.hand).toBeNull();
    expect(state.player).toBeNull();
    expect(state.foe).toBeNull();
    expect(state.foe_deck).toBeNull();
    expect(state.play_order_reversed).toBeNull();
  });

  it("builds the run without the seed or the floor's rooms", () => {
    const state = buildSnapshot(encounterObservation(), context());
    const run = state.run as JsonRecord;
    expect(Object.keys(run).sort()).toEqual(["advantage", "chips", "encounter_count", "floor", "hp", "max_hp", "room"]);
    expect(run.encounter_count).toBe(2);
  });

  it("shows the carried advantage on the run outside an encounter", () => {
    const observation = makeObservation(1, ["a"], { run: runState("f1", 1, { advantage: 3 }) });
    const run = buildSnapshot(observation, context()).run as JsonRecord;
    expect(run.advantage).toBe(3);
  });

  it("falls back to the encounter player's advantage when the run has none", () => {
    const observation = makeObservation(1, ["a"], {
      run: runState("f1", 1),
      encounter: encounterState({ player: sideState({ advantage: 2 }) }),
    });
    const run = buildSnapshot(observation, context()).run as JsonRecord;
    expect(run.advantage).toBe(2);
  });

  it("names the foe's fields and the player's side", () => {
    const state = buildSnapshot(encounterObservation(), context());
    const foe = state.foe as JsonRecord;
    expect(foe.name).toBe("Foe");
    expect(foe.room_id).toBe("foe");
    expect(foe.stands_at).toBeNull();
    expect(foe.charms).toEqual([]);
    expect(state.player).toEqual(pairs([
      ["hp", 12], ["max_hp", 20], ["shield", 0], ["chips", 0], ["score", null], ["max_score", 21],
      ["advantage", 0], ["stood", false], ["busted", null],
    ]));
  });

  it("converts the event state's keys", () => {
    const observation = makeObservation(4, [], { eventState: { cardId: "073", wantedCardId: null } });
    expect(buildSnapshot(observation, context()).event_state).toEqual(pairs([["card_id", "073"], ["wanted_card_id", null]]));
  });

  it("builds a picker with its options, shown cards and whether back is offered", () => {
    const observation = makeObservation(6, ["back", "choose:0"], {
      phase: "encounter_choice",
      decision: {
        phase: "encounter_choice",
        prompt: "Pick one",
        actions: [{ id: "back", label: "Back" }, { id: "choose:0", label: "Keep" }],
        options: [cardView("011"), { name: "Pick", text: "Keep it" }],
        shownCards: [{ label: "Shown", cards: [cardView("077")] }],
      },
    });
    const picker = buildPicker(observation);
    expect(picker).toMatchObject({ prompt: "Pick one" });
    expect(picker?.can_go_back).toBe(true);
    expect(rows(picker?.options)).toHaveLength(2);
    expect(rows(picker?.shown_cards)[0]).toMatchObject({ label: "Shown" });
  });

  it("gives no picker outside a picker phase", () => {
    expect(buildPicker(makeObservation(7, ["hit"]))).toBeNull();
  });
});
