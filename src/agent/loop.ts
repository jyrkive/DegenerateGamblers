import { BridgeError } from "../bridge-client/index.js";
import type { ChatDelta, ChatMessage, ChatModel, ChatRequest, ChatResult } from "../chat/types.js";
import type { ActResult, Decision, Observation, Phase, RunState } from "../protocol/index.js";
import {
  noopViewerSink,
  type ActLogEntry,
  type ReplyUsage,
  type ViewerEventBody,
  type ViewerSink,
} from "../viewer/events.js";
import { parseAnswer } from "./answer.js";
import type { AgentConfig } from "./config.js";
import type { EndedOutcome, RunOutcome, TurnKind } from "./outcome.js";
import {
  buildMoveSchema,
  finalAction,
  finalPromptText,
  moveMessage,
  reAskMessage,
  renderLogEntry,
  resultSection,
  summaryMessage,
} from "./prompt.js";

// Waits after a timed-out act or wait before the run gives up on the bridge.
export const STALL_RETRIES = 3;
export const STALL_WAIT_MS = 60_000;

export type { RunOutcome, TurnKind } from "./outcome.js";

// The bridge calls the loop makes. BridgeClient satisfies it structurally.
export interface AgentBridge {
  wait(timeoutMs?: number): Promise<Observation>;
  act(actionId: string, timeoutMs?: number): Promise<ActResult>;
  observe(debug?: boolean): Promise<Observation>;
}

type RefusalCode = "illegal_action" | "action_rejected";

export type ActRecord =
  | { result: "ok"; log: string[] }
  | { result: RefusalCode | "timeout" | "error"; error: string }
  | { result: "not_attempted" };

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  costUsd: number | null;
}

// One line of turns.jsonl: one model request, including re-asks (attempt > 1). `appended` is the user message that
// opened this request; the model's reply is in `content` and, when returned, `reasoning`.
export interface TurnRecord {
  kind: TurnKind;
  seq: number;
  phase: Phase;
  attempt: number;
  model: string;
  historyLength: number;
  // Whether this request sent the per-decision response schema.
  structuredOutput: boolean;
  appended: ChatMessage[];
  content: string | null;
  reasoning: string | null;
  finishReason: string | null;
  usage: TurnUsage | null;
  latencyMs: number | null;
  // The serving provider and the generation id from the response; null when absent or when no reply came back.
  provider: string | null;
  generationId: string | null;
  chosenActionId: string | null;
  parseError: string | null;
  modelError: string | null;
  act: ActRecord;
}

// Where the loop writes its artifacts. RunArtifacts satisfies it.
export interface RunRecorder {
  appendTurn(record: TurnRecord): Promise<void>;
  writeDebug(data: unknown): Promise<void>;
}

export interface FinalRun {
  floor: string;
  hp: number;
  maxHp: number;
  chips: number;
  encounterCount: number;
}

export interface RunTokens {
  prompt: number;
  completion: number;
  reasoning: number;
  cached: number;
}

export interface RunSummary {
  outcome: RunOutcome;
  message: string;
  decisions: number;
  reAsks: number;
  rejections: number;
  requests: number;
  summaries: number;
  tokens: RunTokens;
  costUsd: number;
  wallMs: number;
  finalRun: FinalRun | null;
}

export interface AgentLoopDeps {
  bridge: AgentBridge;
  model: ChatModel;
  config: AgentConfig;
  systemPrompt: string;
  // The text of config.summaryPromptFile, sent as the last user message of a summary request.
  summaryPrompt: string;
  // The text of config.finalTurnPromptFile, or null when the final turn is off.
  finalTurnPrompt: string | null;
  artifacts: RunRecorder;
  signal: AbortSignal;
  log: (line: string) => void;
  // Receives the events the viewer shows. Optional: without it nothing is emitted.
  viewer?: ViewerSink;
}

export function runAgentRun(deps: AgentLoopDeps): Promise<RunSummary> {
  return new AgentRun(deps).run();
}

