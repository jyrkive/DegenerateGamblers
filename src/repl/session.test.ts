import { afterEach, describe, expect, it } from "vitest";
import { cardView, encounterState, makeObservation, runState, sideState } from "../agent/test-support.js";
import type { Observation } from "../protocol/index.js";
import type { EnvStore } from "./env-store.js";
import { ReplSession, type ScriptResult } from "./session.js";
import { FakeHost, memoryEnvStore, TEST_LIMITS } from "./test-support.js";

// A player's turn with a hand of one card, and the given actions offered.
function encounter(seq: number, actionIds: string[]): Observation {
  return makeObservation(seq, actionIds, {
    encounter: encounterState({ player: sideState({ hand: [cardView("010")] }) }),
  });
}

// A picker with a back action and two options.
function picker(seq: number): Observation {
  return makeObservation(seq, ["back", "choose:0", "choose:1"], {
    phase: "encounter_choice",
    decision: {
      phase: "encounter_choice",
      prompt: "Pick one",
      actions: [
        { id: "back", label: "Back" },
        { id: "choose:0", label: "Keep A" },
        { id: "choose:1", label: "Keep B" },
      ],
      options: [
        { name: "A", text: "first" },
        { name: "B", text: "second" },
      ],
    },
  });
}

// The picker, with optionActions: the id that picks each option, or null for one no action picks now.
function pickerWithOptionActions(seq: number, optionActions: (string | null)[]): Observation {
  const observation = picker(seq);
  const decision = observation.decision;
  return decision === null ? observation : { ...observation, decision: { ...decision, optionActions } };
}

// An encounter on floor 1 with the foe at the given HP, for the tests of an act that may end the encounter.
function duel(seq: number, actionIds: string[], foeHp = 20): Observation {
  return makeObservation(seq, actionIds, {
    run: runState("1", 1),
    encounter: encounterState({ player: sideState({ hand: [cardView("010")] }), opponentSide: sideState({ hp: foeHp }) }),
  });
}

// The picker of that encounter, with the foe at the given HP.
function duelPicker(seq: number, foeHp: number): Observation {
  return { ...picker(seq), run: runState("1", 1), encounter: encounterState({ opponentSide: sideState({ hp: foeHp }) }) };
}

const sessions: ReplSession[] = [];
const stores: EnvStore[] = [];

function sessionFor(host: FakeHost, limits: Partial<typeof TEST_LIMITS> = {}): ReplSession {
  const store = memoryEnvStore();
  stores.push(store);
  const session = new ReplSession(host, { ...TEST_LIMITS, ...limits }, { store, runId: "test-run" });
  sessions.push(session);
  return session;
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.dispose();
  }
  for (const store of stores.splice(0)) {
    store.close();
  }
});

async function run(host: FakeHost, code: string, limits: Partial<typeof TEST_LIMITS> = {}): Promise<ScriptResult> {
  return sessionFor(host, limits).runScript(code);
}

