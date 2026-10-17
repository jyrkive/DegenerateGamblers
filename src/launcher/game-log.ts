import type { ChildProcess } from "node:child_process";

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

export function captureGameOutput(child: ChildProcess, writer: GameLogWriter | null): GameOutput {
  let early: string[] | null = [];
  const onText = (stream: GameLogStream, text: string): void => {
    early?.push(text);
    writer?.append(stream, text);
  };
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    onText("stdout", text);
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    onText("stderr", text);
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", (code: number | null) => {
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
