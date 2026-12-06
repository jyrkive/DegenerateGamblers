import { describe, expect, it } from "vitest";
import { LogStore } from "../logs/store.js";
import { checkSplitOptions, resolveContinuation, splitRecordSchema, type SplitOptions } from "./split.js";

const START = new Date("2026-10-01T10:00:00Z");
const RECORD = { kind: "split", summary: "the summary", direction: "go left", lastScriptOutput: "out", summaries: 2 };

function openStore(): LogStore {
  return LogStore.open(":memory:", []);
}

function splitOptions(overrides: Partial<SplitOptions> = {}): SplitOptions {
  return { splitEnabled: true, runs: 1, maxDecisions: undefined, continueRun: undefined, ...overrides };
}

// An agent run that stopped at a split on the given profile, with its handoff record.
function storeSplitRun(store: LogStore, id: string, profile: string, startedAt: Date = START): void {
  store.createRun({ id, kind: "agent", startedAt, model: "m", framesDir: null });
  store.writeConfig(id, { config: { profile } });
  store.appendRecord(id, RECORD);
  store.endRun(id, startedAt, "split");
}

describe("checkSplitOptions", () => {
  it("accepts the options of a plain run, a new split run and a continuation", () => {
    expect(() => {
      checkSplitOptions(splitOptions({ splitEnabled: false, runs: 3, maxDecisions: 5 }));
    }).not.toThrow();
    expect(() => {
      checkSplitOptions(splitOptions());
    }).not.toThrow();
    expect(() => {
      checkSplitOptions(splitOptions({ continueRun: null }));
    }).not.toThrow();
    expect(() => {
      checkSplitOptions(splitOptions({ continueRun: "run-a" }));
    }).not.toThrow();
  });

  it("refuses --continue when the split is not enabled", () => {
    expect(() => {
      checkSplitOptions(splitOptions({ splitEnabled: false, continueRun: null }));
    }).toThrow("--continue needs split.enabled to be true");
  });

  it("refuses --max-decisions with a split run", () => {
    expect(() => {
      checkSplitOptions(splitOptions({ maxDecisions: 10 }));
    }).toThrow("--max-decisions cannot be used with split runs");
  });

  it("refuses more than one run with a split run", () => {
    expect(() => {
      checkSplitOptions(splitOptions({ runs: 2 }));
    }).toThrow("--runs must be 1 with split runs");
  });
});

describe("resolveContinuation", () => {
  it("returns the newest open split run when no run id is given", () => {
    const store = openStore();
    storeSplitRun(store, "old", "p", new Date("2026-10-01T00:00:00Z"));
    storeSplitRun(store, "new", "p", new Date("2026-10-02T00:00:00Z"));
    expect(resolveContinuation(store, null, "p")).toEqual({ runId: "new", record: RECORD });
    store.close();
  });

  it("returns the named split run", () => {
    const store = openStore();
    storeSplitRun(store, "old", "p", new Date("2026-10-01T00:00:00Z"));
    storeSplitRun(store, "new", "p", new Date("2026-10-02T00:00:00Z"));
    expect(resolveContinuation(store, "old", "p")).toEqual({ runId: "old", record: RECORD });
    store.close();
  });

  it("throws when there is no open split run to continue", () => {
    const store = openStore();
    expect(() => resolveContinuation(store, null, "p")).toThrow("there is no open split run to continue");
    store.close();
  });

  it("throws for a run that is not in the log database", () => {
    const store = openStore();
    expect(() => resolveContinuation(store, "missing", "p")).toThrow("run missing is not in the log database");
    store.close();
  });

  it("throws for a run that is not an agent run", () => {
    const store = openStore();
    store.createRun({ id: "smoke-1", kind: "smoke", startedAt: START, model: null, framesDir: null });
    store.appendRecord("smoke-1", RECORD);
    store.endRun("smoke-1", START, "split");
    expect(() => resolveContinuation(store, "smoke-1", "p")).toThrow("run smoke-1 is not an agent run");
    store.close();
  });

  it("throws for a run that did not stop at a split", () => {
    const store = openStore();
    store.createRun({ id: "won", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.endRun("won", START, "run_won");
    expect(() => resolveContinuation(store, "won", "p")).toThrow("run won did not stop at a split (its outcome is run_won)");
    store.close();
  });

  it("throws for a split run that a run has already continued", () => {
    const store = openStore();
    storeSplitRun(store, "first", "p");
    store.createRun({ id: "second", kind: "agent", startedAt: START, model: null, framesDir: null, continues: "first" });
    expect(() => resolveContinuation(store, "first", "p")).toThrow("run first was already continued");
    store.close();
  });

  it("throws for a split run played on another profile, and names the profile to use", () => {
    const store = openStore();
    storeSplitRun(store, "first", "other");
    expect(() => resolveContinuation(store, "first", "mine")).toThrow(
      "run first was played on profile other, not mine; continue it with --profile other",
    );
    store.close();
  });

  it("throws for a split run with no handoff record", () => {
    const store = openStore();
    store.createRun({ id: "bare", kind: "agent", startedAt: START, model: null, framesDir: null });
    store.endRun("bare", START, "split");
    expect(() => resolveContinuation(store, "bare", "p")).toThrow("run bare has no valid split record");
    store.close();
  });
});

describe("splitRecordSchema", () => {
  it("accepts a handoff record with its optional parts null", () => {
    expect(splitRecordSchema.safeParse({ ...RECORD, direction: null, lastScriptOutput: null }).success).toBe(true);
  });

  it("refuses a record of another kind, a missing summary, a negative count and an extra key", () => {
    expect(splitRecordSchema.safeParse({ ...RECORD, kind: "summary" }).success).toBe(false);
    expect(splitRecordSchema.safeParse({ ...RECORD, summary: undefined }).success).toBe(false);
    expect(splitRecordSchema.safeParse({ ...RECORD, summaries: -1 }).success).toBe(false);
    expect(splitRecordSchema.safeParse({ ...RECORD, extra: true }).success).toBe(false);
  });
});
