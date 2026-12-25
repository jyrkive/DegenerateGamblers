import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { emotionsSection, MAX_EMOTIONS, MAX_EMOTION_IDS } from "./emotions.js";
import { fillPromptPlaceholders } from "../agent/prompt.js";

const MAX_PROMPT = readFileSync(new URL("../../prompts/max.md", import.meta.url), "utf8");

describe("MAX_EMOTIONS", () => {
  it("has 56 unique emotion ids, sorted by id", () => {
    expect(MAX_EMOTIONS).toHaveLength(56);
    expect(new Set(MAX_EMOTIONS).size).toBe(56);
    expect([...MAX_EMOTIONS]).toEqual([...MAX_EMOTIONS].sort());
    expect(MAX_EMOTION_IDS.size).toBe(56);
    expect(MAX_EMOTION_IDS.has("weary")).toBe(true);
    expect(MAX_EMOTION_IDS.has("not_an_emotion")).toBe(false);
  });

  it("lists the ids as plain bullets in enum order, with no descriptions", () => {
    const lines = emotionsSection().split("\n");
    expect(lines).toHaveLength(56);
    expect(lines[0]).toBe("- `accountant`");
    expect(lines[55]).toBe("- `weary`");
    expect(lines.every((line) => /^- `[a-z_]+`$/.test(line))).toBe(true);
  });
});

describe("prompts/max.md", () => {
  it("has the emotions placeholder and fills it with all 56 ids", () => {
    expect(MAX_PROMPT).toContain("{emotions}");
    const filled = fillPromptPlaceholders(MAX_PROMPT, 2000);
    expect(filled).not.toContain("{emotions}");
    for (const id of MAX_EMOTIONS) {
      expect(filled).toContain(`- \`${id}\``);
    }
  });
});
