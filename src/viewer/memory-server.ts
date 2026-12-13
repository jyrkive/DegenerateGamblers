import { createServer, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Memory, MemoryLink } from "../memory/types.js";
import { assetRelativePath, contentTypeOf } from "./static.js";

// The memory viewer's HTTP server: its page, the page's assets and the memories as JSON. It binds to 127.0.0.1 only and
// reads the store on every request, so a page left open shows what a running agent saves.

const HOST = "127.0.0.1";

// What /api/memories returns.
export interface MemoryListing {
  // The database file the memories were read from.
  database: string;
  memories: Memory[];
  links: MemoryLink[];
}

export interface MemoryServerOptions {
  port: number;
  // Reads every memory, sorted by path. A throw is answered with a 500.
  list: () => Memory[];
  // Reads every link, sorted by path.
  links: () => MemoryLink[];
  database: string;
  // The built page folder (dist/viewer-web): memories.html at its top, the scripts and styles under assets/.
  webRoot: string;
}

export interface MemoryServer {
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

// Starts the server. Rejects when the port cannot be listened on.
export function startMemoryServer(options: MemoryServerOptions): Promise<MemoryServer> {
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", `http://${HOST}`).pathname;
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "method not allowed");
    } else if (path === "/") {
      void sendFile(res, join(options.webRoot, "memories.html"), "text/html; charset=utf-8", "memory page not built: run npm run build:web");
    } else if (path === "/api/memories") {
      serveMemories(res, options);
    } else if (path.startsWith("/assets/")) {
      const relative = assetRelativePath(path);
      if (relative === null) {
        sendText(res, 404, "not found");
      } else {
        void sendFile(res, join(options.webRoot, "assets", relative), contentTypeOf(relative), "not found");
      }
    } else {
      sendText(res, 404, "not found");
    }
  });
  return new Promise<MemoryServer>((resolve, reject) => {
    const onStartError = (error: NodeJS.ErrnoException): void => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`memory viewer port ${String(options.port)} is already in use on ${HOST}`)
          : new Error(`cannot start the memory viewer on ${HOST}:${String(options.port)}: ${error.message}`),
      );
    };
    server.once("error", onStartError);
    server.listen(options.port, HOST, () => {
      server.off("error", onStartError);
      server.on("error", () => undefined);
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolve({ port, url: `http://${HOST}:${String(port)}/`, close: () => closeServer(server) });
    });
  });
}

function serveMemories(res: ServerResponse, options: MemoryServerOptions): void {
  let listing: MemoryListing;
  try {
    listing = { database: options.database, memories: options.list(), links: options.links() };
  } catch (error: unknown) {
    sendText(res, 500, `cannot read the memories: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const text = JSON.stringify(listing);
  res.writeHead(
    200,
    headers(
      ["Content-Type", "application/json; charset=utf-8"],
      ["Content-Length", String(Buffer.byteLength(text))],
      ["Cache-Control", "no-store"],
    ),
  );
  res.end(text);
}

async function sendFile(res: ServerResponse, file: string, contentType: string, missingText: string): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error: unknown) {
    sendText(res, isMissing(error) ? 404 : 500, isMissing(error) ? missingText : "cannot read the file");
    return;
  }
  res.writeHead(
    200,
    headers(["Content-Type", contentType], ["Content-Length", String(bytes.length)], ["Cache-Control", "no-cache"]),
  );
  res.end(bytes);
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

function isMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "EISDIR" || error.code === "ENOTDIR";
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}
