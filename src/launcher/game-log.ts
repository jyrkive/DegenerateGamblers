import type { ChildProcess } from "node:child_process";
import { createHeadlessNoiseFilter, type LogFilter } from "./headless-noise.js";

// The game's stdout and stderr are piped to the launcher, which drains both at all times, so the game never blocks on
// a full pipe. Each chunk goes to a GameLogWriter when the caller gives one (the log database does), and the early
// text stays in memory for the script-error check that follows the handshake.

export type GameLogStream = "stdout" | "stderr";

// One game process's log. The id is the game log's id in the database.
export interface GameLogWriter {
  readonly id: string;
  append(stream: GameLogStream, text: string): void;
  // Called once the game has exited, with its exit code (null when it had none).
  finish(exitCode: number | null): void;
}

// Opens the writer for a game process that starts now.
export type GameLogOpener = (startedAt: Date) => GameLogWriter;

export interface GameOutput {
  // The text received so far, until stopEarly is called.
  earlyText(): string;
  stopEarly(): void;
  // Resolves when the process has closed its streams and the writer has been finished.
  readonly closed: Promise<void>;
}

// A headless game's boot error is dropped from what the writer stores (see headless-noise.ts). The early text is not
// filtered, so the script-error check sees the output as the game wrote it.
export function captureGameOutput(
  child: ChildProcess,
  writer: GameLogWriter | null,
  options: { headless?: boolean } = {},
): GameOutput {
  const filters: Record<GameLogStream, LogFilter> | null = options.headless === true
    ? { stdout: createHeadlessNoiseFilter(), stderr: createHeadlessNoiseFilter() }
    : null;
  let early: string[] | null = [];
  const onText = (stream: GameLogStream, text: string): void => {
    early?.push(text);
    const stored = filters === null ? text : filters[stream].push(text);
    if (stored !== "") {
      writer?.append(stream, stored);
    }
  };
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    onText("stdout", text);
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    onText("stderr", text);
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", (code: number | null) => {
      if (filters !== null) {
        for (const stream of ["stdout", "stderr"] as const) {
          const remaining = filters[stream].end();
          if (remaining !== "") {
            writer?.append(stream, remaining);
          }
        }
      }
      writer?.finish(code);
      resolve();
    });
  });
  return {
    earlyText: () => (early ?? []).join(""),
    stopEarly: () => {
      early = null;
    },
    closed,
  };
}
