import { describe, expect, it } from "vitest";
import { loadPrelude, PRELUDE_SOURCE_URL } from "./prelude.js";

describe("loadPrelude", () => {
  it("compiles the guest to a script that names its source for the stack", () => {
    const script = loadPrelude();
    expect(script).toContain("__host");
    expect(script.trimEnd().endsWith("//# sourceURL=" + PRELUDE_SOURCE_URL)).toBe(true);
  });

  it("has no module syntax left", () => {
    expect(loadPrelude()).not.toMatch(/^\s*(import|export)\s/m);
  });

  it("returns the same text on every call", () => {
    expect(loadPrelude()).toBe(loadPrelude());
  });
});
