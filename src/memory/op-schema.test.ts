import { describe, expect, it } from "vitest";
import { memoryOpsValueSchema } from "./op-schema.js";
import { MEMORY_OP_NAMES } from "./types.js";

interface PropertySchema {
  type?: unknown;
  enum?: unknown[];
}

interface OpShape {
  type: string;
  properties: Record<string, PropertySchema>;
  required: string[];
  additionalProperties: boolean;
}

// The op shapes inside the memory value schema: its second anyOf branch is the array of ops.
function opShapes(): OpShape[] {
  const value = memoryOpsValueSchema() as { anyOf: { type: string; items?: { anyOf: OpShape[] } }[] };
  const array = value.anyOf.find((branch) => branch.type === "array");
  return array?.items?.anyOf ?? [];
}

function opNameOf(shape: OpShape): unknown {
  return shape.properties.op?.enum?.[0];
}

describe("memoryOpsValueSchema", () => {
  // The schema is the legacy replay tool's: the link op came later, and only scripts have it.
  it("has one strict shape per op name but link, in the order of MEMORY_OP_NAMES", () => {
    const shapes = opShapes();
    expect(shapes.map(opNameOf)).toEqual(MEMORY_OP_NAMES.filter((name) => name !== "link"));
    for (const shape of shapes) {
      expect(shape.type).toBe("object");
      expect(shape.additionalProperties).toBe(false);
      expect(shape.required).toEqual(Object.keys(shape.properties));
    }
  });

  it("gives every shape a pattern property, null unless the shape is a list", () => {
    for (const shape of opShapes()) {
      if (opNameOf(shape) === "list") {
        expect(shape.properties.pattern).toEqual({ type: ["string", "null"] });
      } else {
        expect(shape.properties.pattern).toEqual({ type: "null" });
      }
    }
  });

  it("gives the list shape a path that may be empty, and null for the fields a list does not use", () => {
    const list = opShapes().find((shape) => opNameOf(shape) === "list");
    expect(list?.properties.path).toEqual({ type: "string" });
    expect(list?.properties.title).toEqual({ type: "null" });
    expect(list?.properties.conditions).toEqual({ type: "null" });
    expect(list?.properties.old).toEqual({ type: "null" });
  });

  it("keeps the other op shapes' own fields", () => {
    const shapes = opShapes();
    const named = (name: string): OpShape | undefined => shapes.find((shape) => opNameOf(shape) === name);
    expect(named("save")?.properties.title).toEqual({ type: "string" });
    expect(named("save")?.properties.conditions).toMatchObject({ type: "array" });
    expect(named("edit")?.properties.old).toEqual({ type: "string" });
    expect(named("conditions")?.properties.add).toMatchObject({ anyOf: [{ type: "null" }, { type: "array" }] });
    expect(named("delete")?.properties.pattern).toEqual({ type: "null" });
    expect(named("load")?.properties.pattern).toEqual({ type: "null" });
  });
});
