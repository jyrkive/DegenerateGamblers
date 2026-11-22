import type { JsonRecord, JsonValue } from "../protocol/index.js";

// The snake_case form of a camelCase key: "maxHp" becomes "max_hp", "foeId" becomes "foe_id".
export function snakeKey(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

// Converts every key of a JSON value to snake_case, nested to any depth. Scalars and nulls pass through.
export function snakeValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(item => snakeValue(item));
  }
  if (value !== null && typeof value === "object") {
    return snakeRecord(value);
  }
  return value;
}

export function snakeRecord(record: JsonRecord): JsonRecord {
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [snakeKey(key), snakeValue(item)]));
}
