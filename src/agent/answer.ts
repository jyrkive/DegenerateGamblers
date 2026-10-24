import { z } from "zod";
import type { ToolCall } from "../chat/types.js";
import { parseMemoryOps } from "../memory/ops.js";
import type { MemoryOpParse } from "../memory/types.js";
import { CHOOSE_ACTION } from "./tool.js";

export type AnswerParse = { ok: true; actionId: string; memory: MemoryOpParse[] } | { ok: false; error: string };

// The answer a tool-mode reply gave, with the call that carried it.
export type ToolAnswerParse =
  | { ok: true; call: ToolCall; actionId: string; memory: MemoryOpParse[] }
  | { ok: false; error: string };

const SHAPE_ERROR = 'the answer must be {"actionId": string, "memory"?: [ops]} with no other keys.';

// "memory" is optional and checked op by op in parseMemoryOps, so it is taken as is here.
const answerSchema = z
  .object({
    actionId: z.string(),
    memory: z.unknown().optional(),
  })
  .strict();

// Parses the model's text answer. The first balanced JSON object in the text wins, so code fences and prose around
// it are skipped. The action id must be one of the offered ids. The memory ops are parsed too, but a malformed op never
// fails the answer: it comes back as an error entry. The error is one sentence; the re-ask adds the ids.
export function parseAnswer(content: string | null, legalIds: readonly string[]): AnswerParse {
  if (content === null || content.trim() === "") {
    return { ok: false, error: "the answer was empty." };
  }
  const json = firstJsonObject(content);
  if (json === undefined) {
    return { ok: false, error: "the answer contained no JSON object." };
  }
  return parseAnswerObject(json, legalIds);
}

// Checks an answer object: the same shape and memory rules whether it came from the reply text or from a tool call's
// arguments. The error is one sentence; the re-ask adds the ids.
export function parseAnswerObject(value: unknown, legalIds: readonly string[]): AnswerParse {
  const parsed = answerSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, error: SHAPE_ERROR };
  }
  const { actionId } = parsed.data;
  if (!legalIds.includes(actionId)) {
    return { ok: false, error: `actionId "${actionId}" is not offered.` };
  }
  return { ok: true, actionId, memory: parseMemoryOps(parsed.data.memory) };
}

// Parses a tool-mode reply. Exactly one choose_action call is the answer; its arguments are checked as a JSON answer
// object, so the action id and the memory ops follow the same rules as in JSON mode. Every error is one sentence.
export function parseToolAnswer(calls: readonly ToolCall[], legalIds: readonly string[]): ToolAnswerParse {
  if (calls.length === 0) {
    return { ok: false, error: "the answer contained no tool call." };
  }
  if (calls.length > 1) {
    return {
      ok: false,
      error: `the answer contained ${String(calls.length)} tool calls; call ${CHOOSE_ACTION} exactly once.`,
    };
  }
  const call = calls[0];
  if (call === undefined) {
    return { ok: false, error: "the answer contained no tool call." };
  }
  if (call.name !== CHOOSE_ACTION) {
    return { ok: false, error: `the answer called "${call.name}"; call ${CHOOSE_ACTION}.` };
  }
  let argumentsValue: unknown;
  try {
    argumentsValue = JSON.parse(call.arguments);
  } catch {
    return { ok: false, error: `the ${CHOOSE_ACTION} arguments were not valid JSON.` };
  }
  if (typeof argumentsValue !== "object" || argumentsValue === null || Array.isArray(argumentsValue)) {
    return { ok: false, error: `the ${CHOOSE_ACTION} arguments were not a JSON object.` };
  }
  const parsed = parseAnswerObject(argumentsValue, legalIds);
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, call, actionId: parsed.actionId, memory: parsed.memory };
}

// Returns the first balanced {...} span that parses as a JSON object, or undefined. Strings and escapes are tracked
// so braces inside string values do not confuse the scan.
function firstJsonObject(text: string): unknown {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = matchingBrace(text, start);
    if (end === -1) {
      continue;
    }
    const parsed = tryParse(text.slice(start, end + 1));
    if (parsed !== undefined && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
