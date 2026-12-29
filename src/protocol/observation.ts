import { z } from "zod";

export const phaseSchema = z.enum([
  "boot",
  "title",
  "deck_selection",
  "encounter",
  "encounter_choice",
  "event_choice",
  "reward",
  "room_choice",
  "event",
  "land_card_choice",
  "run_lost",
  "run_won",
  "busy",
  "unknown",
]);
export type Phase = z.infer<typeof phaseSchema>;

export const legalActionSchema = z.object({
  id: z.string(),
  label: z.string(),
});
export type LegalAction = z.infer<typeof legalActionSchema>;

export const cardViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  suit: z.string().nullable(),
  value: z.number().nullable(),
  x: z.number().nullable(),
  foil: z.boolean(),
  text: z.string(),
  flags: z.array(z.string()),
});
export type CardView = z.infer<typeof cardViewSchema>;

export const hiddenCardSchema = z.object({ hidden: z.literal(true) });
export type HiddenCard = z.infer<typeof hiddenCardSchema>;

export const roomViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
});
export type RoomView = z.infer<typeof roomViewSchema>;

// Layoffs options carry the cards the option's text names: the kept set for Keep Left and Keep Right, both removed sets for Mass Layoffs.
export const textOptionViewSchema = z.object({
  name: z.string(),
  text: z.string(),
  cards: z.array(cardViewSchema).optional(),
});
export type TextOptionView = z.infer<typeof textOptionViewSchema>;

// Where a picked card is. Absent or null when the option is not an existing card (created options,
// action pickers) or when its source is in no pile. Only encounter_choice and event_choice send it.
export const optionSourceSchema = z.object({
  owner: z.enum(["player", "opponent"]),
  zone: z.enum(["playPile", "discardPile", "hand", "drawPile", "burnPile", "deck"]),
  isOrigin: z.boolean(),
});
export type OptionSource = z.infer<typeof optionSourceSchema>;

export const cardOptionViewSchema = cardViewSchema.extend({
  source: optionSourceSchema.nullable().optional(),
});
export type CardOptionView = z.infer<typeof cardOptionViewSchema>;

// cardOptionViewSchema comes before cardViewSchema so that the source is kept rather than stripped.
export const optionViewSchema = z.union([
  hiddenCardSchema,
  cardOptionViewSchema,
  cardViewSchema,
  roomViewSchema,
  textOptionViewSchema,
]);
export type OptionView = z.infer<typeof optionViewSchema>;

// A block of cards shown above the options, with its own label (e.g. "Cards at risk").
export const shownCardsSchema = z.object({
  label: z.string(),
  cards: z.array(cardViewSchema),
});
export type ShownCards = z.infer<typeof shownCardsSchema>;

// What an action on this screen would add to the run or enter (architecture.md section 3.1, Offers). Ids are the
// ones the observation shows elsewhere: card ids, relic ids for chips, charm ids, room ids for foes, floor keys.
export const offerSchema = z.object({
  kind: z.enum(["card", "chip", "charm", "floor", "foe"]),
  id: z.string(),
  name: z.string(),
});
export type Offer = z.infer<typeof offerSchema>;

export const decisionSchema = z.object({
  phase: phaseSchema,
  prompt: z.string(),
  actions: z.array(legalActionSchema),
  options: z.array(optionViewSchema).optional(),
  // The id that picks each option, parallel to options, or null when no offered action picks it. Sent only by the handlers
  // whose action index is not the option's position (architecture.md section 3). Read by the REPL host.
  optionActions: z.array(z.string().nullable()).optional(),
  shownCards: z.array(shownCardsSchema).optional(),
  offers: z.array(offerSchema).optional(),
});
export type Decision = z.infer<typeof decisionSchema>;

export const relicViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  text: z.string(),
  clickable: z.boolean(),
});
export type RelicView = z.infer<typeof relicViewSchema>;

export const luckyCharmViewSchema = z.object({
  id: z.number(),
  name: z.string(),
  x: z.number().nullable(),
  text: z.string(),
  // The live value the text does not show, e.g. "Currently +8 extra damage". Absent when the charm has none.
  state: z.string().optional(),
});
export type LuckyCharmView = z.infer<typeof luckyCharmViewSchema>;

export const sideLuckyCharmViewSchema = luckyCharmViewSchema.extend({
  clickable: z.boolean(),
});
export type SideLuckyCharmView = z.infer<typeof sideLuckyCharmViewSchema>;

