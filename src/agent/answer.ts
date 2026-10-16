import { z } from "zod";

export type AnswerParse = { ok: true; actionId: string } | { ok: false; error: string };

const answerSchema = z
  .object({
    actionId: z.string(),
  })
  .strict();

// Parses the model's text answer. The first balanced JSON object in the text wins, so code fences and prose around
// it are skipped. The action id must be one of the offered ids. The error is one sentence; the re-ask adds the ids.
export function parseAnswer(content: string | null, legalIds: readonly string[]): AnswerParse {
  if (content === null || content.trim() === "") {
    return { ok: false, error: "the answer was empty." };
  }
  const json = firstJsonObject(content);
  if (json === undefined) {
    return { ok: false, error: "the answer contained no JSON object." };
  }
  const parsed = answerSchema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, error: 'the answer must be {"actionId": string} with no other keys.' };
  }
  const { actionId } = parsed.data;
  if (!legalIds.includes(actionId)) {
    return { ok: false, error: `actionId "${actionId}" is not offered.` };
  }
  return { ok: true, actionId };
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
