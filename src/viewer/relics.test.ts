import { describe, expect, it } from "vitest";
import { isDifficultyChip } from "./relics.js";

describe("isDifficultyChip", () => {
  it("matches the difficulty chip ids 100 to 104 inclusive", () => {
    for (const id of ["100", "101", "102", "103", "104"]) {
      expect(isDifficultyChip(id), id).toBe(true);
    }
  });

  it("does not match the ids just outside that range", () => {
    expect(isDifficultyChip("99")).toBe(false);
    expect(isDifficultyChip("105")).toBe(false);
  });

  it("leaves out the ordinary relics", () => {
    expect(isDifficultyChip("001")).toBe(false);
    expect(isDifficultyChip("002")).toBe(false);
    expect(isDifficultyChip("050")).toBe(false);
  });

  it("does not match ids that are not plain integers", () => {
    expect(isDifficultyChip("")).toBe(false);
    expect(isDifficultyChip("100a")).toBe(false);
    expect(isDifficultyChip("1.5e2")).toBe(false);
    expect(isDifficultyChip(" 100")).toBe(false);
    expect(isDifficultyChip("-100")).toBe(false);
  });
});
