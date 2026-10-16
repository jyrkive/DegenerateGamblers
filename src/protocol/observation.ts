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

export const textOptionViewSchema = z.object({
  name: z.string(),
  text: z.string(),
});
export type TextOptionView = z.infer<typeof textOptionViewSchema>;

export const optionViewSchema = z.union([
  hiddenCardSchema,
  cardViewSchema,
  roomViewSchema,
  textOptionViewSchema,
]);
export type OptionView = z.infer<typeof optionViewSchema>;

export const decisionSchema = z.object({
  phase: phaseSchema,
  prompt: z.string(),
  actions: z.array(legalActionSchema),
  options: z.array(optionViewSchema).optional(),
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
  deck: z.array(cardViewSchema),
  relics: z.array(relicViewSchema),
  luckyCharms: z.array(luckyCharmViewSchema),
  room: roomViewSchema.nullable(),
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
  lastTurnResult: z.string(),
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

export const realtimeViewSchema = z.object({
  elapsedMs: z.number(),
  values: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])),
  history: z.array(z.number()).optional(),
});
export type RealtimeView = z.infer<typeof realtimeViewSchema>;

export const logEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dialogue"), text: z.string() }),
  z.object({ kind: z.literal("phase"), from: phaseSchema, to: phaseSchema }),
  z.object({ kind: z.literal("note"), text: z.string() }),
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
  debug: z.unknown().optional(),
});
export type Observation = z.infer<typeof observationSchema>;