describe("ReplSession acts", () => {
  it("performs an offered action and writes its act line", async () => {
    const host = new FakeHost(encounter(1, ["hit", "stand"]));
    const result = await run(host, "await hit();");
    expect(result.outcome).toBe("ok");
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).toBe("> hit: label hit");
    expect(result.acts).toEqual([{ seq: 1, actionId: "hit", accepted: true }]);
  });

  it("throws ActionUnavailable for an action that is not offered, with the offered ids", async () => {
    const host = new FakeHost(encounter(1, ["hit", "stand"]));
    const result = await run(host, "try { await buy(); } catch (error) { console.log(error.name + ': ' + error.message); }");
    expect(host.acts).toEqual([]);
    expect(result.output).toBe("ActionUnavailable: not offered now; offered: hit, stand");
  });

  it("gives the count of options and the offered ids for a position past the options", async () => {
    const host = new FakeHost(pickerWithOptionActions(1, ["choose:0", "choose:1"]));
    const result = await run(host, "try { await choose(2); } catch (error) { console.log(error.name + ': ' + error.message); }");
    expect(host.acts).toEqual([]);
    expect(result.output).toBe("RangeError: choose has no option at position 2 (there are 2 options, counted from 0); offered: back, choose:0, choose:1");
  });

  it("gives the offered ids for an option whose optionActions entry is null", async () => {
    const host = new FakeHost(pickerWithOptionActions(1, [null, "choose:1"]));
    const result = await run(host, "try { await choose(0); } catch (error) { console.log(error.name + ': ' + error.message); }");
    expect(host.acts).toEqual([]);
    expect(result.output).toBe("ActionUnavailable: the option at position 0 cannot be picked now; offered: back, choose:0, choose:1");
  });

  it("gives the refusal's code and text as an ActionUnavailable", async () => {
    const host = new FakeHost(encounter(1, ["hit"])).step("hit", { refuse: { code: "illegal_action", text: "no" } });
    const result = await run(host, "try { await hit(); } catch (error) { console.log(error.message); }");
    expect(result.output).toBe("refused (illegal_action): no");
    expect(result.acts).toEqual([{ seq: 1, actionId: "hit", accepted: false }]);
  });

  it("plays a hand card with play() and sends its index", async () => {
    const host = new FakeHost(encounter(1, ["play_hand:0"]));
    const result = await run(host, "await hand[0].play();");
    expect(result.outcome).toBe("ok");
    expect(host.acts).toEqual(["play_hand:0"]);
  });

  it("throws StaleState for an object from an earlier state", async () => {
    const host = new FakeHost(encounter(1, ["stand", "play_hand:0"])).step("stand", { next: encounter(2, ["play_hand:0"]) });
    const result = await run(host, "const card = hand[0]; await stand(); try { await card.play(); } catch (error) { console.log(error.name); }");
    expect(result.output).toContain("StaleState");
    expect(host.acts).toEqual(["stand"]);
  });

  it("refuses a copy of an object from the globals", async () => {
    const host = new FakeHost(picker(1));
    const result = await run(host, "try { await choose({ ...options[0] }); } catch (error) { console.log(error.message); }");
    expect(result.output).toBe("pass an object from the globals or an index");
    expect(host.acts).toEqual([]);
  });

  it("takes an object from the options as its position", async () => {
    const host = new FakeHost(picker(1)).step("choose:1", { next: encounter(2, ["hit"]) });
    await run(host, "await choose(options[1]);");
    expect(host.acts).toEqual(["choose:1"]);
  });

  it("refuses a second act while one is running", async () => {
    const host = new FakeHost(encounter(1, ["hit", "stand"]));
    const result = await run(host, "const first = hit(); const second = stand().catch(error => console.log(error.message)); await first; await second;");
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).toContain("an action is already running; await it");
  });

  it("throws RunOver after the run is over", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    host.end = { kind: "over", outcome: "won" };
    const result = await run(host, "try { await hit(); } catch (error) { console.log(error instanceof RunOver, error.name); }");
    expect(host.acts).toEqual([]);
    expect(result.output).toBe("true RunOver");
  });

  it("throws ActionUnavailable with the blocked reason", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    host.blockedReason = "the harness chooses the deck";
    const result = await run(host, "try { await hit(); } catch (error) { console.log(error.message); }");
    expect(result.output).toBe("the harness chooses the deck");
  });

  it("gives each act entry the seq of the decision it acted on", async () => {
    const host = new FakeHost(encounter(1, ["hit"])).step("hit", { next: encounter(2, ["stand"]) });
    const result = await run(host, "await hit(); await stand();");
    expect(result.entries).toMatchObject([
      { kind: "act", seq: 1, actionId: "hit" },
      { kind: "act", seq: 2, actionId: "stand" },
    ]);
  });

  it("stops after maxActsPerScript acts", async () => {
    const host = new FakeHost(encounter(1, ["hit", "stand"])).step("hit", { next: encounter(2, ["stand"]) });
    const result = await run(host, "await hit(); try { await stand(); } catch (error) { console.log(error.name); }", { maxActsPerScript: 1 });
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).toContain("ActionUnavailable");
  });
});

