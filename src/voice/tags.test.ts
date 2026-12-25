import { describe, expect, it } from "vitest";
import { stripSpeechTags } from "./tags.js";

describe("stripSpeechTags", () => {
  it("leaves a line with no tags unchanged", () => {
    expect(stripSpeechTags("Tough break, Max.")).toBe("Tough break, Max.");
  });

  it("removes tags mid-line and at both ends", () => {
    expect(stripSpeechTags("[sigh] Tough break. [laughter]")).toBe("Tough break.");
    expect(stripSpeechTags("I [surprise-oh] can't believe it")).toBe("I can't believe it");
  });

  it("removes every tag when several are adjacent", () => {
    expect(stripSpeechTags("A [sigh][laughter] B")).toBe("A B");
  });

  it("collapses the whitespace tags leave behind and trims the ends", () => {
    expect(stripSpeechTags("  one   [sigh]   two  ")).toBe("one two");
    expect(stripSpeechTags("one\n[sigh]\ttwo")).toBe("one two");
  });

  it("returns an empty string for text that is only tags and whitespace", () => {
    expect(stripSpeechTags("[sigh] [laughter]")).toBe("");
    expect(stripSpeechTags("   ")).toBe("");
  });
});
