import { describe, expect, it } from "vitest";
import { parseRetryAfter } from "./transport.js";

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates, and ignores absent or unusable values", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT"))).toBe(60_000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("  ")).toBeUndefined();
    expect(parseRetryAfter("soon, maybe")).toBeUndefined();
  });
});
