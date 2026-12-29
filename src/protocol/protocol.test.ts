import { describe, expect, it } from "vitest";
import {
  actResultSchema,
  cardOptionViewSchema,
  cardStatEventSchema,
  decisionSchema,
  devAddCharmParamsSchema,
  devAddCharmResultSchema,
  encounterStateSchema,
  logEntrySchema,
  observationSchema,
  optionViewSchema,
  phaseSchema,
  relicViewSchema,
  responseSchema,
  runStateSchema,
  sideStateSchema,
} from "./index.js";

const card = {
  id: "040",
  name: "Hearts",
  suit: "Hearts",
  value: 4,
  x: null,
  foil: false,
  text: "Hearts heal you.",
  flags: [],
};

const side = {
  hp: 10,
  maxHp: 10,
  shield: 0,
  chips: 5,
  score: null,
  maxScore: 21,
  advantage: 1,
  hand: [card],
  playPile: [{ hidden: true }, card],
  discardPile: [card],
  drawPile: null,
  drawCount: 3,
  nextDraw: null,
  luckyCharms: [{ id: 1, name: "Lucky Penny", x: null, text: "", clickable: false }],
  relics: [{ id: "001", name: "Bargaining Chip", text: "", clickable: true }],
  stood: false,
  busted: false,
};

const encounter = {
  opponent: { name: "Bartender", roomId: "tavern", standsAt: 17, deck: [card] },
  player: side,
  opponentSide: side,
  playOrderReversed: false,
};

