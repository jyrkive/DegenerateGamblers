import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Memory, MemoryLink } from "../memory/types.js";
import { startMemoryServer, type MemoryListing, type MemoryServer } from "./memory-server.js";

let dir = "";
let server: MemoryServer | null = null;

const note: Memory = {
  path: "foes/bard",
  title: "Bard",
  text: "Plays the Ace early.",
  conditions: [{ kind: "foe_offered", id: "bard" }],
  createdAt: "2026-10-18T10:00:00.000Z",
  updatedAt: "2026-10-18T10:00:00.000Z",
  authorRunId: "run-1",
  authorModel: "test-model",
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dndg-memory-server-"));
  await mkdir(join(dir, "assets", "viewer", "web"), { recursive: true });
  await writeFile(join(dir, "memories.html"), "<!doctype html><title>memories</title>");
  await writeFile(join(dir, "assets", "viewer", "web", "memories.js"), "console.log(1);");
});

afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true });
});

async function start(list: () => Memory[], links: () => MemoryLink[] = () => []): Promise<MemoryServer> {
  server = await startMemoryServer({ port: 0, list, links, database: "data/memory.sqlite", webRoot: dir });
  return server;
}

describe("startMemoryServer", () => {
  it("serves the page and its assets", async () => {
    const { url } = await start(() => []);
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const script = await fetch(`${url}assets/viewer/web/memories.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect((await fetch(`${url}assets/%2e%2e/memories.html`)).status).toBe(404);
  });

  it("lists the memories as JSON and reads the store on every request", async () => {
    let memories = [note];
    const { url } = await start(() => memories);
    const first = (await (await fetch(`${url}api/memories`)).json()) as MemoryListing;
    expect(first).toEqual({ database: "data/memory.sqlite", memories: [note], links: [] });
    memories = [];
    const second = (await (await fetch(`${url}api/memories`)).json()) as MemoryListing;
    expect(second.memories).toEqual([]);
  });

  it("lists the links with the memories", async () => {
    const link: MemoryLink = {
      path: "shops/slot",
      target: "events/slot",
      title: "Slot",
      conditions: [],
      createdAt: "2026-10-18T11:00:00.000Z",
    };
    const { url } = await start(() => [note], () => [link]);
    const listing = (await (await fetch(`${url}api/memories`)).json()) as MemoryListing;
    expect(listing.links).toEqual([link]);
    expect(listing.memories).toEqual([note]);
  });

  it("answers a failing store with a 500 and other methods with a 405", async () => {
    const { url } = await start(() => {
      throw new Error("database is locked");
    });
    const failed = await fetch(`${url}api/memories`);
    expect(failed.status).toBe(500);
    expect(await failed.text()).toContain("database is locked");
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${url}nothing`)).status).toBe(404);
  });

  it("rejects when the port is taken", async () => {
    const { port } = await start(() => []);
    await expect(startMemoryServer({ port, list: () => [], links: () => [], database: "x", webRoot: dir })).rejects.toThrow(
      /already in use/,
    );
  });
});
