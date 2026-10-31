import { describe, expect, it } from "vitest";
import { PERF_PREFIX, formatPerfReport, parsePerfLines, requestTotals, sectionTotals } from "./perf.js";

const SECTION_NAMES = [
  "deck_still",
  "handler_tick",
  "compute_frame",
  "game_log",
  "gl_run",
  "gl_deck",
  "gl_attributions",
  "gl_encounter",
  "gl_values",
  "gl_causes",
  "gl_bubbles",
  "dialogue_settle",
  "drain_lines",
  "push_frame",
];

interface WindowOptions {
  t?: number;
  frames?: number;
  sectionAvg?: number;
  sectionMax?: number;
  // The "requests" object as JSON text, without the braces: "\"act\": {\"n\": 2, \"avg_ms\": 1, \"max_ms\": 3}".
  requests?: string;
}

// One window line as the bridge prints it: every field, with the values the options name.
function windowLine(options: WindowOptions = {}): string {
  const avg = options.sectionAvg ?? 10;
  const max = options.sectionMax ?? 20;
  const sections = SECTION_NAMES.map((name) => `"${name}": {"avg_us": ${String(avg)}, "max_us": ${String(max)}}`).join(
    ", ",
  );
  const requests = options.requests ?? "";
  return (
    PERF_PREFIX +
    `{"t": ${String(options.t ?? 1000)}, "frames": ${String(options.frames ?? 120)}, ` +
    `"delta_avg_ms": 16.6, "delta_max_ms": 30.2, "bridge_ms": {"avg": 1.5, "max": 4.25}, ` +
    `"sections": {${sections}}, "requests": {${requests}}, ` +
    `"capture": {"readbacks": 4, "unchanged": 1, "sent": 3, "dropped": 0, "encode_avg_ms": 2.5, ` +
    `"encode_max_ms": 6, "png_avg_bytes": 40000, "send_avg_us": 300}, ` +
    `"ctx": {"phase": "encounter", "handler": "Encounter", "deck": 57, ` +
    `"player": {"hand": 5, "draw": 30, "play": 1, "discard": 2}, ` +
    `"opponent": {"hand": 3, "draw": 20, "play": 0, "discard": 1}}, ` +
    `"fps_engine": 60, "process_ms": 2, "physics_ms": 0.5, "nodes": 900, "objects": 5000, ` +
    `"draw_calls": 300, "render_objects": 800, "video_mem": 268435456}`
  );
}

describe("parsePerfLines", () => {
  it("reads each perf line and skips the other lines of a game log", () => {
    const text = ["Godot Engine v4.6.3", windowLine(), "HarnessBridge: started", windowLine({ t: 3000 })].join("\n");
    const log = parsePerfLines(text);
    expect(log.malformed).toBe(0);
    expect(log.windows.map((entry) => entry.t)).toEqual([1000, 3000]);
    expect(log.windows[0]?.ctx.deck).toBe(57);
  });

  it("counts a line that is not a whole window as malformed and keeps the rest", () => {
    const truncated = `${PERF_PREFIX}{"t": 1000, "frames": 12`;
    const missingFields = `${PERF_PREFIX}{"t": 1000, "frames": 12}`;
    const text = [truncated, missingFields, windowLine({ t: 5000 })].join("\n");
    const log = parsePerfLines(text);
    expect(log.malformed).toBe(2);
    expect(log.windows.map((entry) => entry.t)).toEqual([5000]);
  });

  it("reads a line with CRLF endings and text before the prefix", () => {
    const log = parsePerfLines(`stray output ${windowLine()}\r\n${windowLine({ t: 2000 })}\r\n`);
    expect(log.malformed).toBe(0);
    expect(log.windows.map((entry) => entry.t)).toEqual([1000, 2000]);
  });

  it("returns no windows and no malformed lines for a log without perf lines", () => {
    expect(parsePerfLines("Godot Engine v4.6.3\nnothing here")).toEqual({ windows: [], malformed: 0 });
  });
});

describe("sectionTotals", () => {
  it("weights each section's mean by the frames of its window and takes the largest max", () => {
    const log = parsePerfLines(
      [windowLine({ frames: 100, sectionAvg: 10, sectionMax: 20 }), windowLine({ t: 3000, frames: 300, sectionAvg: 50, sectionMax: 40 })].join(
        "\n",
      ),
    );
    const totals = sectionTotals(log.windows);
    expect(totals).toHaveLength(SECTION_NAMES.length);
    for (const total of totals) {
      expect(total.avgUs).toBe(40);
      expect(total.maxUs).toBe(40);
    }
  });

  it("sorts the sections by their mean, largest first", () => {
    const line = windowLine().replace('"compute_frame": {"avg_us": 10, "max_us": 20}', '"compute_frame": {"avg_us": 900, "max_us": 1500}');
    const log = parsePerfLines(line);
    expect(sectionTotals(log.windows)[0]).toEqual({ name: "compute_frame", avgUs: 900, maxUs: 1500 });
  });
});

describe("requestTotals", () => {
  it("sums the calls of a method and weights its mean by them", () => {
    const log = parsePerfLines(
      [
        windowLine({ requests: '"act": {"n": 2, "avg_ms": 1, "max_ms": 3}' }),
        windowLine({ t: 3000, requests: '"act": {"n": 1, "avg_ms": 4, "max_ms": 5}, "observe": {"n": 1, "avg_ms": 0.5, "max_ms": 0.5}' }),
      ].join("\n"),
    );
    expect(requestTotals(log.windows)).toEqual([
      { method: "act", calls: 3, totalMs: 6, avgMs: 2, maxMs: 5 },
      { method: "observe", calls: 1, totalMs: 0.5, avgMs: 0.5, maxMs: 0.5 },
    ]);
  });
});

describe("formatPerfReport", () => {
  it("prints the headline, the windows, the sections, the requests and the engine figures", () => {
    const log = parsePerfLines(
      [windowLine({ requests: '"act": {"n": 2, "avg_ms": 1, "max_ms": 3}' }), windowLine({ t: 3000 }), "HARNESS_PERF {broken"].join("\n"),
    );
    const report = formatPerfReport(log);
    expect(report).toContain("HARNESS_PERF: 2 windows, 240 process frames, malformed lines: 1");
    expect(report).toContain("engine fps 60.0");
    expect(report).toContain("frame avg 16.60 ms, worst 30.20 ms");
    expect(report).toContain("bridge avg 1.50 ms, max 4.25 ms (9.0% of frame time)");
    expect(report).toContain("encounter");
    expect(report).toContain("4/1/3/0");
    expect(report).toContain("5/30/1/2");
    expect(report).toContain("3/20/0/1");
    expect(report).toContain("compute_frame");
    expect(report).toContain("(sum of sections)");
    expect(report).toContain("act");
    expect(report).toContain("video mem 256.0 MB");
  });

  it("says so when the log has no perf lines", () => {
    expect(formatPerfReport(parsePerfLines("no perf here\nHARNESS_PERF {"))).toBe(
      "no HARNESS_PERF lines in the game log (malformed lines: 1)",
    );
  });
});
