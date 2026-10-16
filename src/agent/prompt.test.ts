import { describe, expect, it } from "vitest";
import { makeObservation } from "./test-support.js";
import {
  buildMoveSchema,
  buildSystemPrompt,
  moveMessage,
  observationSection,
  reAskMessage,
  renderLogEntry,
  resultSection,
  summaryMessage,
} from "./prompt.js";

describe("buildSystemPrompt", () => {
  it("joins the prompt files in order with a blank line", () => {
    expect(buildSystemPrompt(["first", "second"])).toBe("first\n\nsecond");
  });
});

describe("move messages", () => {
  const observation = makeObservation(7, ["a"]);

  it("opens with the observation alone when there is no previous result", () => {
    expect(moveMessage(observation, null)).toBe(observationSection(observation));
    expect(observationSection(observation).startsWith("## Observation\n```json\n{\n")).toBe(true);
    expect(observationSection(observation).endsWith(
      'Answer with one JSON object: {"actionId": <one of decision.actions[].id>}.',
    )).toBe(true);
  });

  it("puts the previous result before the observation", () => {
    const result = resultSection({ kind: "accepted", actionId: "a", label: "label a" }, ["- x"]);
    expect(moveMessage(observation, result)).toBe(`${result}\n\n${observationSection(observation)}`);
  });

  it("formats accepted and refused results", () => {
    expect(resultSection({ kind: "accepted", actionId: "a", label: "Go" }, [])).toBe(
      "## Result\nAccepted: a (Go)\n- (no messages)",
    );
    expect(
      resultSection({ kind: "refused", refusal: "action_rejected", text: "no" }, ["one", "two"]),
    ).toBe("## Result\nRefused (action_rejected): no\n- one\n- two");
  });

  it("renders log entries as text", () => {
    expect(renderLogEntry({ kind: "dialogue", text: "hi" } as never)).toBe("hi");
    expect(renderLogEntry({ kind: "phase", from: "encounter", to: "reward" } as never)).toBe(
      "phase encounter -> reward",
    );
  });

  it("builds the re-ask and summary messages", () => {
    expect(reAskMessage("the answer was empty.", ["a", "b"])).toBe(
      "Your answer was invalid: the answer was empty. Valid ids: a, b. Answer again with one JSON object.",
    );
    expect(summaryMessage("S", "P")).toBe("## Summary of the run so far\n\nS\n\nP");
  });
});

describe("buildMoveSchema", () => {
  it("offers exactly the given ids and nothing else", () => {
    const { name, schema } = buildMoveSchema(["x", "y"]);
    expect(name).toBe("move");
    expect(schema).toEqual({
      type: "object",
      properties: { actionId: { type: "string", enum: ["x", "y"] } },
      required: ["actionId"],
      additionalProperties: false,
    });
  });
});
