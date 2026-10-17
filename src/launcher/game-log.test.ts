import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { LogStore } from "../logs/store.js";
import { captureGameOutput, type GameLogWriter } from "./game-log.js";

const START = new Date("2026-10-16T08:30:03Z");

// A child process with piped stdout and stderr, which the test writes to as the game would.
function fakeChild(): { child: ChildProcess; stdout: PassThrough; stderr: PassThrough } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  return { child: child as unknown as ChildProcess, stdout, stderr };
}

// Ends both streams and waits until they have delivered everything written to them.
async function endStreams(stdout: PassThrough, stderr: PassThrough): Promise<void> {
  const ended = Promise.all([once(stdout, "end"), once(stderr, "end")]);
  stdout.end();
  stderr.end();
  await ended;
}

function recordingWriter(): { writer: GameLogWriter; appended: [string, string][]; finished: (number | null)[] } {
  const appended: [string, string][] = [];
  const finished: (number | null)[] = [];
  const writer: GameLogWriter = {
    id: "game-test",
    append: (stream, text) => {
      appended.push([stream, text]);
    },
    finish: (exitCode) => {
      finished.push(exitCode);
    },
  };
  return { writer, appended, finished };
}

describe("captureGameOutput", () => {
  it("passes each chunk to the writer with its stream, and keeps the early text until stopEarly", async () => {
    const { child, stdout, stderr } = fakeChild();
    const { writer, appended } = recordingWriter();
    const output = captureGameOutput(child, writer);

    stdout.write("a\n");
    stderr.write("b\n");
    stdout.write("c\n");
    await endStreams(stdout, stderr);

    expect(appended.filter(([stream]) => stream === "stdout").map(([, text]) => text)).toEqual(["a\n", "c\n"]);
    expect(appended).toContainEqual(["stderr", "b\n"]);
    expect(output.earlyText().split("\n").sort()).toEqual(["", "a", "b", "c"]);

    output.stopEarly();
    expect(output.earlyText()).toBe("");
  });

  it("records the exit code of the process once it closes", async () => {
    const { child, stdout, stderr } = fakeChild();
    const { writer, finished } = recordingWriter();
    const output = captureGameOutput(child, writer);

    await endStreams(stdout, stderr);
    child.emit("close", 7);
    await output.closed;
    expect(finished).toEqual([7]);
  });

  it("keeps the early text without a writer", async () => {
    const { child, stdout, stderr } = fakeChild();
    const output = captureGameOutput(child, null);

    stdout.write("x");
    await endStreams(stdout, stderr);
    child.emit("close", null);
    await output.closed;
    expect(output.earlyText()).toBe("x");
  });

  it("writes the output and the exit code of the process to the log database", async () => {
    const { child, stdout, stderr } = fakeChild();
    const store = LogStore.open(":memory:", []);
    const writer = store.openGameLog(null, START);
    const output = captureGameOutput(child, writer);

    stdout.write("one\n");
    stdout.write("two\n");
    await endStreams(stdout, stderr);
    child.emit("close", 0);
    await output.closed;

    expect(store.readGameLogText(writer.id)).toBe("one\ntwo\n");
    expect(store.readGameLog(writer.id)).toMatchObject({ exitCode: 0, runId: null });
    store.close();
  });
});