describe("protocol schemas", () => {
  it("accepts an observation with null decision, run, encounter, dialogue and realtime", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an observation that omits the dialogue field", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
      realtime: null,
      eventState: null,
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an observation that omits eventState", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts realtime values with optional history", () => {
    const parsed = observationSchema.safeParse({
      seq: 2,
      settled: true,
      phase: "event",
      decision: null,
      run: null,
      encounter: null,
      dialogue: "Welcome back!",
      realtime: { elapsedMs: 1200, values: { currentValue: 3.5, sold: false, label: "up" }, history: [1, 2, 3] },
      eventState: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts nested realtime values and history records", () => {
    const parsed = observationSchema.safeParse({
      seq: 4,
      settled: true,
      phase: "event",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: {
        elapsedMs: 0,
        values: { leverAnimation: "down", pullFrame: null, ball: { x: 444, y: 286, vx: null, vy: 0.5 } },
        history: [{ tick: 1, value: 200, direction: "up" }, { tick: 2, value: 180, direction: "down" }],
      },
      eventState: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts an eventState record with nested lists and nulls", () => {
    const parsed = observationSchema.safeParse({
      seq: 5,
      settled: true,
      phase: "event",
      decision: null,
      run: null,
      encounter: null,
      dialogue: "Which machine is honest?",
      realtime: null,
      eventState: {
        questionNumber: 1,
        totalQuestions: 3,
        options: [
          { letter: "A", title: "Machine A", description: "Pays out often." },
          { letter: "B", title: "Machine B", description: "" },
        ],
        shuffleLog: [[1, 0, 2], []],
        firstPick: null,
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects an eventState value that is not JSON", () => {
    const parsed = observationSchema.safeParse({
      seq: 5,
      settled: true,
      phase: "event",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: { handle: () => 1 },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects a phase outside the protocol", () => {
    expect(phaseSchema.safeParse("in_menu").success).toBe(false);
  });

  it("accepts the event_choice phase", () => {
    expect(phaseSchema.safeParse("event_choice").success).toBe(true);
  });

  it("parses a failed response with details", () => {
    const parsed = responseSchema.safeParse({
      id: 3,
      ok: false,
      error: { code: "action_rejected", message: "nothing happened", details: "text" },
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts hidden, card, room and text options", () => {
    expect(optionViewSchema.safeParse({ hidden: true }).success).toBe(true);
    expect(optionViewSchema.safeParse(card).success).toBe(true);
    expect(optionViewSchema.safeParse({ id: "tavern", name: "Tavern", type: "tavern" }).success).toBe(true);
    expect(optionViewSchema.safeParse({ name: "Lucky Penny", text: "Gain chips." }).success).toBe(true);
  });

  it("rejects an option that matches none of the shapes", () => {
    expect(optionViewSchema.safeParse({ name: "Missing text" }).success).toBe(false);
  });

  it("keeps the source of a card option, and accepts a card option without one", () => {
    const source = { owner: "opponent", zone: "playPile", isOrigin: false };
    const withSource = optionViewSchema.safeParse({ ...card, source });
    expect(withSource.success).toBe(true);
    expect(withSource.success && "source" in withSource.data ? withSource.data.source : null).toEqual(source);

    expect(optionViewSchema.safeParse({ ...card, source: null }).success).toBe(true);
    const bare = optionViewSchema.safeParse(card);
    expect(bare.success && "source" in bare.data ? bare.data.source : "absent").toBe("absent");
  });

  it("accepts every option source zone and rejects unknown owners, zones and missing isOrigin", () => {
    for (const zone of ["playPile", "discardPile", "hand", "drawPile", "burnPile", "deck"]) {
      expect(cardOptionViewSchema.safeParse({ ...card, source: { owner: "player", zone, isOrigin: true } }).success).toBe(true);
    }
    expect(cardOptionViewSchema.safeParse({ ...card, source: { owner: "player", zone: "other", isOrigin: false } }).success).toBe(false);
    expect(cardOptionViewSchema.safeParse({ ...card, source: { owner: "bystander", zone: "deck", isOrigin: false } }).success).toBe(false);
    expect(cardOptionViewSchema.safeParse({ ...card, source: { owner: "player", zone: "deck" } }).success).toBe(false);
  });

  it("accepts a decision with options", () => {
    const parsed = decisionSchema.safeParse({
      phase: "reward",
      prompt: "Choose a reward.",
      actions: [{ id: "reward:0", label: "Take Hearts" }],
      options: [card, { hidden: true }],
    });
    expect(parsed.success).toBe(true);
  });

  it("keeps the option actions of a decision, with null for an option no offered action picks", () => {
    const optionActions = ["reward:0", null];
    const parsed = decisionSchema.safeParse({
      phase: "reward",
      prompt: "Choose a reward.",
      actions: [{ id: "reward:0", label: "Take Hearts" }],
      options: [card, { hidden: true }],
      optionActions,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success ? parsed.data.optionActions : undefined).toEqual(optionActions);
    expect(decisionSchema.safeParse({ phase: "reward", prompt: "p", actions: [], optionActions: [] }).success).toBe(true);
    expect(decisionSchema.safeParse({ phase: "reward", prompt: "p", actions: [], optionActions: [1] }).success).toBe(false);
  });

  it("accepts offers of cards, chips, charms, floors and foes, and rejects other kinds", () => {
    const base = { phase: "room_choice", prompt: "p", actions: [] };
    const offers = [
      { kind: "card", id: "305", name: "Hearts" },
      { kind: "chip", id: "001", name: "Bargaining Chip" },
      { kind: "charm", id: "7", name: "Lucky Penny" },
      { kind: "floor", id: "upward", name: "Hope" },
      { kind: "foe", id: "bard", name: "Bard" },
    ];
    expect(decisionSchema.safeParse({ ...base, offers }).success).toBe(true);
    expect(decisionSchema.safeParse(base).success).toBe(true);
    expect(decisionSchema.safeParse({ ...base, offers: [] }).success).toBe(true);
    expect(decisionSchema.safeParse({ ...base, offers: [{ kind: "room", id: "x", name: "x" }] }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...base, offers: [{ kind: "card", id: "305" }] }).success).toBe(false);
  });

  it("accepts the cards an option names and the cards shown above the options", () => {
    const parsed = decisionSchema.safeParse({
      phase: "event",
      prompt: "Choose one.",
      actions: [{ id: "event:1", label: "Keep Left" }],
      options: [{ name: "Keep Left", text: "Keeps the left set.", cards: [card] }],
      shownCards: [{ label: "Cards at risk", cards: [card, card] }],
    });
    expect(parsed.success).toBe(true);
    expect(decisionSchema.safeParse({ phase: "event", prompt: "p", actions: [], options: [{ name: "Keep Left", text: "t", cards: [] }] }).success).toBe(true);
  });

  it("rejects option cards and shown cards that are not card views", () => {
    const base = { phase: "event", prompt: "p", actions: [] };
    expect(decisionSchema.safeParse({ ...base, options: [{ name: "Keep Left", text: "t", cards: [{ name: "x" }] }] }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...base, shownCards: [{ label: "Cards at risk", cards: [{ hidden: true }] }] }).success).toBe(false);
    expect(decisionSchema.safeParse({ ...base, shownCards: [{ cards: [card] }] }).success).toBe(false);
  });

  it("allows a null score and null draw pile on a moon-shrouded side", () => {
    expect(sideStateSchema.safeParse(side).success).toBe(true);
    expect(sideStateSchema.safeParse({ ...side, score: 14 }).success).toBe(true);
  });

  it("requires the next draw card to be a card or null", () => {
    expect(sideStateSchema.safeParse({ ...side, nextDraw: { hidden: true } }).success).toBe(false);
  });

  it("parses an encounter with the opponent's standing point and deck", () => {
    expect(encounterStateSchema.safeParse(encounter).success).toBe(true);
    const withoutStandsAt = {
      ...encounter,
      opponent: { ...encounter.opponent, standsAt: undefined },
    };
    expect(encounterStateSchema.safeParse(withoutStandsAt).success).toBe(false);
  });

  it("accepts the opponent deck as card views and hidden cards", () => {
    const withHidden = {
      ...encounter,
      opponent: { ...encounter.opponent, deck: [card, { hidden: true }] },
    };
    expect(encounterStateSchema.safeParse(withHidden).success).toBe(true);
    expect(encounterStateSchema.safeParse({ ...encounter, opponent: { ...encounter.opponent, deck: [{ name: "x" }] } }).success).toBe(false);
  });

  it("requires a relic to carry its name, text and clickable flag", () => {
    expect(relicViewSchema.safeParse({ id: "001", name: "Bargaining Chip", text: "Interact: lose 10 chips.", clickable: true }).success).toBe(true);
    expect(relicViewSchema.safeParse({ id: "003", name: "Dealer Chip", text: "" }).success).toBe(false);
  });

  it("parses a run state whose relics carry the clickable flag", () => {
    const run = {
      seed: "1",
      floor: "Floor 1",
      encounterCount: 0,
      hp: 10,
      maxHp: 10,
      chips: 0,
      deck: [card],
      relics: [{ id: "002", name: "Chipotle Pepper", text: "Interact: take 3 damage.", clickable: true }],
      luckyCharms: [],
      room: null,
    };
    expect(runStateSchema.safeParse(run).success).toBe(true);
    expect(runStateSchema.safeParse({ ...run, relics: [{ id: "002", name: "Chipotle Pepper", text: "" }] }).success).toBe(false);
  });

  it("accepts a run advantage, and a run state without one still parses", () => {
    const run = {
      seed: "1",
      floor: "Lounge",
      encounterCount: 1,
      hp: 10,
      maxHp: 10,
      chips: 0,
      advantage: 3,
      deck: [card],
      relics: [],
      luckyCharms: [],
      room: null,
    };
    const parsed = runStateSchema.safeParse(run);
    expect(parsed.success && parsed.data.advantage).toBe(3);
    const withoutAdvantage = { seed: "1", floor: "Lounge", encounterCount: 1, hp: 10, maxHp: 10, chips: 0, deck: [card], relics: [], luckyCharms: [], room: null };
    expect(runStateSchema.safeParse(withoutAdvantage).success).toBe(true);
  });

  it("accepts floor rooms with a null slot, and keeps them; a run state without them still parses", () => {
    const run = {
      seed: "1",
      floor: "Lounge",
      encounterCount: 1,
      hp: 10,
      maxHp: 10,
      chips: 0,
      deck: [card],
      relics: [],
      luckyCharms: [],
      room: null,
    };
    const rooms = [{ id: "event_stay", name: "Stay a Night", type: "event" }, null];
    const parsed = runStateSchema.safeParse({ ...run, floorRooms: rooms });
    expect(parsed.success && parsed.data.floorRooms).toEqual(rooms);
    expect(runStateSchema.safeParse({ ...run, floorRooms: [] }).success).toBe(true);
    expect(runStateSchema.safeParse(run).success).toBe(true);
    expect(runStateSchema.safeParse({ ...run, floorRooms: [{ id: "event_stay" }] }).success).toBe(false);
  });

  it("accepts floor events and keeps them; a run state without them still parses, and a null event does not", () => {
    const run = {
      seed: "1",
      floor: "Lounge",
      encounterCount: 1,
      hp: 10,
      maxHp: 10,
      chips: 0,
      deck: [card],
      relics: [],
      luckyCharms: [],
      room: null,
    };
    const events = [{ id: "event_drink", name: "Have a Drink", type: "event" }];
    const parsed = runStateSchema.safeParse({ ...run, floorEvents: events });
    expect(parsed.success && parsed.data.floorEvents).toEqual(events);
    expect(runStateSchema.safeParse({ ...run, floorEvents: [] }).success).toBe(true);
    expect(runStateSchema.safeParse(run).success).toBe(true);
    expect(runStateSchema.safeParse({ ...run, floorEvents: [null] }).success).toBe(false);
  });

  it("accepts an optional state line on a lucky charm, and rejects a state that is not a string", () => {
    const run = {
      seed: "1",
      floor: "Floor 1",
      encounterCount: 0,
      hp: 10,
      maxHp: 10,
      chips: 0,
      deck: [card],
      relics: [],
      luckyCharms: [{ id: 57, name: "Walking Under Ladder", x: null, text: "", state: "Currently +1 extra damage" }],
      room: null,
    };
    expect(runStateSchema.safeParse(run).success).toBe(true);
    const withoutState = { ...run, luckyCharms: [{ id: 57, name: "Walking Under Ladder", x: null, text: "" }] };
    expect(runStateSchema.safeParse(withoutState).success).toBe(true);
    const badState = { ...run, luckyCharms: [{ id: 57, name: "Walking Under Ladder", x: null, text: "", state: 3 }] };
    expect(runStateSchema.safeParse(badState).success).toBe(false);
  });

  it("accepts hidden reward options in a reward decision", () => {
    const parsed = decisionSchema.safeParse({
      phase: "reward",
      prompt: "Choose a reward.",
      actions: [{ id: "reward:3", label: "Reveal the mystery card (costs 21 chips)" }],
      options: [card, { hidden: true }, { hidden: true }, { hidden: true }],
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts a game log entry with one of the game events", () => {
    for (const event of ["card", "stand", "bust", "round", "hp", "shield", "chips", "advantage", "score", "deck", "damage", "charm", "lock", "effect_blocked", "value"]) {
      expect(logEntrySchema.safeParse({ kind: "game", event, text: "text" }).success).toBe(true);
    }
  });

  it("rejects a game log entry with an unknown event or no text", () => {
    expect(logEntrySchema.safeParse({ kind: "game", event: "burn", text: "text" }).success).toBe(false);
    expect(logEntrySchema.safeParse({ kind: "game", event: "hp" }).success).toBe(false);
  });

  it("accepts a game log entry with structured data, and keeps it", () => {
    const hp = { kind: "game", event: "hp", text: "Foe HP 12 -> 9 (-3)", data: { side: "foe", from: 12, to: 9 } };
    const parsed = logEntrySchema.safeParse(hp);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(hp);
    const round = {
      kind: "game",
      event: "round",
      text: "Round tied",
      data: { winner: null, damage: 0, blackjack: false, youScore: null, foeScore: 21, youBusted: false, foeBusted: false },
    };
    expect(logEntrySchema.safeParse(round).success).toBe(true);
  });

  it("rejects a game log entry whose data is not an object", () => {
    expect(logEntrySchema.safeParse({ kind: "game", event: "bust", text: "You busted", data: ["you"] }).success).toBe(false);
    expect(logEntrySchema.safeParse({ kind: "game", event: "bust", text: "You busted", data: "you" }).success).toBe(false);
  });

  it("accepts an act result with or without the hit odds, with a null next card, and rejects malformed odds", () => {
    const observation = {
      seq: 3,
      settled: true,
      phase: "encounter",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: null,
    };
    const odds = { score: 14, maxScore: 21, shrouded: false, drawCount: 4, bustCount: 1, next: { id: "077", value: 9, flexible: false, busts: true } };
    expect(actResultSchema.safeParse({ observation, log: [] }).success).toBe(true);
    expect(actResultSchema.safeParse({ observation, log: [], odds }).success).toBe(true);
    expect(actResultSchema.safeParse({ observation, log: [], odds: { ...odds, next: null } }).success).toBe(true);
    const parsed = actResultSchema.safeParse({ observation, log: [], odds });
    expect(parsed.success && parsed.data.odds).toEqual(odds);
    expect(actResultSchema.safeParse({ observation, log: [], odds: { ...odds, bustCount: undefined } }).success).toBe(false);
    expect(actResultSchema.safeParse({ observation, log: [], odds: { ...odds, shrouded: "no" } }).success).toBe(false);
    expect(actResultSchema.safeParse({ observation, log: [], odds: { ...odds, next: { ...odds.next, busts: 1 } } }).success).toBe(false);
  });

  it("accepts the busts the game hid from the player, as you or foe, and rejects any other side", () => {
    const observation = {
      seq: 3,
      settled: true,
      phase: "encounter",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: null,
    };
    expect(actResultSchema.safeParse({ observation, log: [], hiddenBusts: ["foe"] }).success).toBe(true);
    expect(actResultSchema.safeParse({ observation, log: [], hiddenBusts: ["you", "foe"] }).success).toBe(true);
    expect(actResultSchema.safeParse({ observation, log: [], hiddenBusts: ["bob"] }).success).toBe(false);
  });

  it("accepts a play of a foil copy, and rejects a foil flag that is not a boolean", () => {
    const play = { type: "play", instance: 11, cardId: "152", from: "hand", handy: true, foil: true };
    expect(cardStatEventSchema.safeParse(play).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...play, foil: "yes" }).success).toBe(false);
  });

  it("accepts the card events of an act, with the Treasure Vault flag, and rejects an unknown kind or source", () => {
    const observation = {
      seq: 3,
      settled: true,
      phase: "encounter",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: null,
    };
    const play = { type: "play", instance: 11, cardId: "222", from: "hand", handy: true };
    const benefit = { type: "benefit", instance: 12, cardId: "074", kind: "chips" };
    const blackjack = {
      type: "blackjack",
      cards: [
        { instance: 13, cardId: "323", suit: "diamonds", value: 5, vaultTriggered: true },
        { instance: 14, cardId: "310", suit: "special", value: 0 },
      ],
    };
    const create = { type: "create", instance: 15, cardId: "310", created: 16 };
    const cardStats = [play, benefit, create, blackjack];
    expect(actResultSchema.safeParse({ observation, log: [] }).success).toBe(true);
    expect(actResultSchema.safeParse({ observation, log: [], cardStats }).success).toBe(true);
    const parsed = actResultSchema.safeParse({ observation, log: [], cardStats });
    expect(parsed.success && parsed.data.cardStats).toEqual(cardStats);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "foe_stand" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "flex" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "foe_bust" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "discard" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "return_to_draw" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "shred" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "foresight" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "lock" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "unlock" }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "lucky" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "sleeve_add" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...benefit, kind: "draw_add" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...create, created: "16" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ type: "create", instance: 15, cardId: "310" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...play, from: "sleeve" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...play, handy: undefined }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ type: "blackjack", cards: [{ ...blackjack.cards[1], vaultTriggered: "yes" }] }).success).toBe(false);
  });

  it("accepts an exploitedBy integer on a benefit or create event, absent or present, and rejects a string or a non-integer one", () => {
    const benefit = { type: "benefit", instance: 12, cardId: "154", kind: "chips" };
    const create = { type: "create", instance: 15, cardId: "310", created: 16 };
    expect(cardStatEventSchema.safeParse(benefit).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, exploitedBy: 11 }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...benefit, exploitedBy: "11" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...benefit, exploitedBy: 11.5 }).success).toBe(false);
    expect(cardStatEventSchema.safeParse(create).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...create, exploitedBy: 11 }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...create, exploitedBy: "11" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...create, exploitedBy: 11.5 }).success).toBe(false);
  });

  it("accepts a transform event with or without exploitedBy, and rejects a missing or non-integer transformed instance", () => {
    const transform = { type: "transform", instance: 15, cardId: "239", transformed: 16 };
    expect(cardStatEventSchema.safeParse(transform).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...transform, exploitedBy: 11 }).success).toBe(true);
    expect(cardStatEventSchema.safeParse({ ...transform, exploitedBy: "11" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...transform, transformed: "16" }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...transform, transformed: undefined }).success).toBe(false);
    expect(cardStatEventSchema.safeParse({ ...transform, cardId: 239 }).success).toBe(false);
  });

  it("accepts a whole charm id for dev_add_charm and rejects a non-integral one", () => {
    expect(devAddCharmParamsSchema.safeParse({ id: 51 }).success).toBe(true);
    expect(devAddCharmParamsSchema.safeParse({ id: 51, timeoutMs: 500 }).success).toBe(true);
    expect(devAddCharmParamsSchema.safeParse({ id: 51.5 }).success).toBe(false);
    expect(devAddCharmParamsSchema.safeParse({ id: "51" }).success).toBe(false);
  });

  it("accepts a dev_add_charm result with or without skippedEffect, and rejects a non-boolean one", () => {
    const settled = {
      seq: 0,
      settled: true,
      phase: "room_choice",
      decision: null,
      run: null,
      encounter: null,
      dialogue: null,
      realtime: null,
      eventState: null,
    };
    expect(devAddCharmResultSchema.safeParse({ ...settled, skippedEffect: true }).success).toBe(true);
    expect(devAddCharmResultSchema.safeParse(settled).success).toBe(true);
    expect(devAddCharmResultSchema.safeParse({ ...settled, skippedEffect: "yes" }).success).toBe(false);
  });
});
