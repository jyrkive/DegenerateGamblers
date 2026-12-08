import { z } from "zod";
import { logEntrySchema, observationSchema } from "./observation.js";

export const PROTOCOL_VERSION = 1;

export const errorCodeSchema = z.enum([
  "unknown_method",
  "bad_params",
  "illegal_action",
  "action_rejected",
  "timeout",
  "internal",
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const errorPayloadSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});
export type ErrorPayload = z.infer<typeof errorPayloadSchema>;

export const requestSchema = z.object({
  id: z.number().int(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type BridgeRequest = z.infer<typeof requestSchema>;

export const responseSchema = z.discriminatedUnion("ok", [
  z.object({ id: z.number().int(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.number().int(), ok: z.literal(false), error: errorPayloadSchema }),
]);
export type BridgeResponse = z.infer<typeof responseSchema>;

export const observeParamsSchema = z.object({ debug: z.boolean().optional() });
export type ObserveParams = z.infer<typeof observeParamsSchema>;

export const waitParamsSchema = z.object({ timeoutMs: z.number().optional() });
export type WaitParams = z.infer<typeof waitParamsSchema>;

export const actParamsSchema = z.object({
  actionId: z.string(),
  timeoutMs: z.number().optional(),
});
export type ActParams = z.infer<typeof actParamsSchema>;

export const configureParamsSchema = z.object({
  timeScale: z.number().optional(),
  animationSpeed: z.number().optional(),
});
export type ConfigureParams = z.infer<typeof configureParamsSchema>;

export const helloResultSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  bridgeVersion: z.string(),
  gameVersion: z.string(),
  godotVersion: z.string(),
});
export type HelloResult = z.infer<typeof helloResultSchema>;

export const observeResultSchema = observationSchema;
export const waitResultSchema = observationSchema;

// The odds of a hit, read before the act (a hit or a stand only). `next` is the top of the draw pile, or null when the
// draw pile is empty and the discard pile is what a hit would draw from. Never shown to the agent.
export const hitOddsSchema = z.object({
  score: z.number(),
  maxScore: z.number(),
  shrouded: z.boolean(),
  drawCount: z.number(),
  bustCount: z.number(),
  next: z.object({
    id: z.string(),
    value: z.number(),
    flexible: z.boolean(),
    busts: z.boolean(),
  }).nullable(),
});
export type HitOdds = z.infer<typeof hitOddsSchema>;

// The card events of an act (docs/architecture.md section 3.1). A play is a card of the player's entering a play pile. A
// benefit is an effect of the player's card (or a foe card it burned or discarded) that paid out, including a card a choice
// or sweep moved into the discard or draw pile (Dis-Card, Cue Card and the other moving cards; a sweep is one benefit per
// activation, however many cards it moves); a blackjack is the play pile of a round
// the player won by blackjack, with the Treasure Vault flagged when its trigger ran. A create links a new card of the player's
// to the player's card that made it, or that took it from the foe: making a card is no benefit by itself, but the new card's benefits
// also count for its creator. A transform says that the player's card `instance` turned the card `transformed` into another id in
// place (the same instance, so no create): the transformed card's later benefits count for the transformer.
// A shred is a benefit of the player's card whose own effect shredded a card the player picked (XIII Death, 135), one per shred.
// A lock is a benefit of the player's card whose own effect locked a card the player picked (Key Card 165, Card Sleeve 181), one per lock.
// An unlock is a benefit of the player's card whose own effect unlocked a foe card (Key Card 165, Radiation Detector 304), one per unlock.
// A play of a foil copy says so (foil: true); a plain copy has no foil field.
export const cardBenefitKinds = [
  "damage",
  "heal",
  "shield",
  "chips",
  "advantage",
  "max_score",
  "to_sleeve",
  "unbust",
  "burn_foe_card",
  "foe_max_score",
  "foe_card_value",
  "damage_multiplier",
  "foe_stand",
  "flex",
  "foe_bust",
  "discard",
  "return_to_draw",
  "shred",
  "foresight",
  "lock",
  "unlock",
] as const;
export type CardBenefitKind = (typeof cardBenefitKinds)[number];

export const cardPlayEventSchema = z.object({
  type: z.literal("play"),
  instance: z.number().int(),
  cardId: z.string(),
  from: z.enum(["draw pile", "hand", "discard pile", "play pile", "created"]),
  handy: z.boolean(),
  foil: z.boolean().optional(),
});

export const cardBenefitEventSchema = z.object({
  type: z.literal("benefit"),
  instance: z.number().int(),
  cardId: z.string(),
  kind: z.enum(cardBenefitKinds),
  exploitedBy: z.number().int().optional(),
});

export const cardCreateEventSchema = z.object({
  type: z.literal("create"),
  instance: z.number().int(),
  cardId: z.string(),
  created: z.number().int(),
  exploitedBy: z.number().int().optional(),
});

export const cardTransformEventSchema = z.object({
  type: z.literal("transform"),
  instance: z.number().int(),
  cardId: z.string(),
  transformed: z.number().int(),
  exploitedBy: z.number().int().optional(),
});

export const blackjackCardSchema = z.object({
  instance: z.number().int(),
  cardId: z.string(),
  suit: z.string(),
  value: z.number(),
  vaultTriggered: z.boolean().optional(),
});

export const cardBlackjackEventSchema = z.object({
  type: z.literal("blackjack"),
  cards: z.array(blackjackCardSchema),
});

export const cardStatEventSchema = z.discriminatedUnion("type", [
  cardPlayEventSchema,
  cardBenefitEventSchema,
  cardCreateEventSchema,
  cardTransformEventSchema,
  cardBlackjackEventSchema,
]);
export type CardStatEvent = z.infer<typeof cardStatEventSchema>;

export const actResultSchema = z.object({
  observation: observationSchema,
  log: z.array(logEntrySchema),
  odds: hitOddsSchema.optional(),
  cardStats: z.array(cardStatEventSchema).optional(),
  // The busts the game hid from the player (a moon-shrouded side, before the round's end). Hindsight for the round
  // statistics only: the log does not carry them, and the agent never sees them.
  hiddenBusts: z.array(z.enum(["you", "foe"])).optional(),
});
export type ActResult = z.infer<typeof actResultSchema>;

export const configureResultSchema = z.object({
  timeScale: z.number(),
  animationSpeed: z.number(),
});
export type ConfigureResult = z.infer<typeof configureResultSchema>;

// Dev methods (testing only). The bridge answers them only when the game runs with --harness-dev.
export const devGotoRoomParamsSchema = z.object({
  roomId: z.string().min(1),
  timeoutMs: z.number().optional(),
});
export type DevGotoRoomParams = z.infer<typeof devGotoRoomParamsSchema>;

export const devSetChipsParamsSchema = z.object({
  chips: z.number().int().nonnegative(),
  timeoutMs: z.number().optional(),
});
export type DevSetChipsParams = z.infer<typeof devSetChipsParamsSchema>;

export const devAddCardParamsSchema = z.object({
  id: z.string().min(1),
  foil: z.boolean().optional(),
  x: z.number().int().optional(),
  timeoutMs: z.number().optional(),
});
export type DevAddCardParams = z.infer<typeof devAddCardParamsSchema>;

export const devAddCharmParamsSchema = z.object({
  id: z.number().int(),
  timeoutMs: z.number().optional(),
});
export type DevAddCharmParams = z.infer<typeof devAddCharmParamsSchema>;

// The settled observation of dev_add_card, plus whether a pickup effect was skipped (only Broken Mirror's runs).
export const devAddCharmResultSchema = observationSchema.extend({
  skippedEffect: z.boolean().optional(),
});
export type DevAddCharmResult = z.infer<typeof devAddCharmResultSchema>;

export const devRoomSchema = z.object({
  id: z.string(),
  type: z.string(),
  floor: z.number().int().nullable(),
});
export type DevRoom = z.infer<typeof devRoomSchema>;

export const devListRoomsResultSchema = z.object({ rooms: z.array(devRoomSchema) });
export type DevListRoomsResult = z.infer<typeof devListRoomsResultSchema>;

export const devCharmTextSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  text: z.string(),
});
export type DevCharmText = z.infer<typeof devCharmTextSchema>;

