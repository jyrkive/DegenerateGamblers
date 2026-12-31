import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { OutgoingHttpHeaders } from "node:http";
import type { LiveViewerEvent } from "./events.js";
import type { ViewerHub } from "./hub.js";
import { STREAM_BOUNDARY } from "./multipart.js";
import { assetRelativePath, contentTypeOf } from "./static.js";

// The viewer's HTTP server: the page, its assets, the game frame stream, the event stream and saved decision frames.
// It binds to 127.0.0.1 only.

const HOST = "127.0.0.1";
const HEARTBEAT_MS = 15_000;
const RETRY_MS = 2000;
const FRAME_NAME = /^\d+\.png$/;
const SPEECH_NAME = /^\d+\.wav$/;

export interface ViewerServerOptions {
  port: number;
  hub: ViewerHub;
  // The built page folder (dist/viewer-web): index.html at its top, the scripts and styles under assets/.
  webRoot: string;
  // The viewer's speech playback volume preference (speech.volume from the config in effect when the server
  // starts): reported on /session, absent when the server has no preference (the page plays at full volume).
  // A preference, not run data: it is never stored on an event, and replay takes it from the current config.
  speechVolume?: number;
}

export interface ViewerServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

// Starts the server. Rejects when the port cannot be listened on (taken or any other listen error).
export function startViewerServer(options: ViewerServerOptions): Promise<ViewerServer> {
  const server = createServer((req, res) => {
    handleRequest(req, res, options);
  });
  return new Promise<ViewerServer>((resolve, reject) => {
    const onStartError = (error: NodeJS.ErrnoException): void => {
      reject(listenError(error, options.port));
    };
    server.once("error", onStartError);
    server.listen(options.port, HOST, () => {
      server.off("error", onStartError);
      // Errors after startup belong to one connection; the server keeps serving.
      server.on("error", () => undefined);
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolve({
        port,
        url: `http://${HOST}:${String(port)}/`,
        close: () => closeServer(server),
      });
    });
  });
}

// One multipart part of /stream: the boundary, the PNG headers and the PNG bytes.
export function framePart(png: Uint8Array): Buffer {
  const head = Buffer.from(
    `--${STREAM_BOUNDARY}\r\nContent-Type: image/png\r\nContent-Length: ${String(png.length)}\r\n\r\n`,
    "latin1",
  );
  return Buffer.concat([head, png, Buffer.from("\r\n", "latin1")]);
}

