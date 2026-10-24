import { describe, expect, it } from "vitest";
import { StubModel } from "./stub.js";
import type { ChatDelta, ChatMessage, ChatRequest } from "./types.js";

function moveRequest(ids: string[]): ChatRequest {
  return {
    model: "ignored",
    messages: [{ role: "user", content: "move" }],
    reasoningEffort: "high",
    maxOutputTokens: 100,
    temperature: null,
    providerRouting: {},
    tools: [],
    stream: false,
    responseSchema: {
      name: "move",
      schema: {
        type: "object",
        properties: { actionId: { type: "string", enum: ids } },
        required: ["actionId"],
        additionalProperties: false,
      },
    },
  };
}

// A tool-mode move request: no response schema, and the choose_action tool offered.
function toolRequest(ids: string[], messages?: ChatMessage[]): ChatRequest {
  return {
    ...moveRequest(ids),
    responseSchema: null,
    tools: [{ name: "choose_action", description: "Choose one action.", parameters: { type: "object" } }],
    messages: messages ?? [toolObservationMessage(ids)],
  };
}

async function pickedIds(model: StubModel, ids: string[], count: number): Promise<string[]> {
  const picks: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = await model.complete(moveRequest(ids));
    const parsed = JSON.parse(result.content ?? "{}") as { actionId: string };
    picks.push(parsed.actionId);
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

  it("answers a request without a schema with a summary of the message count", async () => {
    const request: ChatRequest = { ...moveRequest(["a"]), responseSchema: null, messages: [{ role: "user", content: "1" }, { role: "user", content: "2" }] };
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe("stub summary of 2 messages");
  });

  it("takes the offered ids from the observation of a move request without a schema", async () => {
    const request: ChatRequest = {
      ...moveRequest(["a"]),
      responseSchema: null,
      messages: [{ role: "system", content: "sys" }, observationMessage(["x", "y"])],
    };
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe('{"actionId":"x"}');
  });

  it("uses the most recent observation when a re-ask follows it", async () => {
    const request: ChatRequest = {
      ...moveRequest(["a"]),
      responseSchema: null,
      messages: [
        observationMessage(["old"]),
        { role: "assistant", content: "not json" },
        observationMessage(["new", "other"]),
        { role: "assistant", content: "not json" },
        { role: "user", content: "Your answer was invalid: the answer contained no JSON object. Answer again with one JSON object." },
      ],
    };
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe('{"actionId":"new"}');
  });

  it("answers the final turn with its one offered id, with or without a schema", async () => {
    const withSchema = await new StubModel("first", 1).complete(moveRequest(["rejoice"]));
    expect(withSchema.content).toBe('{"actionId":"rejoice"}');
    const request: ChatRequest = {
      ...moveRequest(["grieve"]),
      responseSchema: null,
      messages: [{ role: "system", content: "sys" }, observationMessage(["grieve"])],
    };
    const withoutSchema = await new StubModel("random", 9).complete(request);
    expect(withoutSchema.content).toBe('{"actionId":"grieve"}');
  });

  it("reports no provider or generation id", async () => {
    const result = await new StubModel("first", 1).complete(moveRequest(["a"]));
    expect(result.provider).toBeNull();
    expect(result.generationId).toBeNull();
  });

  it("answers a tool-mode move with one choose_action call from the observation", async () => {
    const result = await new StubModel("first", 1).complete(toolRequest(["x", "y"]));
    expect(result.content).toBeNull();
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"x"}' },
    ]);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("finds the offered ids of a tool-mode re-ask in the latest observation", async () => {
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
    const result = await new StubModel("first", 1).complete(toolRequest(["new", "other"], messages));
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "choose_action", arguments: '{"actionId":"new"}' },
    ]);
  });

  it("still answers a summary with text and no call when tools are offered", async () => {
    const request: ChatRequest = {
      ...toolRequest(["a"]),
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "summary please" },
        {
          role: "user",
          content: "Write the summary as plain text. Do not call choose_action in this request.",
        },
      ],
    };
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
    expect(result.content).toBe('{"actionId":"a"}');
  });

  it("streams a summary's reasoning as its own text", async () => {
    const deltas: ChatDelta[] = [];
    const request: ChatRequest = {
      ...moveRequest(["a"]),
      stream: true,
      responseSchema: null,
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
    expect(result.content).toBe('{"actionId":"a"}');
  });
});

// A user message shaped like the loop's move message: the observation in a fenced JSON block after "## Observation".
function observationMessage(ids: string[]): ChatMessage {
  const observation = { seq: 1, decision: { phase: "encounter", prompt: "Choose", actions: ids.map((id) => ({ id, label: id })) } };
  return {
    role: "user",
    content: `## Observation\n\`\`\`json\n${JSON.stringify(observation, null, 2)}\n\`\`\`\n\nAnswer with one JSON object: {"actionId": <one of decision.actions[].id>}.`,
  };
}

// The same move message in tool mode: it ends with the choose_action instruction instead of the JSON one.
function toolObservationMessage(ids: string[]): ChatMessage {
  const observation = { seq: 1, decision: { phase: "encounter", prompt: "Choose", actions: ids.map((id) => ({ id, label: id })) } };
  return {
    role: "user",
    content: `## Observation\n\`\`\`json\n${JSON.stringify(observation, null, 2)}\n\`\`\`\n\nCall choose_action exactly once with one of decision.actions[].id.`,
  };
}
