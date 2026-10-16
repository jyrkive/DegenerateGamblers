import { describe, expect, it } from "vitest";
import { StubModel } from "./stub.js";
import type { ChatRequest } from "./types.js";

function moveRequest(ids: string[]): ChatRequest {
  return {
    model: "ignored",
    messages: [{ role: "user", content: "move" }],
    reasoningEffort: "high",
    maxOutputTokens: 100,
    temperature: null,
    providerRouting: {},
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
});
