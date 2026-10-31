import { describe, expect, it } from "vitest";
import { isRecorded, trackedChoices, trackedDecisionChoices, trackedObservationChoices } from "./choices.js";

describe("trackedChoices", () => {
  it("finds the floors of a land card choice, with their ids and names", () => {
    const choices = trackedChoices({
      actions: [
        { id: "land:0", label: "Go to Lounge" },
        { id: "land:1", label: "Go to Basement" },
      ],
      options: [{ name: "Lounge" }, { name: "Basement" }],
      offers: [
        { kind: "floor", id: "lounge", name: "Lounge" },
        { kind: "floor", id: "basement", name: "Basement" },
      ],
    });
    expect(choices).toEqual([
      { kind: "floor", actionId: "land:0", id: "lounge", name: "Lounge" },
      { kind: "floor", actionId: "land:1", id: "basement", name: "Basement" },
    ]);
  });

  it("finds the unique chips of a relic reward and the charms of a charm reward", () => {
    const chips = trackedChoices({
      actions: [{ id: "relic:0", label: "Take Blue Chip" }],
      options: [{ name: "Blue Chip" }],
      offers: [{ kind: "chip", id: "005", name: "Blue Chip" }],
    });
    expect(chips?.[0]).toMatchObject({ kind: "chip", id: "005", name: "Blue Chip" });

    const charms = trackedChoices({
      actions: [
        { id: "charm:0", label: "Take Dream Catcher" },
        { id: "charm:1", label: "Take 7" },
      ],
      options: [{ name: "Dream Catcher" }, { name: "7" }],
      offers: [
        { kind: "charm", id: "4", name: "Dream Catcher" },
        { kind: "charm", id: "26", name: "7" },
      ],
    });
    expect(charms?.map((choice) => choice.id)).toEqual(["4", "26"]);
  });

  it("leaves out the actions of the screen that are not a tracked choice, such as a reroll or a skip", () => {
    const choices = trackedChoices({
      actions: [
        { id: "relic:0", label: "Take Blue Chip" },
        { id: "reroll", label: "Reroll the relics for 100 chips" },
      ],
      options: [{ name: "Blue Chip" }],
      offers: [{ kind: "chip", id: "005", name: "Blue Chip" }],
    });
    expect(choices?.map((choice) => choice.actionId)).toEqual(["relic:0"]);
  });

  it("gives up when the offers do not line up with the actions, so no id lands on the wrong option", () => {
    expect(
      trackedChoices({
        actions: [
          { id: "relic:0", label: "Take Blue Chip" },
          { id: "relic:1", label: "Take Chipmunk" },
        ],
        options: [{ name: "Blue Chip" }, { name: "Chipmunk" }],
        offers: [{ kind: "chip", id: "005", name: "Blue Chip" }],
      }),
    ).toBeNull();
  });

  it("gives up when the screen has no offers at all, as the older runs have", () => {
    expect(
      trackedChoices({
        actions: [{ id: "charm:0", label: "Take Dream Catcher" }],
        options: [{ name: "Dream Catcher" }],
      }),
    ).toBeNull();
  });

  it("says nothing about a screen that is not a tracked choice", () => {
    expect(trackedChoices({ actions: [{ id: "hit", label: "Hit" }] })).toBeNull();
    expect(trackedChoices({ actions: [{ id: "reward:0", label: "Take a card" }] })).toBeNull();
    expect(trackedDecisionChoices(null)).toBeNull();
    expect(trackedObservationChoices(undefined)).toBeNull();
  });

  it("falls back to the offer's name when the option has none", () => {
    const choices = trackedChoices({
      actions: [{ id: "charm:0", label: "Take Dream Catcher" }],
      options: [{ hidden: true }],
      offers: [{ kind: "charm", id: "4", name: "Dream Catcher" }],
    });
    expect(choices?.[0]?.name).toBe("Dream Catcher");
  });

  it("leaves out the chip the swap of a charm screen offers, so the charms still line up", () => {
    // The Lucky Charm screen also offers the Unique Chip the swap would give. The chip is not one of the charms, so
    // it is left out of the charm's offers and the three charms keep their ids.
    const choices = trackedChoices({
      actions: [
        { id: "charm:0", label: "Take Maneki-neko" },
        { id: "charm:1", label: "Take Fortune Cookie" },
        { id: "charm:2", label: "Take Pet Rock" },
        { id: "swap_chip", label: "Swap your unique chip for 500 chips" },
      ],
      options: [{ name: "Maneki-neko" }, { name: "Fortune Cookie" }, { name: "Pet Rock" }],
      offers: [
        { kind: "charm", id: "36", name: "Maneki-neko" },
        { kind: "charm", id: "9", name: "Fortune Cookie" },
        { kind: "charm", id: "3", name: "Pet Rock" },
        { kind: "chip", id: "005", name: "Blue Chip" },
      ],
    });
    expect(choices?.map((choice) => choice.id)).toEqual(["36", "9", "3"]);
    expect(choices?.map((choice) => choice.name)).toEqual(["Maneki-neko", "Fortune Cookie", "Pet Rock"]);
  });
});

describe("trackedChoices: the Secret Passage", () => {
  // The Secret Passage on the VIP Area: Split takes the Casino, and Stay keeps the VIP Area.
  const passage = {
    actions: [
      { id: "event:1", label: "Split" },
      { id: "event:2", label: "Stay the Course" },
    ],
    options: [{ name: "Split" }, { name: "Stay the Course" }],
    offers: [
      { kind: "floor", id: "underground_casino", name: "Casino" },
      { kind: "floor", id: "vip_area", name: "VIP Area" },
    ],
    floor: "vip_area",
  };

  it("names its two floors from the offers: Split the other floor, Stay the current one", () => {
    expect(trackedChoices(passage)).toEqual([
      { kind: "floor", actionId: "event:1", id: "underground_casino", name: "Casino" },
      { kind: "floor", actionId: "event:2", id: "vip_area", name: "VIP Area", record: false },
    ]);
  });

  it("records Split and not Stay", () => {
    const choices = trackedChoices(passage) ?? [];
    expect(choices.map((choice) => isRecorded(choice))).toEqual([true, false]);
  });

  it("tracks Stay alone when Split is locked under a fixed path", () => {
    expect(
      trackedChoices({
        actions: [{ id: "event:2", label: "Stay the Course" }],
        options: [{ name: "Stay the Course" }],
        offers: [{ kind: "floor", id: "vip_area", name: "VIP Area" }],
        floor: "vip_area",
      }),
    ).toEqual([{ kind: "floor", actionId: "event:2", id: "vip_area", name: "VIP Area", record: false }]);
  });

  it("gives up when the current floor is unknown or is not one of the offers, so no Stay is guessed", () => {
    expect(trackedChoices({ ...passage, floor: undefined })).toBeNull();
    expect(trackedChoices({ ...passage, floor: "lounge" })).toBeNull();
  });

  it("gives up when the floor offers do not line up with the event actions", () => {
    expect(
      trackedChoices({
        ...passage,
        offers: [{ kind: "floor", id: "vip_area", name: "VIP Area" }],
      }),
    ).toBeNull();
  });

  it("leaves a plain event screen untracked, because it offers no floor", () => {
    expect(
      trackedChoices({
        actions: [
          { id: "event:1", label: "Take the cash" },
          { id: "event:2", label: "Leave it" },
        ],
        options: [{ name: "Take the cash" }, { name: "Leave it" }],
        floor: "vip_area",
      }),
    ).toBeNull();
  });
});
