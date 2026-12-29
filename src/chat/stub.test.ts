import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { makeObservation } from "../agent/test-support.js";
import { SUMMARY_NUDGE } from "../agent/prompt.js";
import { ReplSession } from "../repl/session.js";
import { FakeHost, memoryEnvStore, TEST_LIMITS } from "../repl/test-support.js";
import { transformScript } from "../repl/transform.js";
import { AUDIT_MARKER, DIRECTOR_MARKER, MEMORY_SEARCH_MARKER, STUB_DIRECTION, StubModel, SUMMARY_MARKER } from "./stub.js";
import type { ChatDelta, ChatMessage, ChatRequest, ChatResult, ToolSpec } from "./types.js";

// A request with the given messages and tools, as the loop sends one. It does not stream unless the caller says so.
function chatRequest(messages: ChatMessage[], tools: ToolSpec[] = []): ChatRequest {
  return {
    model: "ignored",
    messages,
    reasoningEffort: "high",
    maxOutputTokens: 100,
    temperature: null,
    providerRouting: {},
    tools,
    stream: false,
  };
}

const RUN_CODE_TOOL: ToolSpec = { name: "run_code", description: "Run code.", parameters: { type: "object" } };

// A request that offers run_code, with the given messages (by default a system message and the opening user message).
function runCodeRequest(messages?: ChatMessage[]): ChatRequest {
  const opening: ChatMessage[] = [{ role: "system", content: "sys" }, { role: "user", content: "New run." }];
  return chatRequest(messages ?? opening, [RUN_CODE_TOOL]);
}

// The code of the run_code call of a result.
function codeOf(result: ChatResult): string {
  const call = result.toolCalls[0];
  return call === undefined ? "" : (JSON.parse(call.arguments) as { code: string }).code;
}

// The name of the first call of a result, or undefined when it has none.
function callName(result: ChatResult): string | undefined {
  return result.toolCalls[0]?.name;
}

describe("StubModel", () => {
  it("names itself by kind", () => {
    expect(new StubModel("first", 1).id).toBe("stub:first");
    expect(new StubModel("random", 1).id).toBe("stub:random");
  });

  it("reports zero cost and no prompt tokens, so the loop estimates them", async () => {
    const result = await new StubModel("first", 1).complete(runCodeRequest());
    expect(result.usage.costUsd).toBe(0);
    expect(result.usage.promptTokens).toBe(0);
  });

  it("answers a request that offers no run_code with text and no call", async () => {
    const request = chatRequest([
      { role: "user", content: "1" },
      { role: "user", content: "2" },
    ]);
    const result = await new StubModel("first", 1).complete(request);
    expect(result.content).toBe("stub summary of 2 messages");
    expect(result.toolCalls).toEqual([]);
  });

  it("answers a run_code request whose last message is the summary nudge with text and no call", async () => {
    const request = runCodeRequest([
      { role: "system", content: "sys" },
      { role: "user", content: "summary please" },
      { role: "user", content: SUMMARY_NUDGE },
    ]);
    const result = await new StubModel("random", 1).complete(request);
    expect(result.content).toBe("stub summary of 3 messages");
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBe("stop");
  });

  it("plays a run_code request whose last message only resembles the summary nudge", async () => {
    const request = runCodeRequest([
      { role: "user", content: "Now write the summary as plain text, with no tool call. Then stop." },
    ]);
    expect(callName(await new StubModel("first", 1).complete(request))).toBe("run_code");
  });

  it("reports no provider or generation id", async () => {
    const result = await new StubModel("first", 1).complete(runCodeRequest());
    expect(result.provider).toBeNull();
    expect(result.generationId).toBeNull();
  });

  it("streams its reasoning as two deltas before a run_code call resolves, when the request streams", async () => {
    const deltas: ChatDelta[] = [];
    const result = await new StubModel("first", 1).complete({ ...runCodeRequest(), stream: true }, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas).toEqual([
      { httpAttempt: 1, reasoning: "stub reasoning: ", content: "" },
      { httpAttempt: 1, reasoning: "running code", content: "" },
    ]);
    expect(result.reasoning).toBe("stub reasoning: running code");
    expect(result.content).toBeNull();
    expect(callName(result)).toBe("run_code");
  });

  it("streams a summary's reasoning as its own text", async () => {
    const deltas: ChatDelta[] = [];
    const request: ChatRequest = {
      ...chatRequest([{ role: "user", content: "summarize" }]),
      stream: true,
    };
    const result = await new StubModel("first", 1).complete(request, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas.map((delta) => delta.reasoning)).toEqual(["stub reasoning: ", "writing a summary"]);
    expect(result.reasoning).toBe("stub reasoning: writing a summary");
  });

  it("reports no reasoning and sends no deltas when the request does not stream", async () => {
    const deltas: ChatDelta[] = [];
    const result = await new StubModel("first", 1).complete(runCodeRequest(), undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas).toEqual([]);
    expect(result.reasoning).toBeNull();
  });

  it("resolves when a delta listener throws", async () => {
    const result = await new StubModel("first", 1).complete({ ...runCodeRequest(), stream: true }, undefined, () => {
      throw new Error("listener failed");
    });
    expect(callName(result)).toBe("run_code");
  });
});

