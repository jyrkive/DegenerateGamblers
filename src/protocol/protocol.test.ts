import { describe, expect, it } from "vitest";
import { observationSchema, phaseSchema, responseSchema } from "./index.js";

describe("protocol schemas", () => {
  it("accepts an observation with null decision, run and encounter", () => {
    const parsed = observationSchema.safeParse({
      seq: 0,
      settled: false,
      phase: "busy",
      decision: null,
      run: null,
      encounter: null,
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a phase outside the protocol", () => {
    expect(phaseSchema.safeParse("in_menu").success).toBe(false);
  });

  it("parses a failed response with details", () => {
    const parsed = responseSchema.safeParse({
      id: 3,
      ok: false,
      error: { code: "action_rejected", message: "nothing happened", details: "text" },
    });
    expect(parsed.success).toBe(true);
  });
});