// Prompt tokens as the loop uses them: the provider's count, or when it reports none, the history's characters / 4.
export function promptTokensOf(result: ChatResult, messages: readonly ChatMessage[]): number {
  return result.usage.promptTokens > 0 ? result.usage.promptTokens : estimatePromptTokens(messages);
}

export function estimatePromptTokens(messages: readonly ChatMessage[]): number {
  const characters = messages.reduce((total, message) => total + message.content.length + (message.reasoning?.length ?? 0), 0);
  return Math.floor(characters / 4);
}

interface Stop {
  outcome: RunOutcome;
  message: string;
}

type Step<T> = { ok: true; value: T } | { ok: false; stop: Stop };

type ActAttempt =
  | { kind: "ok"; observation: Observation; log: string[]; entries: ActLogEntry[] }
  | { kind: "refused"; refusal: RefusalCode; text: string }
  | { kind: "timeout"; error: unknown }
  | { kind: "failed"; error: unknown };

// What every request record shares, filled in before the request is sent.
interface RequestBase {
  kind: TurnKind;
  seq: number;
  phase: Phase;
  attempt: number;
  model: string;
  historyLength: number;
  structuredOutput: boolean;
  appended: ChatMessage[];
}

// A request that got a reply.
interface Reply {
  base: RequestBase;
  result: ChatResult;
}

// The answer to one decision: the reply that gave it and the action it chose.
interface Answered {
  reply: Reply;
  actionId: string;
  label: string;
}

const NOT_ATTEMPTED: ActRecord = { result: "not_attempted" };

