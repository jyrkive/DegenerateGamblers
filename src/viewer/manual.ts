import { BridgeError, type BridgeClient } from "../bridge-client/index.js";
import { refusalText } from "../agent/loop.js";
import { renderLogEntry, resultSection } from "../agent/prompt.js";
import type { ActResult } from "../protocol/messages.js";
import type { Observation } from "../protocol/observation.js";
import type { ViewerEventBody, ViewerSink } from "./events.js";
import type { ViewerHub } from "./hub.js";

// Manual play in the viewer. The launch command's REPL reports the observations it receives and the acts it makes as
// viewer events, in the shapes the agent loop uses, so the page shows them the same way. A manual run has no run folder,
// so nothing is written to disk.

// A sink that stamps each event with the time and publishes it to the hub.
export function hubSink(hub: ViewerHub): ViewerSink {
  return {
    emit: (event: ViewerEventBody) => {
      hub.publish({ ...event, t: Date.now() });
    },
  };
}

// One manual run. Its decision numbers start at 1 and go up by one for each accepted act. An observation of the current
// number replaces that decision's observation on the page.
export class ManualSession {
  private readonly sink: ViewerSink;
  private readonly startedAt = Date.now();
  private seq = 1;
  // The labels of the latest observation's legal actions, by id.
  private readonly labels = new Map<string, string>();
  private finished = false;

  constructor(sink: ViewerSink) {
    this.sink = sink;
  }

  start(): void {
    this.sink.emit({
      type: "run_started",
      runDir: "",
      model: "",
      reasoningEffort: "",
      summarizeAtTokens: 0,
      maxCostUsdPerRun: 0,
      driver: "manual",
    });
  }

  // An observation the REPL received. It is shown under the current decision number.
  observed(observation: Observation): void {
    this.labels.clear();
    for (const action of observation.decision?.actions ?? []) {
      this.labels.set(action.id, action.label);
    }
    this.sink.emit({ type: "observation", seq: this.seq, observation, frame: null });
  }

  // Performs the act and reports it the way the agent loop does: the answer first, then the result. A refusal is
  // reported and then thrown again, as the REPL shows it. An accepted act moves to the next decision number.
  async act(bridge: Pick<BridgeClient, "act">, actionId: string): Promise<ActResult> {
    const seq = this.seq;
    const label = this.labels.get(actionId) ?? actionId;
    this.sink.emit({ type: "answer", seq, actionId, label, invalid: null });
    let result: ActResult;
    try {
      result = await bridge.act(actionId);
    } catch (error: unknown) {
      if (error instanceof BridgeError && (error.code === "illegal_action" || error.code === "action_rejected")) {
        const text = refusalText(error);
        this.sink.emit({
          type: "act_result",
          seq,
          accepted: false,
          refusal: error.code,
          text,
          lines: resultSection({ kind: "refused", refusal: error.code, text }, []).split("\n"),
          entries: [],
        });
      }
      throw error;
    }
    const log = result.log.map(renderLogEntry);
    this.sink.emit({
      type: "act_result",
      seq,
      accepted: true,
      refusal: null,
      text: null,
      lines: resultSection({ kind: "accepted", actionId, label }, log).split("\n"),
      entries: result.log.map((entry) => ({ kind: entry.kind, text: renderLogEntry(entry) })),
    });
    this.seq += 1;
    return result;
  }

  // The session ends. Its totals are zero: a manual run has no model and no costs. The wall time is the session's.
  finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.sink.emit({
      type: "run_finished",
      outcome: "interrupted",
      message: "manual session ended",
      decisions: 0,
      reAsks: 0,
      rejections: 0,
      requests: 0,
      summaries: 0,
      tokens: { prompt: 0, completion: 0, reasoning: 0, cached: 0 },
      costUsd: 0,
      wallMs: Date.now() - this.startedAt,
    });
  }
}