export const devCharmTextsResultSchema = z.object({ charms: z.array(devCharmTextSchema) });
export type DevCharmTextsResult = z.infer<typeof devCharmTextsResultSchema>;

// Frame stream (optional capability, docs/architecture.md section 5.2). Only the viewer asks for it; the agent never does.
export const MAX_FRAMES_FPS = 60;

export const framesParamsSchema = z.object({
  fps: z.number().min(0).max(MAX_FRAMES_FPS),
});
export type FramesParams = z.infer<typeof framesParamsSchema>;

export const framesResultSchema = z.object({});
export type FramesResult = z.infer<typeof framesResultSchema>;

// Unsolicited lines: they carry an event field and no id. Unknown events are not in this union and are ignored.
export const frameEventSchema = z.object({
  event: z.literal("frame"),
  t: z.number(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  png: z.string().min(1),
});
export type FrameEvent = z.infer<typeof frameEventSchema>;

// The screen is unchanged since the last frame: the bridge sends this at most once a second while frames are skipped.
export const frameIdleEventSchema = z.object({
  event: z.literal("frame_idle"),
  t: z.number(),
});
export type FrameIdleEvent = z.infer<typeof frameIdleEventSchema>;

export const bridgeEventSchema = z.discriminatedUnion("event", [frameEventSchema, frameIdleEventSchema]);
export type BridgeEvent = z.infer<typeof bridgeEventSchema>;
