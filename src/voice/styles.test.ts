import { describe, expect, it } from "vitest";
import { MAX_EMOTIONS } from "./emotions.js";
import { EMOTION_STYLES } from "./styles.js";

describe("EMOTION_STYLES", () => {
  it("has a delivery style for every Max emotion and no others", () => {
    expect(Object.keys(EMOTION_STYLES).sort()).toEqual([...MAX_EMOTIONS].sort());
    for (const style of Object.values(EMOTION_STYLES)) {
      expect(style.trim()).not.toBe("");
    }
  });
});
