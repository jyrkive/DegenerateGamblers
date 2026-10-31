import { z } from "zod";

// The prefix of the line the bridge prints once per perf window (bridge/Perf.gd), followed by one JSON object.
export const PERF_PREFIX = "HARNESS_PERF ";

// The bridge's field names are snake_case (docs/architecture.md section 5.5 N). The naming rule rejects snake_case
// property names in an object literal, so the snake_case keys are spelled once here and used as computed keys.
const KEY = {
  avgUs: "avg_us",
  maxUs: "max_us",
  avgMs: "avg_ms",
  maxMs: "max_ms",
  deltaAvgMs: "delta_avg_ms",
  deltaMaxMs: "delta_max_ms",
  bridgeMs: "bridge_ms",
  fpsEngine: "fps_engine",
  processMs: "process_ms",
  physicsMs: "physics_ms",
  drawCalls: "draw_calls",
  renderObjects: "render_objects",
  videoMem: "video_mem",
  encodeAvgMs: "encode_avg_ms",
  encodeMaxMs: "encode_max_ms",
  pngAvgBytes: "png_avg_bytes",
  sendAvgUs: "send_avg_us",
} as const;

const nullableNumber = z.number().nullable();
const sectionSchema = z.object({ [KEY.avgUs]: z.number(), [KEY.maxUs]: z.number() });
const requestSchema = z.object({ n: z.number(), [KEY.avgMs]: nullableNumber, [KEY.maxMs]: nullableNumber });
const pilesSchema = z.object({ hand: z.number(), draw: z.number(), play: z.number(), discard: z.number() });
const captureSchema = z.object({
  readbacks: z.number(),
  unchanged: z.number(),
  sent: z.number(),
  dropped: z.number(),
  [KEY.encodeAvgMs]: nullableNumber,
  [KEY.encodeMaxMs]: nullableNumber,
  [KEY.pngAvgBytes]: nullableNumber,
  [KEY.sendAvgUs]: nullableNumber,
});
const windowSchema = z.object({
  t: z.number(),
  frames: z.number(),
  [KEY.deltaAvgMs]: nullableNumber,
  [KEY.deltaMaxMs]: nullableNumber,
  [KEY.bridgeMs]: z.object({ avg: nullableNumber, max: nullableNumber }),
  sections: z.record(z.string(), sectionSchema),
  requests: z.record(z.string(), requestSchema),
  capture: captureSchema,
  ctx: z.object({
    phase: z.string(),
    handler: z.string(),
    deck: z.number(),
    player: pilesSchema,
    opponent: pilesSchema,
  }),
  [KEY.fpsEngine]: z.number(),
  [KEY.processMs]: z.number(),
  [KEY.physicsMs]: z.number(),
  nodes: z.number(),
  objects: z.number(),
  [KEY.drawCalls]: z.number(),
  [KEY.renderObjects]: z.number(),
  [KEY.videoMem]: z.number(),
});

export type PerfWindow = z.infer<typeof windowSchema>;

export interface PerfLog {
  readonly windows: readonly PerfWindow[];
  // Lines that carry the prefix but are not a complete window (bad JSON, or a field missing or of the wrong type).
  readonly malformed: number;
}

export interface SectionTotal {
  readonly name: string;
  readonly avgUs: number;
  readonly maxUs: number;
}

export interface RequestTotal {
  readonly method: string;
  readonly calls: number;
  readonly totalMs: number;
  readonly avgMs: number;
  readonly maxMs: number;
}

// Reads every perf line in a game log's text. Lines without the prefix are not perf lines and are skipped.
export function parsePerfLines(text: string): PerfLog {
  const windows: PerfWindow[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    const at = line.indexOf(PERF_PREFIX);
    if (at === -1) {
      continue;
    }
    const parsed = parseWindow(line.slice(at + PERF_PREFIX.length));
    if (parsed === null) {
      malformed += 1;
    } else {
      windows.push(parsed);
    }
  }
  return { windows, malformed };
}

function parseWindow(json: string): PerfWindow | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  const result = windowSchema.safeParse(value);
  return result.success ? result.data : null;
}