describe("StubModel direction and memory search requests", () => {
  // A director request: the director's system prompt, then the run state as a user message.
  function directorRequest(stream = false): ChatRequest {
    return {
      ...chatRequest(
        [
          { role: "system", content: DIRECTOR_MARKER + "\n\nAn agent is playing the game." },
          { role: "user", content: "## Run\nfloor: tavern" },
        ],
        [{ name: "give_direction", description: "Give the direction.", parameters: { type: "object" } }],
      ),
      stream,
    };
  }

  // A memory search request: the filter's system prompt, then the criteria and the notes as a user message.
  function searchRequest(): ChatRequest {
    return chatRequest([
      { role: "system", content: MEMORY_SEARCH_MARKER + ". Answer with only a JSON array." },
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
    const request: ChatRequest = {
      ...directorRequest(),
      messages: [
        { role: "system", content: AUDIT_MARKER + "\n\nAn agent is playing the game." },
        { role: "user", content: "## Memory audit request\n\nCheck the notes." },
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
      messages: [{ role: "system", content: AUDIT_MARKER + "\n\nAn agent is playing the game." }],
    };
    const deltas: ChatDelta[] = [];
    await new StubModel("first", 1).complete(request, undefined, (delta) => {
      deltas.push(delta);
    });
    expect(deltas.map((delta) => delta.reasoning)).toEqual(["stub reasoning: ", "giving an audit"]);
  });

  it("streams the reasoning of a director request as deltas, like a run_code call", async () => {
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
    const request = runCodeRequest([
      { role: "system", content: "Notes say: " + DIRECTOR_MARKER },
      { role: "user", content: "New run." },
    ]);
    expect(callName(await new StubModel("first", 1).complete(request))).toBe("run_code");
  });
});

describe("StubModel run_code", () => {
  it("answers a run_code request with one run_code call that acts on the first action", async () => {
    const result = await new StubModel("first", 1).complete(runCodeRequest());
    expect(result.toolCalls).toEqual([
      { id: "stub-call-1", name: "run_code", arguments: JSON.stringify({ code: "await act(actions[0].id);" }) },
    ]);
    expect(result.finishReason).toBe("tool_calls");
    expect(result.content).toBeNull();
  });

  it("writes random code that picks by a seeded index among the offered actions other than main_menu and try_again", async () => {
    const stub = new StubModel("random", 42);
    const codes: string[] = [];
    for (let count = 0; count < 4; count += 1) {
      codes.push(codeOf(await stub.complete(runCodeRequest())));
    }
    for (const code of codes) {
      expect(code).toContain('const ids = actions.map(a => a.id).filter(id => id !== "main_menu" && id !== "try_again");');
      expect(code).toMatch(/await act\(ids\[\d+ % ids\.length\]\)/);
    }
    expect(new Set(codes).size).toBeGreaterThan(1);
  });

  it("draws the same codes for the same seed", async () => {
    const first = new StubModel("random", 7);
    const second = new StubModel("random", 7);
    for (let count = 0; count < 3; count += 1) {
      expect(codeOf(await first.complete(runCodeRequest()))).toBe(codeOf(await second.complete(runCodeRequest())));
    }
  });

  it("writes code that transforms under the REPL for every kind and every fifth request", async () => {
    const stub = new StubModel("random", 3);
    for (let count = 0; count < 10; count += 1) {
      const code = codeOf(await stub.complete(runCodeRequest()));
      expect(transformScript(code, new Set()).ok).toBe(true);
    }
    const first = codeOf(await new StubModel("first", 1).complete(runCodeRequest()));
    expect(transformScript(first, new Set()).ok).toBe(true);
  });

  it("makes every fifth random run_code request first try to play the first card in hand", async () => {
    const stub = new StubModel("random", 5);
    const codes: string[] = [];
    for (let count = 0; count < 10; count += 1) {
      codes.push(codeOf(await stub.complete(runCodeRequest())));
    }
    const playing = codes.map((code) => code.includes("try { await hand?.[0]?.play(c => (c.options.length > 0 ? 0 : null)); } catch {}\n"));
    expect(playing).toEqual([false, false, false, false, true, false, false, false, false, true]);
    expect(codes[4]).toContain("const ids = actions.map(a => a.id)");
  });

  it("passes the picker callback to the act and the play of a playFirst request, and to no other request's act", async () => {
    const stub = new StubModel("random", 5);
    const codes: string[] = [];
    for (let count = 0; count < 10; count += 1) {
      codes.push(codeOf(await stub.complete(runCodeRequest())));
    }
    for (const [position, code] of codes.entries()) {
      if (position % 5 === 4) {
        expect(code).toMatch(/act\(ids\[\d+ % ids\.length\], c => \(c\.options\.length > 0 \? 0 : null\)\)/);
        expect(code).toContain("play(c => (c.options.length > 0 ? 0 : null))");
      } else {
        expect(code).not.toContain("c =>");
        expect(code).toMatch(/await act\(ids\[\d+ % ids\.length\]\)/);
      }
    }
  });

  it("never plays in the first stub's code", async () => {
    const stub = new StubModel("first", 1);
    for (let count = 0; count < 5; count += 1) {
      expect(codeOf(await stub.complete(runCodeRequest()))).not.toContain("play(");
    }
  });

  it("answers the director and audit markers before it writes code, when the request offers run_code", async () => {
    const director = runCodeRequest([{ role: "system", content: DIRECTOR_MARKER }, { role: "user", content: "review" }]);
    const directed = await new StubModel("random", 1).complete(director);
    expect(directed.toolCalls[0]?.name).toBe("give_direction");
    const audit = runCodeRequest([{ role: "system", content: AUDIT_MARKER }, { role: "user", content: "audit" }]);
    const audited = await new StubModel("first", 1).complete(audit);
    expect(audited.toolCalls[0]?.name).toBe("give_memory_audit");
  });
});

describe("StubModel summary marker", () => {
  it("is the first line of prompts/summarize.md", () => {
    const prompt = readFileSync(new URL("../../prompts/summarize.md", import.meta.url), "utf8");
    expect(prompt.split(/\r?\n/)[0]).toBe(SUMMARY_MARKER);
  });

  it("answers a run_code request whose last message opens with the marker with text and no call", async () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: SUMMARY_MARKER + "\n\nSummarize." },
    ];
    const result = await new StubModel("first", 1).complete(runCodeRequest(messages));
    expect(result.toolCalls).toEqual([]);
    expect(result.content).toContain("stub summary");
  });
});

describe("the random stub's count in the persistent environment", () => {
  it("counts its scripts across sessions on one store: a later session restores the count and adds to it", async () => {
    const store = memoryEnvStore();
    const stub = new StubModel("random", 1);
    const sessions: ReplSession[] = [];
    // A session on the store with one offered action, as the loop gives one. Each session has its own sandbox.
    const open = (): ReplSession => {
      const session = new ReplSession(new FakeHost(makeObservation(1, ["hit"])), TEST_LIMITS, { store, runId: "stub-run" });
      sessions.push(session);
      return session;
    };
    try {
      const first = open();
      for (let run = 0; run < 2; run += 1) {
        const result = await first.runScript(codeOf(await stub.complete(runCodeRequest())));
        expect(result.outcome).toBe("ok");
      }
      expect(store.get("stub_scripts")?.source).toBe("2");

      const second = open();
      const later = await second.runScript(codeOf(await stub.complete(runCodeRequest())));
      expect(later.outcome).toBe("ok");
      expect(store.get("stub_scripts")?.source).toBe("3");
    } finally {
      for (const session of sessions) {
        await session.dispose();
      }
      store.close();
    }
  });
});
