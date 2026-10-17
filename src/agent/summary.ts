import { parseMemoryOps } from "../memory/ops.js";
import type { MemoryOpParse } from "../memory/types.js";

// The memory block a summary reply may start with (architecture.md section 5.1): a fenced block marked `memory` that
// holds a JSON list of memory ops, the same list an answer's `memory` carries.
const BLOCK_OPEN = /```memory(?![A-Za-z0-9_-])/;
const FENCE = "```";

export interface SummaryParse {
  // The summary without the memory block, trimmed. Empty when nothing else is left.
  text: string;
  // The block's ops, checked as an answer's ops are; a malformed block is one error entry. Empty when there is no block.
  memory: MemoryOpParse[];
}

// Splits a summary reply into the summary and its memory block. Only the first block counts; any text before or after
// it stays in the summary. A block with no closing fence runs to the end of the reply. With memory off (memoryOn false)
// nothing is parsed: the reply is the summary as it is.
export function parseSummaryReply(content: string, memoryOn: boolean): SummaryParse {
  const open = memoryOn ? BLOCK_OPEN.exec(content) : null;
  if (open === null) {
    return { text: content.trim(), memory: [] };
  }
  const bodyStart = open.index + open[0].length;
  const closeAt = content.indexOf(FENCE, bodyStart);
  const bodyEnd = closeAt === -1 ? content.length : closeAt;
  const blockEnd = closeAt === -1 ? content.length : closeAt + FENCE.length;
  return {
    text: `${content.slice(0, open.index)}${content.slice(blockEnd)}`.trim(),
    memory: parseBlock(content.slice(bodyStart, bodyEnd)),
  };
}

// The block's body as ops: a JSON list checked by parseMemoryOps. Anything else is one error entry for the whole block.
function parseBlock(body: string): MemoryOpParse[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return [blockError(`not valid JSON: ${reason}`)];
  }
  if (!Array.isArray(json)) {
    return [blockError("it must be a JSON list of ops")];
  }
  return parseMemoryOps(json);
}

function blockError(reason: string): MemoryOpParse {
  return { ok: false, op: "", path: "", error: `memory block: ${reason}` };
}