describe("ReplSession pickers", () => {
  it("answers a picker with on_choice, and gives the picked option's position", async () => {
    const host = new FakeHost(encounter(1, ["hit"]))
      .step("hit", { next: picker(2) })
      .step("choose:0", { next: encounter(3, ["hit"]) });
    const result = await run(host, "await hit(c => c.options[0]);");
    expect(host.acts).toEqual(["hit", "choose:0"]);
    expect(result.output).toBe("> hit: label hit\n> choose:0 (on_choice): Keep A");
  });

  it("goes back when on_choice returns null", async () => {
    const host = new FakeHost(encounter(1, ["hit"]))
      .step("hit", { next: picker(2) })
      .step("back", { next: encounter(3, ["hit"]) });
    await run(host, "await hit(() => null);");
    expect(host.acts).toEqual(["hit", "back"]);
  });

  it("leaves the picker open when on_choice returns undefined", async () => {
    const host = new FakeHost(encounter(1, ["hit"])).step("hit", { next: picker(2) });
    const result = await run(host, "await hit(() => undefined);");
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).toBe("> hit: label hit");
  });

  it("gives a pick from on_choice the seq of the picker it answered", async () => {
    const host = new FakeHost(encounter(1, ["hit"]))
      .step("hit", { next: picker(2) })
      .step("choose:0", { next: encounter(3, ["hit"]) });
    const result = await run(host, "await hit(c => c.options[0]);");
    expect(result.entries).toMatchObject([
      { kind: "act", seq: 1, actionId: "hit" },
      { kind: "pick", seq: 2, index: 0, label: "Keep A" },
    ]);
  });

  it("stops the chain at maxPickerChain and leaves the picker open with a notice", async () => {
    const host = new FakeHost(encounter(1, ["hit"]))
      .step("hit", { next: picker(2) })
      .step("choose:0", { next: picker(3) });
    const result = await run(host, "await hit(c => c.options[0]);", { maxPickerChain: 1 });
    expect(host.acts).toEqual(["hit", "choose:0"]);
    expect(result.output).toContain("on_choice stopped after 1 picks; the picker is still open");
  });
});

describe("ReplSession on_choice after an encounter ends", () => {
  const notice = "on_choice not called: the encounter ended; the picker is still open";

  it("does not call on_choice when the foe is at 0 HP, and leaves the picker open with a notice", async () => {
    const host = new FakeHost(duel(1, ["hit"])).step("hit", { next: duelPicker(2, 0) });
    const result = await run(host, 'await hit(() => { console.log("CALLED"); return null; });');
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).not.toContain("CALLED");
    expect(result.output).toContain(notice);
  });

  it("leaves the picker open with no notice when the action had no callback", async () => {
    const host = new FakeHost(duel(1, ["hit"])).step("hit", { next: duelPicker(2, 0) });
    const result = await run(host, "await hit();");
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).toBe("> hit: label hit");
  });

  it("does not call on_choice when the player is at 0 HP", async () => {
    const host = new FakeHost(duel(1, ["hit"])).step("hit", { next: { ...duelPicker(2, 20), encounter: encounterState({ player: sideState({ hp: 0 }) }) } });
    const result = await run(host, 'await hit(() => { console.log("CALLED"); return null; });');
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).not.toContain("CALLED");
    expect(result.output).toContain(notice);
  });

  it("does not call on_choice when the encounter key changes", async () => {
    const host = new FakeHost(duel(1, ["hit"])).step("hit", { next: { ...duelPicker(2, 20), run: runState("1", 2) } });
    const result = await run(host, 'await hit(() => { console.log("CALLED"); return null; });');
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).not.toContain("CALLED");
  });

  it("does not call on_choice when the act moves the phase to reward", async () => {
    const host = new FakeHost(duel(1, ["hit"])).step("hit", { next: duelPicker(2, 20), log: [{ kind: "phase", from: "encounter", to: "reward" }] });
    const result = await run(host, 'await hit(() => { console.log("CALLED"); return null; });');
    expect(host.acts).toEqual(["hit"]);
    expect(result.output).not.toContain("CALLED");
    expect(result.output).toContain(notice);
  });

  it("calls on_choice for a round-end picker within the encounter", async () => {
    const host = new FakeHost(duel(1, ["hit"]))
      .step("hit", { next: duelPicker(2, 20), log: [{ kind: "phase", from: "encounter", to: "encounter_choice" }] })
      .step("choose:0", { next: duel(3, ["hit"]) });
    await run(host, "await hit(c => c.options[0]);");
    expect(host.acts).toEqual(["hit", "choose:0"]);
  });

  it("calls on_choice for an action outside an encounter, even when its log moves the phase", async () => {
    const host = new FakeHost(encounter(1, ["hit"]))
      .step("hit", { next: picker(2), log: [{ kind: "phase", from: "encounter", to: "reward" }] })
      .step("choose:0", { next: encounter(3, ["hit"]) });
    await run(host, "await hit(c => c.options[0]);");
    expect(host.acts).toEqual(["hit", "choose:0"]);
  });

  it("stops the chain when an on_choice pick ends the encounter, with a notice", async () => {
    const host = new FakeHost(duel(1, ["hit"]))
      .step("hit", { next: duelPicker(2, 20) })
      .step("choose:0", { next: duelPicker(3, 0) });
    const result = await run(host, 'await hit(c => { console.log("PICK"); return c.options[0]; });');
    expect(host.acts).toEqual(["hit", "choose:0"]);
    expect(result.output.split("PICK")).toHaveLength(2);
    expect(result.output).toContain(notice);
  });
});

