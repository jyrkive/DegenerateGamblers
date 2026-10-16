import { describe, expect, it } from "vitest";
import { MAX_FRAMES_FPS, bridgeEventSchema, framesParamsSchema } from "./messages.js";

describe("frame stream schemas", () => {
  it("accepts fps from 0 up to the cap and rejects more", () => {
    expect(MAX_FRAMES_FPS).toBe(60);
    expect(framesParamsSchema.safeParse({ fps: 0 }).success).toBe(true);
    expect(framesParamsSchema.safeParse({ fps: 60 }).success).toBe(true);
    expect(framesParamsSchema.safeParse({ fps: 61 }).success).toBe(false);
  });

  it("parses a frame_idle line and rejects one without its time", () => {
    expect(bridgeEventSchema.safeParse({ event: "frame_idle", t: 5 }).success).toBe(true);
    expect(bridgeEventSchema.safeParse({ event: "frame_idle" }).success).toBe(false);
  });
});