export const runStateSchema = z.object({
  seed: z.string(),
  floor: z.string(),
  encounterCount: z.number(),
  hp: z.number(),
  maxHp: z.number(),
  chips: z.number(),
  // The player's Advantage: in an encounter, the player side's; outside, the carried value between encounters. Absent
  // in observations stored before this field existed; consumers fall back to encounter.player.advantage, else 0.
  advantage: z.number().optional(),
  deck: z.array(cardViewSchema),
  relics: z.array(relicViewSchema),
  luckyCharms: z.array(luckyCharmViewSchema),
  room: roomViewSchema.nullable(),
  // One entry per slot of the current floor, in order: null = a slot not picked yet, and encounterCount indexes it. The bridge
  // always sends it (empty before the floor is populated); it is absent in observations stored before this field existed.
  floorRooms: z.array(roomViewSchema.nullable()).optional(),
  // The events (every room that is not a fight: events, shops, fortune tellers, rewards) that an undecided slot of the rest of
  // the floor can still hold, from the game's own selection rule; floorRooms is still the slots. The bridge always sends it
  // (empty when no slot is undecided); it is absent in observations stored before this field existed.
  floorEvents: z.array(roomViewSchema).optional(),
});
export type RunState = z.infer<typeof runStateSchema>;

export const sideStateSchema = z.object({
  hp: z.number(),
  maxHp: z.number(),
  shield: z.number(),
  chips: z.number(),
  score: z.number().nullable(),
  maxScore: z.number(),
  advantage: z.number(),
  hand: z.array(cardViewSchema),
  playPile: z.array(z.union([hiddenCardSchema, cardViewSchema])),
  discardPile: z.array(cardViewSchema),
  drawPile: z.array(cardViewSchema).nullable(),
  drawCount: z.number(),
  nextDraw: cardViewSchema.nullable(),
  luckyCharms: z.array(sideLuckyCharmViewSchema),
  // The side's live relic controller list (player only; the opponent's is never initialised, so it is empty).
  relics: z.array(relicViewSchema),
  // The side's last turn result is "stay" or "no_input_possible" (docs/architecture.md section 5.13).
  stood: z.boolean(),
  // score > maxScore (the game's bust rule); null while the score is hidden.
  busted: z.boolean().nullable(),
});
export type SideState = z.infer<typeof sideStateSchema>;

export const opponentStateSchema = z.object({
  name: z.string(),
  roomId: z.string(),
  standsAt: z.number().nullable(),
  deck: z.array(z.union([hiddenCardSchema, cardViewSchema])),
});
export type OpponentState = z.infer<typeof opponentStateSchema>;

export const encounterStateSchema = z.object({
  opponent: opponentStateSchema,
  player: sideStateSchema,
  opponentSide: sideStateSchema,
  playOrderReversed: z.boolean(),
});
export type EncounterState = z.infer<typeof encounterStateSchema>;

// Any JSON value: scalars, nulls, arrays and records, nested to any depth. Adapters send structured state through it.
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonRecord;
// An interface rather than Record<string, JsonValue>, because a mapped alias cannot refer back to JsonValue.
export interface JsonRecord {
  [key: string]: JsonValue;
}
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

// Live values of a real-time element: they change without the agent acting. elapsedMs is the element's own clock
// (0 when it has not started); values holds the live fields; history is the per-tick record, when the element has one.
export const realtimeViewSchema = z.object({
  elapsedMs: z.number(),
  values: z.record(z.string(), jsonValueSchema),
  history: z.array(jsonValueSchema).optional(),
});
export type RealtimeView = z.infer<typeof realtimeViewSchema>;

// What a game entry is about: a card move, a stand, a bust, a round result, a value change, damage from a sword or a charm
// activation, a lock change, or an effect the game blocked.
export const gameLogEventSchema = z.enum([
  "card", "stand", "bust", "round", "hp", "shield", "chips", "advantage", "score", "deck", "damage", "charm", "lock", "effect_blocked",
  "value",
]);
export type GameLogEvent = z.infer<typeof gameLogEventSchema>;

export const logEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dialogue"), text: z.string() }),
  z.object({ kind: z.literal("phase"), from: phaseSchema, to: phaseSchema }),
  z.object({ kind: z.literal("note"), text: z.string() }),
  // The structured numbers of some events (hp, shield, round, bust); `text` is always the one the agent reads.
  z.object({ kind: z.literal("game"), event: gameLogEventSchema, text: z.string(), data: z.record(z.string(), jsonValueSchema).optional() }),
]);
export type LogEntry = z.infer<typeof logEntrySchema>;

export const observationSchema = z.object({
  seq: z.number(),
  settled: z.boolean(),
  phase: phaseSchema,
  decision: decisionSchema.nullable(),
  run: runStateSchema.nullable(),
  encounter: encounterStateSchema.nullable(),
  dialogue: z.string().nullable(),
  realtime: realtimeViewSchema.nullable(),
  // Visible event state that changes only through actions or animations (see architecture.md section 4.1).
  eventState: z.record(z.string(), jsonValueSchema).nullable(),
  debug: z.unknown().optional(),
});
export type Observation = z.infer<typeof observationSchema>;
