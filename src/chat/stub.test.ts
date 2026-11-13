import { describe, expect, it } from "vitest";
import { AUDIT_MARKER, DIRECTOR_MARKER, MEMORY_SEARCH_MARKER, STUB_DIRECTION, StubModel } from "./stub.js";
import type { ChatDelta, ChatMessage, ChatRequest, ChatResult } from "./types.js";

// A move request: the observation in the messages, and the choose_action tool offered.
function moveRequest(ids: string[], messages?: ChatMessage[]): ChatRequest {
  return {
    model: "ignored",
    messages: messages ?? [toolObservationMessage(ids)],
    reasoningEffort: "high",
    maxOutputTokens: 100,
    temperature: null,
    providerRouting: {},
    tools: [{ name: "choose_action", description: "Choose one action.", parameters: { type: "object" } }],
    stream: false,
  };
}

// The actionId of the first choose_action call of a result.
function pickedId(result: ChatResult): string | undefined {
  const call = result.toolCalls[0];
  return call === undefined ? undefined : (JSON.parse(call.arguments) as { actionId: string }).actionId;
}

async function pickedIds(model: StubModel, ids: string[], count: number): Promise<(string | undefined)[]> {
  const picks: (string | undefined)[] = [];
  for (let index = 0; index < count; index += 1) {
    picks.push(pickedId(await model.complete(moveRequest(ids))));
  }
  return picks;
}

describe("StubModel", () => {
  it("names itself by kind", () => {
    expect(new StubModel("first", 1).id).toBe("stub:first");
    expect(new StubModel("random", 1).id).toBe("stub:random");
  });

  it("picks the first offered id", async () => {
    expect(await pickedIds(new StubModel("first", 1), ["x", "y", "z"], 2)).toEqual(["x", "x"]);
  });

  it("random picks are deterministic for a seed and avoid main_menu and try_again", async () => {
    const ids = ["main_menu", "a", "try_again", "b"];
    const first = await pickedIds(new StubModel("random", 42), ids, 30);
    const second = await pickedIds(new StubModel("random", 42), ids, 30);
    expect(first).toEqual(second);
    expect(first.every((id) => id === "a" || id === "b")).toBe(true);
  });

  it("random picks fall back to the only ids offered", async () => {
    expect(await pickedIds(new StubModel("random", 3), ["main_menu"], 2)).toEqual(["main_menu", "main_menu"]);
  });

  it("reports zero cost and no prompt tokens, so the loop estimates them", async () => {
    const result = await new StubModel("first", 1).complete(moveRequest(["a"]));
    expect(result.usage.costUsd).toBe(0);
    expect(result.usage.promptTokens).toBe(0);
  });

  it("answers a request whose last message does not ask for a call with text and no call", async () => {
    const request = moveRequest(["a"], [{ role: "user", content: "1" }, { role: "user", content: "2" }]);
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe("stub summary of 2 messages");
    expect(result.toolCalls).toEqual([]);
  });

  it("takes the offered ids from the observation of the move", async () => {
    const request = moveRequest(["a"], [{ role: "system", content: "sys" }, toolObservationMessage(["x", "y"])]);
    const result = await new StubModel("first", 1).complete(request);
    expect(result.toolCalls).toEqual([{ id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"x"}' }]);
  });

  it("answers the final turn with its one offered id, whichever kind of stub", async () => {
    const withOneId = await new StubModel("first", 1).complete(moveRequest(["rejoice"]));
    expect(pickedId(withOneId)).toBe("rejoice");
    const request = moveRequest(["grieve"], [{ role: "system", content: "sys" }, toolObservationMessage(["grieve"])]);
    const withRandom = await new StubModel("random", 9).complete(request);
    expect(pickedId(withRandom)).toBe("grieve");
  });

  it("reports no provider or generation id", async () => {
    const result = await new StubModel("first", 1).complete(moveRequest(["a"]));
    expect(result.provider).toBeNull();
    expect(result.generationId).toBeNull();
  });

  it("answers a move with one choose_action call from the observation", async () => {
    const result = await new StubModel("first", 1).complete(moveRequest(["x", "y"]));
    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"x"}' },
    ]);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("finds the offered ids of a re-ask in the latest observation", async () => {
    const messages: ChatMessage[] = [
      toolObservationMessage(["old"]),
      { role: "assistant", content: "bad" },
      toolObservationMessage(["new", "other"]),
      { role: "assistant", content: "bad" },
      {
        role: "user",
        content: "Your answer was invalid: bad Valid ids: new, other. Call choose_action exactly once with one of them.",
      },
    ];
    const result = await new StubModel("first", 1).complete(moveRequest(["new", "other"], messages));
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"new"}' },
    ]);
  });

  it("still answers a summary with text and no call when tools are offered", async () => {
    const request = moveRequest(["a"], [
      { role: "system", content: "sys" },
      { role: "user", content: "summary please" },
      {
        role: "user",
        content: "Write the summary as plain text. Do not call choose_action in this request.",
      },
    ]);
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe("stub summary of 3 messages");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
  });

  it("streams its reasoning as two deltas before a move resolves, when the request streams", async () => {
    const deltas: ChatDelta[] = [];
    const result = await new StubModel("first", 1).complete({ ...moveRequest(["a"]), stream: true }, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas).toEqual([
      { httpAttempt: 1, reasoning: "stub reasoning: ", content: "" },
      { httpAttempt: 1, reasoning: "picked a", content: "" },
    ]);
    expect(result.reasoning).toBe("stub reasoning: picked a");
    expect(result.content).toBeNull();
    expect(pickedId(result)).toBe("a");
  });

  it("streams a summary's reasoning as its own text", async () => {
    const deltas: ChatDelta[] = [];
    const request: ChatRequest = {
      ...moveRequest(["a"]),
      stream: true,
      messages: [{ role: "user", content: "summarize" }],
    };
    const result = await new StubModel("first", 1).complete(request, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas.map((delta) => delta.reasoning)).toEqual(["stub reasoning: ", "writing a summary"]);
    expect(result.reasoning).toBe("stub reasoning: writing a summary");
  });

  it("reports no reasoning and sends no deltas when the request does not stream", async () => {
    const deltas: ChatDelta[] = [];
    const result = await new StubModel("first", 1).complete(moveRequest(["a"]), undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas).toEqual([]);
    expect(result.reasoning).toBeNull();
  });

  it("resolves when a delta listener throws", async () => {
    const result = await new StubModel("first", 1).complete({ ...moveRequest(["a"]), stream: true }, undefined, () => {
      throw new Error("listener failed");
    });
    expect(pickedId(result)).toBe("a");
  });
});

