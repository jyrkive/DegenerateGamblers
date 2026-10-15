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

export const actResultSchema = z.object({
  observation: observationSchema,
  log: z.array(logEntrySchema),
});
export type ActResult = z.infer<typeof actResultSchema>;

export const configureResultSchema = z.object({
  timeScale: z.number(),
  animationSpeed: z.number(),
});
export type ConfigureResult = z.infer<typeof configureResultSchema>;