describe("ReplSession scripts", () => {
  it("reports a compile error without running the script", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, 'import x from "y";\nawait hit();');
    expect(result.outcome).toBe("compile_error");
    expect(result.entries[0]).toMatchObject({ kind: "compile_error" });
    expect(host.acts).toEqual([]);
  });

  it("refuses a top-level name that a game global owns", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, "const hand = 1;");
    expect(result.outcome).toBe("compile_error");
    expect(result.output).toContain("hand");
  });

  it("kills a CPU loop and reports the limit", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, "while (true) {}", { scriptCpuMs: 300 });
    expect(result.outcome).toBe("killed");
    expect(result.killReason).toBe("cpu");
    expect(result.output).toBe("script killed: CPU limit 300 ms; its changes were lost");
  });

  it("gives a guest error with its name and message, and leaves the prelude out of the stack", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, "throw new RangeError('boom');");
    expect(result.outcome).toBe("error");
    expect(result.output.split("\n")[0]).toBe("RangeError: boom");
    expect(result.output).not.toContain("dnd-prelude");
  });

  it("formats console lines as text, objects and arrays", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, 'console.log({ a: 1 }, "x", [1, 2]);');
    expect(result.output).toBe("{a: 1} x [1, 2]");
  });

  it("keeps the state globals read-only and the action functions too", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, "try { hit = 1; } catch (error) { console.log(error.name); } try { hand = 1; } catch (error) { console.log(error.name); }");
    expect(result.output).toBe("TypeError\nTypeError");
  });

  it("serves the moves and the rounds from the host", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    host.moves.push({ seq: 1, phase: "encounter", actionId: "hit", label: "Hit", log: [] });
    const result = await run(host, "if (moves.length !== 1 || moves[0].action_id !== 'hit') throw new Error('bad moves'); if (rounds.length !== 0) throw new Error('bad rounds');");
    expect(result.outcome).toBe("ok");
  });

  it("caps sleep at sleepMaxMs", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    await run(host, "await sleep(1000000);", { sleepMaxMs: 10 });
    expect(host.sleeps).toEqual([10]);
  });

  it("passes a speak line to the host and writes a speak line", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, 'await speak("[sigh] tough break", "weary");');
    expect(result.outcome).toBe("ok");
    expect(host.speaks).toEqual([{ text: "[sigh] tough break", emotion: "weary" }]);
    expect(result.output).toBe("speak (weary): [sigh] tough break");
    expect(result.entries).toEqual([{ kind: "speak", text: "speak (weary): [sigh] tough break" }]);
  });

  it("passes empty strings to speak for non-string arguments", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    await run(host, "await speak(5, null);");
    expect(host.speaks).toEqual([{ text: "", emotion: "" }]);
  });

  it("turns a speak host failure into a script error with no speak entry", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    host.speakError = new RangeError("unknown emotion");
    const result = await run(host, 'await speak("hi", "nope");');
    expect(result.outcome).toBe("error");
    expect(result.output).toContain("RangeError: unknown emotion");
    expect(result.entries.some((entry) => entry.kind === "speak")).toBe(false);
  });

  it("passes memory ops to the host and writes a memory line", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, 'memory.save("foes/bard", "Bard", "text");');
    expect(host.memoryCalls).toEqual([{ op: "save", args: ["foes/bard", "Bard", "text", []] }]);
    expect(result.output).toBe("memory: save foes/bard");
  });

  it("passes a link to the host as its path and target", async () => {
    const host = new FakeHost(encounter(1, ["hit"]));
    const result = await run(host, 'memory.link("shops/slot_machine", "events/slot_machine");');
    expect(host.memoryCalls).toEqual([{ op: "link", args: ["shops/slot_machine", "events/slot_machine"] }]);
    expect(result.output).toBe("memory: link shops/slot_machine");
  });

  it("gives one state object for one seq and a new one after an act", async () => {
    const host = new FakeHost(encounter(1, ["hit"])).step("hit", { next: encounter(2, ["hit"]) });
    const result = await run(host, "const first = hand; if (first !== hand) throw new Error('changed'); await hit(); if (first === hand) throw new Error('same');");
    expect(result.outcome).toBe("ok");
  });
});
