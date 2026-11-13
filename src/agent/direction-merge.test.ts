import { describe, expect, it } from "vitest";
import { mergeDirection } from "./direction-merge.js";

describe("mergeDirection", () => {
  it("adds the items to the end of a bullet list, in its indent and bullet", () => {
    expect(mergeDirection("Intro.\n\n- a\n- b\n\nOutro.", ["x", "y"])).toBe("Intro.\n\n- a\n- b\n- x\n- y\n\nOutro.");
    expect(mergeDirection("* a\n* b", ["x"])).toBe("* a\n* b\n* x");
    expect(mergeDirection("Intro:\n  + a\n  + b\nOutro.", ["x"])).toBe("Intro:\n  + a\n  + b\n  + x\nOutro.");
  });

  it("continues an ordered list's numbering with its delimiter", () => {
    expect(mergeDirection("Do this:\n1. a\n2. b\n\nThen play.", ["x", "y"])).toBe(
      "Do this:\n1. a\n2. b\n3. x\n4. y\n\nThen play.",
    );
    expect(mergeDirection("1) a\n2) b", ["x"])).toBe("1) a\n2) b\n3) x");
    expect(mergeDirection("9. a\n10. b", ["x"])).toBe("9. a\n10. b\n11. x");
  });

  it("numbers on from the last top-level number, not the count", () => {
    expect(mergeDirection("3. a\n4. b", ["x"])).toBe("3. a\n4. b\n5. x");
  });

  it("uses the list with the most items, and the first one on a tie", () => {
    const longest = "- a\n- b\n\nBetween.\n\n1. c\n2. d\n3. e\n\nEnd.\n\n- f\n- g";
    expect(mergeDirection(longest, ["x"])).toBe("- a\n- b\n\nBetween.\n\n1. c\n2. d\n3. e\n4. x\n\nEnd.\n\n- f\n- g");
    const tie = "- a\n- b\n\nBetween.\n\n- c\n- d";
    expect(mergeDirection(tie, ["x"])).toBe("- a\n- b\n- x\n\nBetween.\n\n- c\n- d");
  });

  it("treats a different bullet or an ordered list as another list", () => {
    expect(mergeDirection("- a\n- b\n* c\n* d\n* e", ["x"])).toBe("- a\n- b\n* c\n* d\n* e\n* x");
    expect(mergeDirection("1. a\n2. b\n1) c\n2) d\n3) e", ["x"])).toBe("1. a\n2. b\n1) c\n2) d\n3) e\n4) x");
    expect(mergeDirection("- a\n1. b\n2. c", ["x"])).toBe("- a\n1. b\n2. c\n3. x");
  });

  it("keeps nested lists and continuation lines inside their block", () => {
    const text = "- a\n  - a1\n  - a2\n  - a3\n- b\n  continues here\n  - b1\n\nEnd.";
    expect(mergeDirection(text, ["x"])).toBe("- a\n  - a1\n  - a2\n  - a3\n- b\n  continues here\n  - b1\n- x\n\nEnd.");
  });

  it("does not count nested items when it picks the longest list", () => {
    const text = "- a\n  - a1\n  - a2\n  - a3\n- b\n\nBetween.\n\n1. c\n2. d\n3. e";
    expect(mergeDirection(text, ["x"])).toBe("- a\n  - a1\n  - a2\n  - a3\n- b\n\nBetween.\n\n1. c\n2. d\n3. e\n4. x");
  });

  it("keeps blank lines between the items of a loose list inside the block", () => {
    expect(mergeDirection("- a\n\n- b\n\nEnd.", ["x"])).toBe("- a\n\n- b\n- x\n\nEnd.");
  });

  it("ends a list at a line that is not indented", () => {
    expect(mergeDirection("- a\n- b\nplain\n- c", ["x"])).toBe("- a\n- b\n- x\nplain\n- c");
  });

  it("ignores a list inside a code fence", () => {
    const text = "```\n- a\n- b\n- c\n```\n\n- real";
    expect(mergeDirection(text, ["x"])).toBe("```\n- a\n- b\n- c\n```\n\n- real\n- x");
    const tildes = "~~~text\n1. a\n2. b\n3. c\n~~~\n\n- real";
    expect(mergeDirection(tildes, ["x"])).toBe("~~~text\n1. a\n2. b\n3. c\n~~~\n\n- real\n- x");
  });

  it("closes a fence only with the same character, at least as many times", () => {
    const text = "````\n- a\n```\n- b\n- c\n~~~~\n- d\n````\n\n- real";
    expect(mergeDirection(text, ["x"])).toBe("````\n- a\n```\n- b\n- c\n~~~~\n- d\n````\n\n- real\n- x");
  });

  it("keeps a fence inside a list item with the item", () => {
    const text = "- a\n  ```\n  - fake\n  ```\n- b\n\nEnd.";
    expect(mergeDirection(text, ["x"])).toBe("- a\n  ```\n  - fake\n  ```\n- b\n- x\n\nEnd.");
  });

  it("adds bullets at the end when the direction has no list", () => {
    expect(mergeDirection("Just prose.\n", ["x", "y"])).toBe("Just prose.\n\n- x\n- y");
    expect(mergeDirection("Just prose.", ["x"])).toBe("Just prose.\n\n- x");
  });

  it("does not take a rule for a list", () => {
    expect(mergeDirection("Above.\n\n* * *\n\nBelow.", ["x"])).toBe("Above.\n\n* * *\n\nBelow.\n\n- x");
  });

  it("returns the direction unchanged when there are no items", () => {
    expect(mergeDirection("- a\n- b\n", [])).toBe("- a\n- b\n");
    expect(mergeDirection("- a\n- b\n", ["", "  ", "\n", "-", "1. "])).toBe("- a\n- b\n");
    expect(mergeDirection(null, [])).toBeNull();
    expect(mergeDirection(null, ["  ", "*"])).toBeNull();
  });

  it("gives the items as bullets when there is no direction", () => {
    expect(mergeDirection(null, ["x", "y"])).toBe("- x\n- y");
    expect(mergeDirection("  \n", ["x"])).toBe("- x");
  });

  it("strips a list marker the model added", () => {
    expect(mergeDirection(null, ["- a", "* b", "+ c", "1. d", "2) e", "  - f  "])).toBe("- a\n- b\n- c\n- d\n- e\n- f");
    expect(mergeDirection("1. a", ["- x", "2. y"])).toBe("1. a\n2. x\n3. y");
    expect(mergeDirection(null, ["-5 HP is too low", "**Bold** note"])).toBe("- -5 HP is too low\n- **Bold** note");
  });

  it("indents the continuation lines of a multi-line item under its marker", () => {
    expect(mergeDirection(null, ["first\nsecond", "third"])).toBe("- first\n  second\n- third");
    expect(mergeDirection("1. a", ["first\nsecond\n\nthird"])).toBe("1. a\n2. first\n   second\n\n   third");
    expect(mergeDirection("Intro:\n  - a", ["first\nsecond"])).toBe("Intro:\n  - a\n  - first\n    second");
    expect(mergeDirection("9. a", ["first\nsecond"])).toBe("9. a\n10. first\n    second");
  });

  it("takes the indentation a model gave a continuation line away first", () => {
    expect(mergeDirection(null, ["- first\n  second\n  - nested"])).toBe("- first\n  second\n  - nested");
  });

  it("keeps the trailing newline where it was", () => {
    expect(mergeDirection("- a\n- b\n", ["x"])).toBe("- a\n- b\n- x\n");
    expect(mergeDirection("- a\n- b\n\n\n", ["x"])).toBe("- a\n- b\n- x\n\n\n");
    expect(mergeDirection("- a\n- b\nEnd.\n", ["x"])).toBe("- a\n- b\n- x\nEnd.\n");
  });

  it("keeps CRLF line endings on the inserted lines", () => {
    expect(mergeDirection("Intro.\r\n- a\r\n- b\r\n", ["x", "y\nz"])).toBe("Intro.\r\n- a\r\n- b\r\n- x\r\n- y\r\n  z\r\n");
  });
});
