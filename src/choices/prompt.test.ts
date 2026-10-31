import { describe, expect, it } from "vitest";
import type { TrackedChoice } from "./choices.js";
import { historyFromRows, type ChoiceHistory, type ChoiceStats } from "./history.js";
import { choiceHistorySection, describe as describeCounts, statsOf } from "./prompt.js";

function choice(kind: TrackedChoice["kind"], name: string, id: string): TrackedChoice {
  return { kind, actionId: `${kind}:0`, id, name };
}

// The history of some choices, as the counts of each.
function history(
  counts: readonly (readonly [string, number, number])[],
  runs = 5,
): ChoiceHistory {
  return historyFromRows(
    counts.map(([name, offered, taken]) => ({
      kind: "charm",
      name,
      id: "",
      offered,
      taken,
    })),
    runs,
  );
}

describe("choiceHistorySection", () => {
  it("says nothing when the screen offers no tracked choice", () => {
    expect(choiceHistorySection({ choices: [], history: history([]), runs: 5 })).toBeNull();
  });

  it("tells the agent how often each choice was taken, and asks it to experiment", () => {
    const section = choiceHistorySection({
      choices: [choice("charm", "Dream Catcher", "4"), choice("charm", "Shooting Star", "41")],
      history: history([["Dream Catcher", 6, 5], ["Shooting Star", 2, 0]]),
      runs: 5,
    });
    expect(section).toContain("## Choice history (Lucky Charm)");
    expect(section).toContain("- Dream Catcher: offered 6 times, taken 5 times");
    expect(section).toContain("- Shooting Star: offered 2 times, never taken");
    expect(section).toContain("Experiment: prefer an option that has been taken rarely, or never.");
  });

  it("says a choice that was never offered has no history", () => {
    const section = choiceHistorySection({
      choices: [choice("charm", "Unseen Charm", "99")],
      history: history([]),
      runs: 5,
    });
    expect(section).toContain("- Unseen Charm: never offered before");
  });

  it("says so when there are no past runs at all", () => {
    const section = choiceHistorySection({
      choices: [choice("charm", "Dream Catcher", "4")],
      history: history([], 0),
      runs: 0,
    });
    expect(section).toContain("No past runs to learn from yet.");
    expect(section).not.toContain("Experiment");
  });

  it("names the kind of choice the screen offers", () => {
    const floors = choiceHistorySection({
      choices: [choice("floor", "Lounge", "lounge")],
      history: history([]),
      runs: 1,
    });
    expect(floors).toContain("## Choice history (Floor)");
    const chips = choiceHistorySection({
      choices: [choice("chip", "Blue Chip", "005")],
      history: history([]),
      runs: 1,
    });
    expect(chips).toContain("## Choice history (Unique Chip)");
  });
});

describe("describeCounts", () => {
  it("counts the times a choice was taken", () => {
    const stats: ChoiceStats = { kind: "charm", name: "x", id: "", offered: 3, taken: 1 };
    expect(describeCounts(stats)).toBe("offered 3 times, taken once");
  });

  it("says a choice never taken was never taken", () => {
    expect(describeCounts({ kind: "charm", name: "x", id: "", offered: 3, taken: 0 })).toBe("offered 3 times, never taken");
  });

  it("says a choice with no history was never offered", () => {
    expect(describeCounts(null)).toBe("never offered before");
  });
});

describe("statsOf", () => {
  it("finds the statistics of a choice by its kind and name", () => {
    const historyOf = history([["Dream Catcher", 6, 5]]);
    const found = statsOf(historyOf, choice("charm", "Dream Catcher", "4"));
    expect(found).toMatchObject({ offered: 6, taken: 5 });
    expect(statsOf(historyOf, choice("charm", "Other", "9"))).toBeNull();
  });
});

describe("choiceHistorySection: the Secret Passage", () => {
  it("shows Stay with its counts beside the floor Split takes, though Stay is not recorded", () => {
    const section = choiceHistorySection({
      choices: [
        choice("floor", "Casino", "underground_casino"),
        { ...choice("floor", "VIP Area", "vip_area"), record: false },
      ],
      history: historyFromRows(
        [
          { kind: "floor", name: "Casino", id: "underground_casino", offered: 2, taken: 2 },
          { kind: "floor", name: "VIP Area", id: "vip_area", offered: 4, taken: 1 },
        ],
        5,
      ),
      runs: 5,
    });
    expect(section).toContain("## Choice history (Floor)");
    expect(section).toContain("- Casino: offered 2 times, taken 2 times");
    expect(section).toContain("- VIP Area: offered 4 times, taken once");
  });
});