// One Server-Sent Events message carrying an event as JSON on a single data line.
export function sseData(event: LiveViewerEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function handleRequest(req: IncomingMessage, res: ServerResponse, options: ViewerServerOptions): void {
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    sendText(res, 405, "method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
  if (path === "/") {
    void sendFile(res, join(options.webRoot, "index.html"), "text/html; charset=utf-8", "viewer page not built: run npm run build:web");
    return;
  }
  if (path === "/session") {
    sendJson(res, { mode: options.hub.mode, ...(options.speechVolume === undefined ? {} : { speechVolume: options.speechVolume }) });
    return;
  }
  if (path === "/events") {
    serveEvents(res, options.hub);
    return;
  }
  if (path === "/stream") {
    serveStream(res, options.hub);
    return;
  }
  if (path.startsWith("/assets/")) {
    const relative = assetRelativePath(path);
    if (relative === null) {
      sendText(res, 404, "not found");
      return;
    }
    void sendFile(res, join(options.webRoot, "assets", relative), contentTypeOf(relative), "not found");
    return;
  }
  if (path.startsWith("/frames/")) {
    serveFrame(res, path.slice("/frames/".length), options.hub);
    return;
  }
  if (path.startsWith("/speech/")) {
    serveSpeech(res, path.slice("/speech/".length), options.hub);
    return;
  }
  sendText(res, 404, "not found");
}

// The run's event log: the current run's events so far, then every new event, until the page disconnects.
function serveEvents(res: ServerResponse, hub: ViewerHub): void {
  res.writeHead(
    200,
    headers(
      ["Content-Type", "text/event-stream; charset=utf-8"],
      ["Cache-Control", "no-cache"],
      ["Connection", "keep-alive"],
    ),
  );
  res.write(`retry: ${String(RETRY_MS)}\n\n`);
  for (const event of hub.snapshot()) {
    res.write(sseData(event));
  }
  res.flushHeaders();
  const unsubscribe = hub.subscribeEvents((event) => {
    safeWrite(res, sseData(event));
  });
  const heartbeat = setInterval(() => {
    safeWrite(res, ": keep-alive\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();
  res.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}

// The game frames as a multipart/x-mixed-replace stream. A client gets the latest frame at once, then each new one. A
// client that has not drained its socket misses the frames it cannot take; nothing is buffered for it.
function serveStream(res: ServerResponse, hub: ViewerHub): void {
  res.writeHead(
    200,
    headers(
      ["Content-Type", `multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`],
      ["Cache-Control", "no-store"],
      ["Connection", "keep-alive"],
    ),
  );
  const latest = hub.latestFrame();
  if (latest !== null) {
    res.write(framePart(latest));
  }
  res.flushHeaders();
  const unsubscribe = hub.subscribeFrames((png) => {
    if (res.writableNeedDrain) {
      return;
    }
    safeWrite(res, framePart(png));
  });
  res.on("close", unsubscribe);
}

// A decision's saved frame: frames/<seq>.png in the current run folder.
function serveFrame(res: ServerResponse, name: string, hub: ViewerHub): void {
  const directory = hub.runDirectory;
  if (directory === null || !FRAME_NAME.test(name)) {
    sendText(res, 404, "not found");
    return;
  }
  void sendFile(res, join(directory, "frames", name), "image/png", "frame not found", "no-cache");
}

// One of Max's spoken lines: speech/<n>.wav in the current run folder.
function serveSpeech(res: ServerResponse, name: string, hub: ViewerHub): void {
  const directory = hub.runDirectory;
  if (directory === null || !SPEECH_NAME.test(name)) {
    sendText(res, 404, "not found");
    return;
  }
  void sendFile(res, join(directory, "speech", name), "audio/wav", "speech not found", "no-cache");
}

async function sendFile(
  res: ServerResponse,
  file: string,
  contentType: string,
  missingText: string,
  cacheControl = "no-cache",
): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error: unknown) {
    if (isMissing(error)) {
      sendText(res, 404, missingText);
      return;
    }
    sendText(res, 500, "cannot read the file");
    return;
  }
  res.writeHead(
    200,
    headers(["Content-Type", contentType], ["Content-Length", String(bytes.length)], ["Cache-Control", cacheControl]),
  );
  res.end(bytes);
}

function sendJson(res: ServerResponse, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(
    200,
    headers(
      ["Content-Type", "application/json; charset=utf-8"],
      ["Content-Length", String(Buffer.byteLength(text))],
      ["Cache-Control", "no-cache"],
    ),
  );
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(
    status,
    headers(["Content-Type", "text/plain; charset=utf-8"], ["Content-Length", String(Buffer.byteLength(text))]),
  );
  res.end(text);
}

// Header names are fixed by HTTP, so they are passed as pairs rather than as object keys.
function headers(...pairs: [string, string][]): OutgoingHttpHeaders {
  return Object.fromEntries(pairs);
}

function safeWrite(res: ServerResponse, chunk: string | Buffer): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  res.write(chunk);
}

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "EISDIR" || error.code === "ENOTDIR";
}

function listenError(error: NodeJS.ErrnoException, port: number): Error {
  if (error.code === "EADDRINUSE") {
    return new Error(`viewer port ${String(port)} is already in use on ${HOST}`);
  }
  return new Error(`cannot start the viewer on ${HOST}:${String(port)}: ${error.message}`);
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}