describe("StubModel direction and memory search requests", () => {
  // A director request: the director's system prompt, then the run state as a user message.
  function directorRequest(stream = false): ChatRequest {
    return {
      ...moveRequest(["a"], [
        { role: "system", content: `${DIRECTOR_MARKER}\n\nAn agent is playing the game.` },
        { role: "user", content: "## Run\nfloor: tavern" },
      ]),
      tools: [{ name: "give_direction", description: "Give the direction.", parameters: { type: "object" } }],
      stream,
    };
  }

  // A memory search request: the filter's system prompt, then the criteria and the notes as a user message.
  function searchRequest(): ChatRequest {
    return moveRequest(["a"], [
      { role: "system", content: `${MEMORY_SEARCH_MARKER}. Answer with only a JSON array.` },
      { role: "user", content: "Criteria: about bluffing\n\nNotes:\n- path: x" },
    ]);
  }

  it("answers a director request with a give_direction call carrying the fixed direction", async () => {
    const result = await new StubModel("first", 1).complete(directorRequest());
    expect(result.content).toBeNull();
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "give_direction", arguments: JSON.stringify({ direction: STUB_DIRECTION }) },
    ]);
    expect(JSON.parse(result.toolCalls[0]?.arguments ?? "{}")).toEqual({ direction: STUB_DIRECTION });
  });

  it("answers a director request the same whichever kind of stub", async () => {
    const first = await new StubModel("first", 1).complete(directorRequest());
    const random = await new StubModel("random", 77).complete(directorRequest());
    expect(random.toolCalls).toEqual(first.toolCalls);
  });

  it("answers a memory auditor request with a give_memory_audit call carrying an empty list", async () => {
    const request = {
      ...directorRequest(),
      messages: [
        { role: "system" as const, content: `${AUDIT_MARKER}\n\nAn agent is playing the game.` },
        { role: "user" as const, content: "## Memory audit request\n\nCheck the notes." },
      ],
    };
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBeNull();
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "give_memory_audit", arguments: JSON.stringify({ items: [] }) },
    ]);
  });

  it("streams the reasoning of a memory auditor request as deltas", async () => {
    const request: ChatRequest = {
      ...directorRequest(true),
      messages: [{ role: "system", content: `${AUDIT_MARKER}\n\nAn agent is playing the game.` }],
    };
    const deltas: ChatDelta[] = [];
    await new StubModel("first", 1).complete(request, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas.map((delta) => delta.reasoning)).toEqual(["stub reasoning: ", "giving an audit"]);
  });

  it("streams the reasoning of a director request as deltas, like a move", async () => {
    const deltas: ChatDelta[] = [];
    const result = await new StubModel("first", 1).complete(directorRequest(true), undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas.map((delta) => delta.reasoning)).toEqual(["stub reasoning: ", "giving a direction"]);
    expect(result.toolCalls[0]?.name).toBe("give_direction");
  });

  it("answers a memory search request with an empty JSON array and no call", async () => {
    const result = await new StubModel("first", 1).complete(searchRequest());
    expect(result.content).toBe("[]");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
  });

  it("does not take a request whose system message only mentions the marker as a director or search request", async () => {
    const request = moveRequest(["x"], [
      { role: "system", content: `Notes say: ${DIRECTOR_MARKER}` },
      toolObservationMessage(["x"]),
    ]);
    const result = await new StubModel("first", 1).complete(request);
    expect(result.toolCalls).toEqual([{ id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"x"}' }]);
  });
});

// A user message shaped like the loop's move message: the observation in a fenced JSON block after "## Observation",
// then the instruction to call choose_action.
function toolObservationMessage(ids: string[]): ChatMessage {
  const observation = { seq: 1, decision: { phase: "encounter", prompt: "Choose", actions: ids.map((id) => ({ id, label: id })) } };
  return {
    role: "user",
    content: `## Observation\n\`\`\`json\n${JSON.stringify(observation, null, 2)}\n\`\`\`\n\nCall choose_action exactly once with one of decision.actions[].id.`,
  };
}
