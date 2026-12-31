import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ViewerEvent } from "./events.js";
import { ViewerHub } from "./hub.js";
import { framePart, sseData, startViewerServer, type ViewerServer } from "./server.js";
import { STREAM_BOUNDARY } from "./multipart.js";

let dir = "";
let webRoot = "";
let runDir = "";
let server: ViewerServer | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-viewer-server-"));
  webRoot = join(dir, "web");
  runDir = join(dir, "run");
  await mkdir(join(webRoot, "assets", "viewer", "web"), { recursive: true });
  await mkdir(join(runDir, "frames"), { recursive: true });
  await writeFile(join(webRoot, "index.html"), "<!doctype html><title>viewer</title>");
  await writeFile(join(webRoot, "assets", "viewer", "web", "app.js"), "console.log(1);");
  await writeFile(join(runDir, "frames", "3.png"), Buffer.from([137, 80, 78, 71]));
});

afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true });
});

// The body of a response as a stream. A response from this server always has one.
function bodyOf(response: Response): ReadableStream<Uint8Array> {
  if (response.body === null) {
    throw new Error("the response has no body");
  }
  return response.body;
}

async function start(hub: ViewerHub): Promise<ViewerServer> {
  server = await startViewerServer({ port: 0, hub, webRoot });
  return server;
}

function notice(seq: number): ViewerEvent {
  return { type: "notice", seq, text: `note ${String(seq)}`, t: 1000 + seq };
}

// Reads a streamed body until the collected bytes contain the marker, then cancels the stream.
async function readUntil(body: ReadableStream<Uint8Array>, marker: Buffer): Promise<Buffer> {
  const reader = body.getReader();
  let collected = Buffer.alloc(0);
  try {
    while (!collected.includes(marker)) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }
      collected = Buffer.concat([collected, Buffer.from(chunk.value)]);
    }
  } finally {
    await reader.cancel();
  }
  return collected;
}

describe("framePart and sseData", () => {
  it("frames a PNG as one multipart part with its length", () => {
    const png = Buffer.from([1, 2, 3, 4, 5]);
    const part = framePart(png);
    const head = `--${STREAM_BOUNDARY}\r\nContent-Type: image/png\r\nContent-Length: 5\r\n\r\n`;
    expect(part.subarray(0, head.length).toString("latin1")).toBe(head);
    expect(part.subarray(head.length)).toEqual(Buffer.concat([png, Buffer.from("\r\n")]));
  });

  it("writes an event as one SSE message on one data line", () => {
    const text = sseData(notice(7));
    expect(text).toBe(`data: ${JSON.stringify(notice(7))}\n\n`);
    expect(text.split("\n").filter((line) => line.startsWith("data: "))).toHaveLength(1);
  });
});