// Each section over the whole run: its time per process frame (the windows' means, weighted by their frames) and the
// largest time any one frame took in it.
export function sectionTotals(windows: readonly PerfWindow[]): SectionTotal[] {
  const names = new Set<string>();
  for (const entry of windows) {
    for (const name of Object.keys(entry.sections)) {
      names.add(name);
    }
  }
  const totals: SectionTotal[] = [];
  for (const name of names) {
    let weighted = 0;
    let frames = 0;
    let maxUs = 0;
    for (const entry of windows) {
      const section = entry.sections[name];
      if (section === undefined) {
        continue;
      }
      weighted += section.avg_us * entry.frames;
      frames += entry.frames;
      maxUs = Math.max(maxUs, section.max_us);
    }
    totals.push({ name, avgUs: frames === 0 ? 0 : weighted / frames, maxUs });
  }
  return totals.sort((a, b) => b.avgUs - a.avgUs || a.name.localeCompare(b.name));
}

// Each request method over the run, costliest first. Times are wall time from dispatch to response, so wait and act
// include the frames they waited for.
export function requestTotals(windows: readonly PerfWindow[]): RequestTotal[] {
  const rows = new Map<string, { calls: number; totalMs: number; maxMs: number }>();
  for (const entry of windows) {
    for (const [method, request] of Object.entries(entry.requests)) {
      const row = rows.get(method) ?? { calls: 0, totalMs: 0, maxMs: 0 };
      row.calls += request.n;
      row.totalMs += request.n * (request.avg_ms ?? 0);
      row.maxMs = Math.max(row.maxMs, request.max_ms ?? 0);
      rows.set(method, row);
    }
  }
  return [...rows]
    .map(([method, row]) => ({
      method,
      calls: row.calls,
      totalMs: row.totalMs,
      avgMs: row.calls === 0 ? 0 : row.totalMs / row.calls,
      maxMs: row.maxMs,
    }))
    .sort((a, b) => b.totalMs - a.totalMs || a.method.localeCompare(b.method));
}

// The report for one run's perf lines: a header, a line per window, the sections and the requests over the run, and the
// capture and engine figures. Returns the text to print.
export function formatPerfReport(log: PerfLog): string {
  if (log.windows.length === 0) {
    return `no ${PERF_PREFIX.trim()} lines in the game log (malformed lines: ${String(log.malformed)})`;
  }
  const windows = log.windows;
  const first = windows[0];
  const sections = sectionTotals(windows);
  const frames = windows.reduce((sum, entry) => sum + entry.frames, 0);
  const lines = [
    `${PERF_PREFIX.trim()}: ${String(windows.length)} windows, ${String(frames)} process frames, malformed lines: ${String(log.malformed)}`,
    "",
    engineLine(windows),
    captureLine(windows),
    "",
    "windows",
    table(
      ["since (s)", "fps", "frame ms avg/max", "bridge ms avg/max", "readback/unch/sent/drop", "deck", "player h/d/p/x", "foe h/d/p/x", "phase", "handler"],
      windows.map((entry) => [
        first === undefined ? "-" : ((entry.t - first.t) / 1000).toFixed(1),
        fixed(entry.fps_engine, 0),
        `${fixed(entry.delta_avg_ms, 1)}/${fixed(entry.delta_max_ms, 1)}`,
        `${fixed(entry.bridge_ms.avg, 2)}/${fixed(entry.bridge_ms.max, 2)}`,
        `${String(entry.capture.readbacks)}/${String(entry.capture.unchanged)}/${String(entry.capture.sent)}/${String(entry.capture.dropped)}`,
        String(entry.ctx.deck),
        pilesText(entry.ctx.player),
        pilesText(entry.ctx.opponent),
        entry.ctx.phase === "" ? "-" : entry.ctx.phase,
        entry.ctx.handler === "" ? "-" : entry.ctx.handler,
      ]),
    ),
    "",
    "sections (per process frame over the run; max is the worst single frame)",
    table(
      ["section", "avg us", "max us"],
      [
        ...sections.map((total) => [total.name, fixed(total.avgUs, 0), fixed(total.maxUs, 0)]),
        ["(sum of sections)", fixed(sections.reduce((sum, total) => sum + total.avgUs, 0), 0), "-"],
      ],
    ),
    "",
    "requests (wall time from dispatch to response; wait and act include the frames they wait for)",
    table(
      ["method", "calls", "total ms", "avg ms", "max ms"],
      requestTotals(windows).map((total) => [
        total.method,
        String(total.calls),
        fixed(total.totalMs, 1),
        fixed(total.avgMs, 2),
        fixed(total.maxMs, 2),
      ]),
    ),
  ];
  return lines.join("\n");
}

