import { describe, expect, it } from "vitest";
import { mulberry32 } from "./prng.js";

function draws(seed: number, count: number): number[] {
  const random = mulberry32(seed);
  return Array.from({ length: count }, () => random());
}

describe("mulberry32", () => {
  it("gives the same sequence for the same seed", () => {
    expect(draws(42, 100)).toEqual(draws(42, 100));
  });

  it("gives different sequences for different seeds", () => {
    expect(draws(1, 20)).not.toEqual(draws(2, 20));
  });

  it("keeps every draw in [0, 1)", () => {
    for (const value of draws(9, 10000)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it("spreads draws roughly evenly over ten buckets", () => {
    const buckets = new Array<number>(10).fill(0);
    for (const value of draws(123, 10000)) {
      buckets[Math.floor(value * 10)] = (buckets[Math.floor(value * 10)] ?? 0) + 1;
    }
    for (const count of buckets) {
      expect(count).toBeGreaterThan(850);
      expect(count).toBeLessThan(1150);
    }
  });
});