// State of one run and the play loop. The history is one growing chat: the system message, then each move's user
// message and the model's reply. It is replaced only by a summary.
class AgentRun {
  private readonly deps: AgentLoopDeps;
  private readonly startedAt = Date.now();
  private readonly systemMessage: ChatMessage;
  private readonly viewer: ViewerSink;
  private history: ChatMessage[];
  // The result section of the last act, waiting to open the next move message.
  private pendingResult: string | null = null;
  // Set once a reply reports prompt tokens at or above summarizeAtTokens. The summary runs before the next move.
  private summarizeDue = false;
  // In "auto" mode, whether move requests send the schema. An empty answer to a schema request turns it off until
  // the next summary reset.
  private schemaEnabled = true;
  private decisions = 0;
  private reAsks = 0;
  private rejections = 0;
  private consecutiveRejections = 0;
  private requests = 0;
  private summaries = 0;
  private readonly tokens: RunTokens = { prompt: 0, completion: 0, reasoning: 0, cached: 0 };
  private costUsd = 0;
  private costWarned = false;
  private lastObservation: Observation | null = null;

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
    this.viewer = deps.viewer ?? noopViewerSink;
    this.systemMessage = { role: "system", content: deps.systemPrompt };
    this.history = [this.systemMessage];
  }

  async run(): Promise<RunSummary> {
    const stop = await this.play();
    return this.summarize(stop);
  }

  // A log line that also goes to the viewer.
  private notice(line: string, seq: number | null = null): void {
    this.deps.log(line);
    this.emit({ type: "notice", seq, text: line });
  }

  private emit(event: ViewerEventBody): void {
    this.viewer.emit(event);
  }

  // A method, not a property read, so TypeScript does not keep the value narrowed across awaits.
  private isAborted(): boolean {
    return this.deps.signal.aborted;
  }

  private async play(): Promise<Stop> {
    const first = await this.awaitSettled();
    if (!first.ok) {
      return first.stop;
    }
    let observation = first.value;
    for (;;) {
      this.lastObservation = observation;
      if (this.isAborted()) {
        return { outcome: "interrupted", message: "interrupted" };
      }
      if (observation.phase === "run_won" || observation.phase === "run_lost") {
        return this.endRun(observation);
      }
      if (observation.phase === "unknown") {
        return this.dumpAndStop("the bridge reported phase unknown", observation);
      }
      if (this.decisions >= this.deps.config.maxDecisions) {
        return { outcome: "max_decisions", message: `reached ${String(this.decisions)} accepted actions` };
      }
      const decision = observation.decision;
      if (!observation.settled || decision === null) {
        const next = await this.awaitSettled();
        if (!next.ok) {
          return next.stop;
        }
        observation = next.value;
        continue;
      }
      if (decision.actions.length === 0) {
        return this.dumpAndStop("the settled decision offers no actions", observation);
      }
      const step = await this.decide(observation, decision);
      if (!step.ok) {
        return step.stop;
      }
      observation = step.value;
    }
  }

  // One decision: ask the model for its answer, then act on the chosen id. Returns the observation to continue from.
  private async decide(observation: Observation, decision: Decision): Promise<Step<Observation>> {
    const asked = await this.answer(observation, decision, "move");
    if (!asked.ok) {
      return asked;
    }
    const { reply, actionId, label } = asked.value;
    const actOutcome = await this.act(actionId);
    switch (actOutcome.kind) {
      case "ok":
        return this.acceptedMove(reply, actionId, label, actOutcome);
      case "refused":
        return this.refusedMove(reply, actionId, actOutcome);
      case "timeout": {
        const message = describe(actOutcome.error);
        await this.deps.artifacts.appendTurn(answeredTurn(reply, actionId, null, { result: "timeout", error: message }));
        return this.recoverStall(actOutcome.error, `act ${actionId}`);
      }
      case "failed": {
        const message = describe(actOutcome.error);
        await this.deps.artifacts.appendTurn(answeredTurn(reply, actionId, null, { result: "error", error: message }));
        return { ok: false, stop: { outcome: "bridge_error", message } };
      }
    }
  }

  // Asks the model for one decision's answer and returns the chosen action. The move and the final turn both come
  // through here: the request is re-asked on an invalid answer and resent on an empty one. The caller records the
  // answer's turn and acts on it (or does not).
  private async answer(observation: Observation, decision: Decision, kind: TurnKind): Promise<Step<Answered>> {
    const { config } = this.deps;
    const legalIds = decision.actions.map((action) => action.id);
    this.emit({ type: "observation", seq: observation.seq, observation });
    const opened = await this.openMove(observation);
    if (!opened.ok) {
      return opened;
    }
    let appended = opened.value;
    let invalidAnswers = 0;

    for (let attempt = 1; ; attempt += 1) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const messages = [...this.history];
      const sendsSchema = this.sendsSchema();
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: config.maxOutputTokens,
        temperature: config.temperature,
        providerRouting: config.providerRouting,
        responseSchema: sendsSchema ? buildMoveSchema(legalIds) : null,
        stream: config.stream,
      };
      const base: RequestBase = {
        kind,
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
        structuredOutput: sendsSchema,
        appended: [appended],
      };

      const called = await this.callModel(request, base);
      if (!called.ok) {
        return called;
      }
      const reply: Reply = { base, result: called.value };
      if (promptTokensOf(reply.result, messages) >= config.summarizeAtTokens) {
        this.summarizeDue = true;
      }

      // An empty answer is retried with the identical request: nothing is added to the history, so the model sees
      // the same conversation again.
      if (isEmptyAnswer(reply.result.content)) {
        const emptyError = "the answer was empty.";
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: emptyError });
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED));
        if (this.overBudget()) {
          return { ok: false, stop: this.budgetStop() };
        }
        // In auto mode the first empty answer to a schema request switches the schema off. The resend is free: it
        // does not count toward maxInvalidRetries.
        if (sendsSchema && config.structuredOutput === "auto") {
          this.schemaEnabled = false;
          this.notice(
            `structured output switched off: empty answer with schema (provider ${reply.result.provider ?? "not reported"})`,
            observation.seq,
          );
          continue;
        }
        invalidAnswers += 1;
        if (invalidAnswers > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: {
              outcome: "agent_error",
              message: `no valid answer after ${String(attempt)} requests: ${emptyError}`,
            },
          };
        }
        this.reAsks += 1;
        this.notice(`retrying decision #${String(observation.seq)} with the same request: ${emptyError}`, observation.seq);
        continue;
      }

      this.history.push(assistantMessage(reply.result, config.includeReasoningInHistory));
      const parsed = parseAnswer(reply.result.content, legalIds);
      if (this.overBudget()) {
        await this.deps.artifacts.appendTurn(answeredTurn(reply, parsed.ok ? parsed.actionId : null, parseErrorOf(parsed), NOT_ATTEMPTED));
        return { ok: false, stop: this.budgetStop() };
      }
      if (!parsed.ok) {
        this.emit({ type: "answer", seq: observation.seq, actionId: null, label: null, invalid: parsed.error });
        await this.deps.artifacts.appendTurn(answeredTurn(reply, null, parsed.error, NOT_ATTEMPTED));
        invalidAnswers += 1;
        if (invalidAnswers > config.maxInvalidRetries) {
          return {
            ok: false,
            stop: {
              outcome: "agent_error",
              message: `no valid answer after ${String(attempt)} requests: ${parsed.error}`,
            },
          };
        }
        this.reAsks += 1;
        this.notice(`re-asking for decision #${String(observation.seq)}: ${parsed.error}`, observation.seq);
        appended = { role: "user", content: reAskMessage(parsed.error, legalIds) };
        this.history.push(appended);
        continue;
      }

      const actionId = parsed.actionId;
      const label = decision.actions.find((action) => action.id === actionId)?.label ?? actionId;
      this.emit({ type: "answer", seq: observation.seq, actionId, label, invalid: null });
      return { ok: true, value: { reply, actionId, label } };
    }
  }

  // The run has ended at a won or lost phase. The model gets one last turn when the final turn is on and the budget
  // is not spent. A failure there is noted in the summary message; the outcome stays won or lost.
  private async endRun(observation: Observation): Promise<Stop> {
    const outcome: EndedOutcome = observation.phase === "run_won" ? "won" : "lost";
    const message = outcome === "won" ? "the run was won" : "the run was lost";
    const prompt = this.deps.finalTurnPrompt;
    if (prompt === null || this.overBudget()) {
      return { outcome, message };
    }
    const finished = await this.finalTurn(observation, outcome, prompt);
    if (finished.ok) {
      return { outcome, message };
    }
    this.notice(`final turn failed: ${finished.stop.message}`);
    return { outcome, message: `${message}; the final turn failed: ${finished.stop.message}` };
  }

  // The final turn: the usual move message, with the observation's decision replaced by the final prompt and its one
  // action. The chosen id is recorded but never sent to the bridge, so the game is not acted on.
  private async finalTurn(observation: Observation, outcome: EndedOutcome, template: string): Promise<Step<void>> {
    const decision: Decision = {
      phase: observation.phase,
      prompt: finalPromptText(template, outcome),
      actions: [finalAction(outcome)],
    };
    const asked = await this.answer({ ...observation, decision }, decision, "final");
    if (!asked.ok) {
      return asked;
    }
    await this.deps.artifacts.appendTurn(answeredTurn(asked.value.reply, asked.value.actionId, null, NOT_ATTEMPTED));
    return { ok: true, value: undefined };
  }

  // Whether a move request sends the response schema: always in mode true, never in mode false, and in auto mode
  // until an empty answer has switched it off.
  private sendsSchema(): boolean {
    const mode = this.deps.config.structuredOutput;
    return mode === true || (mode === "auto" && this.schemaEnabled);
  }

  // Opens the next move in the history with the pending result and the observation. When a summary is due, the
  // history is replaced first, and the same message opens the new history.
  private async openMove(observation: Observation): Promise<Step<ChatMessage>> {
    const pending = moveMessage(observation, this.pendingResult);
    this.pendingResult = null;
    if (!this.summarizeDue) {
      const opening: ChatMessage = { role: "user", content: pending };
      this.history.push(opening);
      return { ok: true, value: opening };
    }
    const summary = await this.summarizeHistory(observation);
    if (!summary.ok) {
      return summary;
    }
    const reset: ChatMessage = { role: "user", content: summaryMessage(summary.value, pending) };
    this.history = [this.systemMessage, reset];
    this.summarizeDue = false;
    this.notice(
      `summary ${String(this.summaries)} written; the history was replaced before decision #${String(observation.seq)}`,
      observation.seq,
    );
    if (!this.schemaEnabled) {
      this.schemaEnabled = true;
      this.notice("structured output re-enabled after summary", observation.seq);
    }
    return { ok: true, value: reset };
  }

  // Asks for a plain-text summary of the history. An empty summary is retried, then the run stops.
  private async summarizeHistory(observation: Observation): Promise<Step<string>> {
    const { config } = this.deps;
    const prompt: ChatMessage = { role: "user", content: this.deps.summaryPrompt };
    let emptyAnswers = 0;
    for (let attempt = 1; ; attempt += 1) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const messages = [...this.history, prompt];
      const request: ChatRequest = {
        model: config.model,
        messages,
        reasoningEffort: config.reasoningEffort,
        maxOutputTokens: config.summaryMaxOutputTokens,
        temperature: config.temperature,
        providerRouting: config.providerRouting,
        responseSchema: null,
        stream: config.stream,
      };
      const base: RequestBase = {
        kind: "summary",
        seq: observation.seq,
        phase: observation.phase,
        attempt,
        model: config.model,
        historyLength: messages.length,
        structuredOutput: false,
        appended: [prompt],
      };
      const called = await this.callModel(request, base);
      if (!called.ok) {
        return called;
      }
      const reply: Reply = { base, result: called.value };
      const text = (called.value.content ?? "").trim();
      const emptyError = text === "" ? "the summary was empty." : null;
      await this.deps.artifacts.appendTurn(answeredTurn(reply, null, emptyError, NOT_ATTEMPTED));
      if (this.overBudget()) {
        return { ok: false, stop: this.budgetStop() };
      }
      if (emptyError === null) {
        this.summaries += 1;
        this.emit({ type: "summary", index: this.summaries, text });
        return { ok: true, value: text };
      }
      emptyAnswers += 1;
      if (emptyAnswers > config.maxInvalidRetries) {
        return {
          ok: false,
          stop: {
            outcome: "agent_error",
            message: `no summary after ${String(attempt)} requests: ${emptyError}`,
          },
        };
      }
    }
  }

  // One model request. A failed request is recorded and stops the run; the caller records successful replies.
  private async callModel(request: ChatRequest, base: RequestBase): Promise<Step<ChatResult>> {
    this.emit({
      type: "request_started",
      seq: base.seq,
      kind: base.kind,
      attempt: base.attempt,
      structuredOutput: base.structuredOutput,
    });
    // Streamed text goes to the viewer only; it is never written to the run's events or artifacts.
    const onDelta = (delta: ChatDelta): void => {
      this.emit({
        type: "reply_delta",
        seq: base.seq,
        kind: base.kind,
        attempt: base.attempt,
        httpAttempt: delta.httpAttempt,
        reasoning: delta.reasoning,
        content: delta.content,
      });
    };
    try {
      const result = await this.deps.model.complete(request, this.deps.signal, onDelta);
      this.requests += 1;
      this.addUsage(result);
      this.emit({
        type: "reply",
        seq: base.seq,
        kind: base.kind,
        attempt: base.attempt,
        reasoning: result.reasoning,
        content: result.content,
        usage: toReplyUsage(result),
        latencyMs: result.latencyMs,
        provider: result.provider,
      });
      return { ok: true, value: result };
    } catch (error: unknown) {
      if (this.isAborted()) {
        return { ok: false, stop: { outcome: "interrupted", message: "interrupted" } };
      }
      const message = `model request failed: ${describe(error)}`;
      await this.deps.artifacts.appendTurn(failedTurn(base, message));
      return { ok: false, stop: { outcome: "agent_error", message } };
    }
  }

  private async acceptedMove(
    reply: Reply,
    actionId: string,
    label: string,
    outcome: Extract<ActAttempt, { kind: "ok" }>,
  ): Promise<Step<Observation>> {
    await this.deps.artifacts.appendTurn(answeredTurn(reply, actionId, null, { result: "ok", log: outcome.log }));
    this.pendingResult = resultSection({ kind: "accepted", actionId, label }, outcome.log);
    this.emit({
      type: "act_result",
      seq: reply.base.seq,
      accepted: true,
      refusal: null,
      text: null,
      lines: this.pendingResult.split("\n"),
      entries: outcome.entries,
    });
    this.decisions += 1;
    this.consecutiveRejections = 0;
    this.deps.log(
      `#${String(reply.base.seq)} ${reply.base.phase} -> ${actionId} (decision ${String(this.decisions)}, cost ${formatUsd(this.costUsd)})`,
    );
    return { ok: true, value: outcome.observation };
  }

  private async refusedMove(
    reply: Reply,
    actionId: string,
    outcome: Extract<ActAttempt, { kind: "refused" }>,
  ): Promise<Step<Observation>> {
    await this.deps.artifacts.appendTurn(
      answeredTurn(reply, actionId, null, { result: outcome.refusal, error: outcome.text }),
    );
    this.pendingResult = resultSection({ kind: "refused", refusal: outcome.refusal, text: outcome.text }, []);
    this.emit({
      type: "act_result",
      seq: reply.base.seq,
      accepted: false,
      refusal: outcome.refusal,
      text: outcome.text,
      lines: this.pendingResult.split("\n"),
      entries: [],
    });
    this.rejections += 1;
    this.consecutiveRejections += 1;
    this.deps.log(
      `#${String(reply.base.seq)} ${actionId} refused (${String(this.consecutiveRejections)} in a row): ${outcome.refusal}: ${outcome.text}`,
    );
    if (this.consecutiveRejections >= this.deps.config.maxConsecutiveRejections) {
      return {
        ok: false,
        stop: {
          outcome: "rejections",
          message: `${String(this.consecutiveRejections)} refused actions in a row; last: ${outcome.refusal}: ${outcome.text}`,
        },
      };
    }
    return this.awaitSettled();
  }

  private async act(actionId: string): Promise<ActAttempt> {
    try {
      const result = await this.deps.bridge.act(actionId);
      return {
        kind: "ok",
        observation: result.observation,
        log: result.log.map(renderLogEntry),
        entries: result.log.map((entry) => ({ kind: entry.kind, text: renderLogEntry(entry) })),
      };
    } catch (error: unknown) {
      if (isBridgeError(error, "timeout")) {
        return { kind: "timeout", error };
      }
      if (isBridgeError(error, "illegal_action")) {
        return { kind: "refused", refusal: "illegal_action", text: refusalText(error) };
      }
      if (isBridgeError(error, "action_rejected")) {
        return { kind: "refused", refusal: "action_rejected", text: refusalText(error) };
      }
      return { kind: "failed", error };
    }
  }

  private addUsage(result: ChatResult): void {
    this.tokens.prompt += result.usage.promptTokens;
    this.tokens.completion += result.usage.completionTokens;
    this.tokens.reasoning += result.usage.reasoningTokens;
    this.tokens.cached += result.usage.cachedTokens;
    if (result.usage.costUsd === null) {
      if (!this.costWarned) {
        this.costWarned = true;
        this.deps.log("warning: the provider reported no usage.cost; counting requests without it as $0");
      }
      return;
    }
    this.costUsd += result.usage.costUsd;
  }

  private overBudget(): boolean {
    return this.costUsd >= this.deps.config.maxCostUsdPerRun;
  }

  private budgetStop(): Stop {
    return {
      outcome: "budget",
      message: `cost ${formatUsd(this.costUsd)} reached the limit of ${formatUsd(this.deps.config.maxCostUsdPerRun)}`,
    };
  }

  // Waits for the next settled observation. A timed-out wait is retried; any other bridge error stops the run.
  private async awaitSettled(): Promise<Step<Observation>> {
    try {
      return { ok: true, value: await this.deps.bridge.wait() };
    } catch (error: unknown) {
      return this.recoverStall(error, "wait");
    }
  }

  private async recoverStall(error: unknown, what: string): Promise<Step<Observation>> {
    if (!isBridgeError(error, "timeout")) {
      return { ok: false, stop: { outcome: "bridge_error", message: describe(error) } };
    }
    for (let attempt = 1; attempt <= STALL_RETRIES; attempt += 1) {
      this.notice(`${what} timed out; waiting again (${String(attempt)}/${String(STALL_RETRIES)})`);
      try {
        return { ok: true, value: await this.deps.bridge.wait(STALL_WAIT_MS) };
      } catch (retryError: unknown) {
        if (!isBridgeError(retryError, "timeout")) {
          return { ok: false, stop: { outcome: "bridge_error", message: describe(retryError) } };
        }
      }
    }
    const message = `no settled decision after ${what} and ${String(STALL_RETRIES)} extra waits`;
    return { ok: false, stop: await this.dumpAndStop(message, null) };
  }

  // Stops with bridge_error. The debug dump goes to the artifacts only, never to the agent.
  private async dumpAndStop(message: string, observation: Observation | null): Promise<Stop> {
    let dump: unknown;
    try {
      dump = await this.deps.bridge.observe(true);
    } catch (error: unknown) {
      dump = { error: describe(error) };
    }
    await this.deps.artifacts.writeDebug({ message, lastObservation: observation, dump });
    return { outcome: "bridge_error", message };
  }

  private summarize(stop: Stop): RunSummary {
    return {
      outcome: stop.outcome,
      message: stop.message,
      decisions: this.decisions,
      reAsks: this.reAsks,
      rejections: this.rejections,
      requests: this.requests,
      summaries: this.summaries,
      tokens: { ...this.tokens },
      costUsd: this.costUsd,
      wallMs: Date.now() - this.startedAt,
      finalRun: finalRunOf(this.lastObservation?.run ?? null),
    };
  }
}