function engineLine(windows: readonly PerfWindow[]): string {
  const frames = windows.reduce((sum, entry) => sum + entry.frames, 0);
  const frameAvg = weightedMean(windows, (entry) => entry.delta_avg_ms, frames);
  const bridgeAvg = weightedMean(windows, (entry) => entry.bridge_ms.avg, frames);
  const worstFrame = maxOf(windows.map((entry) => entry.delta_max_ms));
  const bridgeMax = maxOf(windows.map((entry) => entry.bridge_ms.max));
  const share = frameAvg === null || bridgeAvg === null || frameAvg === 0 ? null : (bridgeAvg / frameAvg) * 100;
  const last = windows[windows.length - 1];
  return [
    `engine fps ${fixed(meanOf(windows.map((entry) => entry.fps_engine)), 1)}`,
    `frame avg ${fixed(frameAvg, 2)} ms, worst ${fixed(worstFrame, 2)} ms`,
    `bridge avg ${fixed(bridgeAvg, 2)} ms, max ${fixed(bridgeMax, 2)} ms (${fixed(share, 1)}% of frame time)`,
    `process ${fixed(meanOf(windows.map((entry) => entry.process_ms)), 2)} ms, physics ${fixed(meanOf(windows.map((entry) => entry.physics_ms)), 2)} ms`,
    `draw calls ${fixed(meanOf(windows.map((entry) => entry.draw_calls)), 0)}, render objects ${fixed(meanOf(windows.map((entry) => entry.render_objects)), 0)}`,
    last === undefined
      ? ""
      : `last window: nodes ${String(last.nodes)}, objects ${String(last.objects)}, video mem ${fixed(last.video_mem / BYTES_PER_MB, 1)} MB`,
  ].join("; ");
}

function captureLine(windows: readonly PerfWindow[]): string {
  const sum = (pick: (entry: PerfWindow) => number): number => windows.reduce((total, entry) => total + pick(entry), 0);
  return [
    `capture: readbacks ${String(sum((entry) => entry.capture.readbacks))}, unchanged ${String(sum((entry) => entry.capture.unchanged))}, sent ${String(sum((entry) => entry.capture.sent))}, dropped ${String(sum((entry) => entry.capture.dropped))}`,
    `encode avg ${fixed(meanOf(windows.map((entry) => entry.capture.encode_avg_ms)), 2)} ms, max ${fixed(maxOf(windows.map((entry) => entry.capture.encode_max_ms)), 2)} ms`,
    `png avg ${fixed(meanOf(windows.map((entry) => entry.capture.png_avg_bytes)), 0)} bytes`,
    `send avg ${fixed(meanOf(windows.map((entry) => entry.capture.send_avg_us)), 0)} us`,
  ].join("; ");
}

const BYTES_PER_MB = 1024 * 1024;

// The mean over the values that are present, or null when none is.
function meanOf(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0) / present.length;
}

function maxOf(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0 ? null : Math.max(...present);
}

// The mean of a per-window value weighted by the frames of each window, or null when there are no frames.
function weightedMean(
  windows: readonly PerfWindow[],
  pick: (entry: PerfWindow) => number | null,
  frames: number,
): number | null {
  if (frames === 0) {
    return null;
  }
  let total = 0;
  for (const entry of windows) {
    const value = pick(entry);
    if (value !== null) {
      total += value * entry.frames;
    }
  }
  return total / frames;
}

type Piles = PerfWindow["ctx"]["player"];

function pilesText(piles: Piles): string {
  return `${String(piles.hand)}/${String(piles.draw)}/${String(piles.play)}/${String(piles.discard)}`;
}

function fixed(value: number | null, digits: number): string {
  return value === null ? "-" : value.toFixed(digits);
}

// Left-aligned columns, each as wide as its widest cell.
function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const format = (cells: readonly string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [format(headers), ...rows.map(format)].join("\n");
}