describe("viewer server", () => {
  it("serves the page at / and reports a missing build clearly", async () => {
    const running = await start(new ViewerHub("live"));
    const response = await fetch(running.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<title>viewer</title>");
    await rm(join(webRoot, "index.html"));
    const missing = await fetch(running.url);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("npm run build:web");
  });

  it("binds to 127.0.0.1 and reports the port it got", async () => {
    const running = await start(new ViewerHub("live"));
    expect(running.port).toBeGreaterThan(0);
    expect(running.url).toBe(`http://127.0.0.1:${String(running.port)}/`);
  });

  it("serves files under /assets/ and refuses a path that leaves the folder", async () => {
    const running = await start(new ViewerHub("live"));
    const script = await fetch(`${running.url}assets/viewer/web/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toBe("console.log(1);");
    for (const path of ["assets/../index.html", "assets/%2e%2e/index.html", "assets/..%5cindex.html"]) {
      const response = await fetch(`${running.url}${path}`);
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
  });

  it("reports the session mode", async () => {
    const running = await start(new ViewerHub("replay"));
    const response = await fetch(`${running.url}session`);
    expect(await response.json()).toEqual({ mode: "replay" });
  });

  it("reports the speech volume preference on the session when the server has one", async () => {
    server = await startViewerServer({ port: 0, hub: new ViewerHub("replay"), webRoot, speechVolume: 0.4 });
    const response = await fetch(`${server.url}session`);
    expect(await response.json()).toEqual({ mode: "replay", speechVolume: 0.4 });
  });

  it("serves Max's spoken lines by name only from the current run folder", async () => {
    const hub = new ViewerHub("live");
    const running = await start(hub);
    const before = await fetch(`${running.url}speech/1.wav`);
    expect(before.status).toBe(404);
    await before.arrayBuffer();
    await mkdir(join(runDir, "speech"), { recursive: true });
    await writeFile(join(runDir, "speech", "1.wav"), Buffer.from("RIFF"));
    hub.beginRun(runDir);
    const line = await fetch(`${running.url}speech/1.wav`);
    expect(line.status).toBe(200);
    expect(line.headers.get("content-type")).toBe("audio/wav");
    expect(await line.text()).toBe("RIFF");
    for (const name of ["x.wav", "../1.wav", "1.wav.bak", "1.mp3"]) {
      const response = await fetch(`${running.url}speech/${name}`);
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
  });

  it("serves saved decision frames by name only, from the current run folder", async () => {
    const hub = new ViewerHub("live");
    const running = await start(hub);
    const before = await fetch(`${running.url}frames/3.png`);
    expect(before.status).toBe(404);
    await before.arrayBuffer();
    hub.beginRun(runDir);
    const frame = await fetch(`${running.url}frames/3.png`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get("content-type")).toBe("image/png");
    await frame.arrayBuffer();
    for (const name of ["x.png", "../3.png", "3.jpg", "3.png.bak"]) {
      const response = await fetch(`${running.url}frames/${name}`);
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
  });

  it("refuses methods other than GET and HEAD", async () => {
    const running = await start(new ViewerHub("live"));
    const response = await fetch(running.url, { method: "POST", body: "x" });
    expect(response.status).toBe(405);
    await response.arrayBuffer();
  });

  it("streams the run's events over /events: those so far, then each new one", async () => {
    const hub = new ViewerHub("live");
    hub.publish(notice(1));
    const running = await start(hub);
    const response = await fetch(`${running.url}events`);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const pending = readUntil(bodyOf(response), Buffer.from(sseData(notice(2))));
    hub.publish(notice(2));
    const received = (await pending).toString("utf8");
    expect(received).toContain("retry: 2000");
    expect(received).toContain(sseData(notice(1)));
    expect(received).toContain(sseData(notice(2)));
  });

  it("streams the latest frame first, then each new frame, as multipart parts", async () => {
    const hub = new ViewerHub("live");
    const old = Buffer.from([10, 11, 12]);
    hub.publishFrame(old);
    const running = await start(hub);
    const response = await fetch(`${running.url}stream`);
    expect(response.headers.get("content-type")).toBe(`multipart/x-mixed-replace; boundary=${STREAM_BOUNDARY}`);
    expect(await readUntil(bodyOf(response), framePart(old))).toEqual(framePart(old));
  });

  it("delivers a new frame to a connected stream", async () => {
    const hub = new ViewerHub("live");
    const running = await start(hub);
    const response = await fetch(`${running.url}stream`);
    const next = Buffer.from([30, 31, 32]);
    const pending = readUntil(bodyOf(response), framePart(next));
    hub.publishFrame(next);
    expect(await pending).toEqual(framePart(next));
  });

  it("rejects a port that is already in use, naming the port", async () => {
    const first = await start(new ViewerHub("live"));
    const attempt = startViewerServer({ port: first.port, hub: new ViewerHub("live"), webRoot });
    await expect(attempt).rejects.toThrow(`viewer port ${String(first.port)} is already in use on 127.0.0.1`);
  });
});