function assistantMessage(result: ChatResult, includeReasoning: boolean): ChatMessage {
  const message: ChatMessage = { role: "assistant", content: result.content ?? "" };
  if (includeReasoning && result.reasoning !== null) {
    message.reasoning = result.reasoning;
  }
  return message;
}

function isEmptyAnswer(content: string | null): boolean {
  return content === null || content.trim() === "";
}

function parseErrorOf(parsed: { ok: true } | { ok: false; error: string }): string | null {
  return parsed.ok ? null : parsed.error;
}

function answeredTurn(reply: Reply, chosenActionId: string | null, parseError: string | null, act: ActRecord): TurnRecord {
  const { base, result } = reply;
  return {
    ...base,
    content: result.content,
    reasoning: result.reasoning,
    finishReason: result.finishReason,
    usage: toTurnUsage(result),
    latencyMs: result.latencyMs,
    provider: result.provider,
    generationId: result.generationId,
    chosenActionId,
    parseError,
    modelError: null,
    act,
  };
}

function failedTurn(base: RequestBase, modelError: string): TurnRecord {
  return {
    ...base,
    content: null,
    reasoning: null,
    finishReason: null,
    usage: null,
    latencyMs: null,
    provider: null,
    generationId: null,
    chosenActionId: null,
    parseError: null,
    modelError,
    act: NOT_ATTEMPTED,
  };
}

function finalRunOf(run: RunState | null): FinalRun | null {
  if (run === null) {
    return null;
  }
  return {
    floor: run.floor,
    hp: run.hp,
    maxHp: run.maxHp,
    chips: run.chips,
    encounterCount: run.encounterCount,
  };
}

function toReplyUsage(result: ChatResult): ReplyUsage {
  return {
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    cachedTokens: result.usage.cachedTokens,
  };
}

function toTurnUsage(result: ChatResult): TurnUsage {
  return {
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    reasoningTokens: result.usage.reasoningTokens,
    cachedTokens: result.usage.cachedTokens,
    costUsd: result.usage.costUsd,
  };
}

function isBridgeError(error: unknown, code: BridgeError["code"]): error is BridgeError {
  return error instanceof BridgeError && error.code === code;
}

// The game's own text for a refused action, from the error details, else the error message.
export function refusalText(error: BridgeError): string {
  const details: unknown = error.details;
  if (typeof details === "object" && details !== null && "errorText" in details) {
    const text = details.errorText;
    if (typeof text === "string") {
      return text;
    }
  }
  return error.message;
}

function describe(error: unknown): string {
  if (error instanceof BridgeError) {
    return `bridge error ${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}
