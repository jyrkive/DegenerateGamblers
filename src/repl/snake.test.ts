import { describe, expect, it } from "vitest";
import { snakeKey, snakeRecord, snakeValue } from "./snake.js";

// Expected snake_case objects are built from pairs, because the naming rule covers object literal keys.
function pairs(entries: [string, unknown][]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

describe("snakeKey", () => {
  it("converts camelCase words and leaves snake_case and single words alone", () => {
    expect(snakeKey("maxHp")).toBe("max_hp");
    expect(snakeKey("encounterCount")).toBe("encounter_count");
    expect(snakeKey("foeId")).toBe("foe_id");
    expect(snakeKey("isOrigin")).toBe("is_origin");
    expect(snakeKey("max_hp")).toBe("max_hp");
    expect(snakeKey("hp")).toBe("hp");
    expect(snakeKey("x")).toBe("x");
  });
});

describe("snakeValue", () => {
  it("converts keys nested in records and arrays, and passes scalars through", () => {
    const converted = snakeValue({ cardId: "073", wantedCardId: null, items: [{ isOrigin: true }, 3, "a"] });
    expect(converted).toEqual(pairs([["card_id", "073"], ["wanted_card_id", null], ["items", [pairs([["is_origin", true]]), 3, "a"]]]));
  });

  it("leaves values that have no keys to convert", () => {
    expect(snakeValue(null)).toBeNull();
    expect(snakeValue([1, [2]])).toEqual([1, [2]]);
  });
});

describe("snakeRecord", () => {
  it("converts the top-level keys only when asked for a record", () => {
    expect(snakeRecord({ floorRooms: [{ roomId: "a" }] })).toEqual(pairs([["floor_rooms", [pairs([["room_id", "a"]])]]]));
  });
});
