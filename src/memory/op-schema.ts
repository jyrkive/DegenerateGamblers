import { CONDITION_KINDS } from "./types.js";

// The JSON Schema of the memory ops an answer may carry (architecture.md section 5.7). Only the legacy choose_action
// tool (src/agent/replay-legacy.ts, kept for replay-decision) offers it, as the shape of its memory argument.

// One memory op's shape in strict mode: every property is required, and the ones an op does not use are null.
function memoryOpShape(op: string, used: Record<string, object>): object {
  const properties: Record<string, object> = {
    op: { type: "string", enum: [op] },
    path: { type: "string" },
    title: { type: "null" },
    text: { type: "null" },
    conditions: { type: "null" },
    add: { type: "null" },
    remove: { type: "null" },
    old: { type: "null" },
    new: { type: "null" },
    pattern: { type: "null" },
    ...used,
  };
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const CONDITION_SHAPE = {
  type: "object",
  properties: {
    kind: { type: "string", enum: [...CONDITION_KINDS] },
    id: { type: ["string", "null"] },
  },
  required: ["kind", "id"],
  additionalProperties: false,
};

// The add and remove lists of a conditions op are optional: null when left out.
const NULLABLE_CONDITIONS = { anyOf: [{ type: "null" }, { type: "array", items: CONDITION_SHAPE }] };

const MEMORY_OP_SHAPES: readonly object[] = [
  memoryOpShape("save", {
    title: { type: "string" },
    text: { type: "string" },
    conditions: { type: "array", items: CONDITION_SHAPE },
  }),
  memoryOpShape("edit", { old: { type: "string" }, new: { type: "string" } }),
  memoryOpShape("conditions", { add: NULLABLE_CONDITIONS, remove: NULLABLE_CONDITIONS }),
  memoryOpShape("delete", {}),
  memoryOpShape("load", {}),
  memoryOpShape("list", { pattern: { type: ["string", "null"] } }),
];

// The value of an answer's memory field: null for none, or a list of the op shapes.
export function memoryOpsValueSchema(): object {
  return { anyOf: [{ type: "null" }, { type: "array", items: { anyOf: [...MEMORY_OP_SHAPES] } }] };
}
