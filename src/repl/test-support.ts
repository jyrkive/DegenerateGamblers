import type { RoundRecord } from "../agent/stats.js";
import type { LogEntry, Observation } from "../protocol/index.js";
import { DEFAULT_ENV_MAX_ENTRY_BYTES, DEFAULT_ENV_MAX_TOTAL_BYTES, EnvStore } from "./env-store.js";
import type { MoveRecord } from "./history.js";
import type { CurrentState, HostActResult, MemoryOp, ReplHost, ReplLimits, RunEnd } from "./session.js";

// An in-memory environment store with the default caps, for a session that does not need a file.
export function memoryEnvStore(): EnvStore {
  return EnvStore.open(":memory:", { maxEntryBytes: DEFAULT_ENV_MAX_ENTRY_BYTES, maxTotalBytes: DEFAULT_ENV_MAX_TOTAL_BYTES });
}

// The limits the session tests run under: generous, except where a test lowers one.
export const TEST_LIMITS: ReplLimits = {
  memoryLimitMb: 64,
  scriptCpuMs: 1000,
  scriptWallMs: 10000,
  maxActsPerScript: null,
  maxPickerChain: 10,
  maxOutputChars: 12000,
  maxConsoleEntries: 200,
  sleepMaxMs: 10000,
};

// What a scripted act does: the observation it leaves, the log it gives, or the bridge's refusal.
export interface FakeStep {
  readonly next?: Observation;
  readonly log?: readonly LogEntry[];
  readonly refuse?: { readonly code: string; readonly text: string };
}

// A host with one observation that a test can replace. Every act is recorded. An act with no step changes nothing.
export class FakeHost implements ReplHost {
  readonly acts: string[] = [];
  readonly memoryCalls: { op: MemoryOp; args: readonly unknown[] }[] = [];
  readonly sleeps: number[] = [];
  readonly speaks: { text: string; emotion: string }[] = [];
  speakError: Error | null = null;
  readonly moves: MoveRecord[] = [];
  readonly rounds: RoundRecord[] = [];
  blockedReason: string | null = null;
  end: RunEnd | null = null;
  observation: Observation;
  private readonly steps = new Map<string, FakeStep>();

  constructor(observation: Observation) {
    this.observation = observation;
  }

  step(actionId: string, step: FakeStep): this {
    this.steps.set(actionId, step);
    return this;
  }

  current(): CurrentState {
    return {
      seq: this.observation.seq,
      observation: this.observation,
      moves: this.moves,
      rounds: this.rounds,
      timesTaken: new Map(),
    };
  }

  blocked(): string | null {
    return this.blockedReason;
  }

  runEnd(): RunEnd | null {
    return this.end;
  }

  act(actionId: string): Promise<HostActResult> {
    this.acts.push(actionId);
    const step = this.steps.get(actionId) ?? {};
    if (step.refuse !== undefined) {
      return Promise.resolve({ accepted: false, code: step.refuse.code, text: step.refuse.text });
    }
    const label = this.observation.decision?.actions.find(action => action.id === actionId)?.label ?? actionId;
    if (step.next !== undefined) {
      this.observation = step.next;
    }
    return Promise.resolve({ accepted: true, label, log: step.log ?? [] });
  }

  observe(): Promise<Observation> {
    return Promise.resolve(this.observation);
  }

  sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    return Promise.resolve();
  }

  speak(text: string, emotion: string): Promise<void> {
    this.speaks.push({ text, emotion });
    if (this.speakError !== null) {
      return Promise.reject(this.speakError);
    }
    return Promise.resolve();
  }

  memory(op: MemoryOp, args: readonly unknown[]): unknown {
    this.memoryCalls.push({ op, args });
    return null;
  }
}
