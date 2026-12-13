import { expect, it } from "vitest";
import { comparisonTable } from "../../../scripts/bench/dashboard-checkpoint-compare.js";
import {
  backendAttribution, backendWindows, checkpointMeasures, checkpointTable, frameLabel, laneAttribution, parseCpuProfile, parseTraceProfile, summarizeMeasure,
  SEEDED_BUNDLE_RSS_TARGETS, topInclusive, type CheckpointLaunch,
} from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { heapBreakdownList } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { outOfOrderCpuProfile, v8TraceEvents, v8TraceWithTextLine } from "../../support/fixtures/bench/out-of-order-cpu-profile.js";

const checkout = "/checkout";
const frame = (functionName: string, url = "") => ({ functionName, url, lineNumber: 9, columnNumber: 4 });
const cpuProfile = {
  nodes: [
    { id: 1, callFrame: frame("(root)"), children: [2, 5] },
    { id: 2, callFrame: frame("serve", "file:///checkout/src/backend/serve.ts"), children: [3] },
    { id: 3, callFrame: frame("serve", "file:///checkout/src/backend/serve.ts"), children: [4] },
    { id: 4, callFrame: frame("step", "file:///checkout/node_modules/zod/index.js") },
    { id: 5, callFrame: frame("(idle)") },
  ],
  startTime: 1_000_000, endTime: 3_700_000, samples: [4, 3, 5, 4], timeDeltas: [1000, 2000, 4000, 8000],
};

it("credits each sample once to every distinct function on its stack", () => {
  const top = topInclusive(parseCpuProfile(cpuProfile), { checkout });
  expect(top).toEqual([
    { name: "serve (src/backend/serve.ts:10:5)", ms: 11 },
    { name: "step (node_modules/zod/index.js:10:5)", ms: 9 },
  ]);
});

it("limits inclusive time to a window and to own code", () => {
  const top = topInclusive(parseCpuProfile(cpuProfile), {
    checkout, window: { fromUs: 1_002_000, toUs: 1_008_000 }, own: url => !url.includes("/node_modules/"),
  });
  expect(top).toEqual([{ name: "serve (src/backend/serve.ts:10:5)", ms: 2 }]);
});

it("refuses a profile whose child node is missing", () => {
  expect(() => parseCpuProfile({ ...cpuProfile, nodes: [{ id: 1, callFrame: frame("(root)"), children: [7] }] })).toThrow("checkpoint-profile-child-missing");
});

it("refuses a missing CPU time delta while retaining a measured zero", () => {
  expect(() => parseCpuProfile({ ...cpuProfile, timeDeltas: [0] })).toThrow("checkpoint-profile-delta-missing");
  expect(topInclusive(parseCpuProfile({ ...cpuProfile, samples: [2], timeDeltas: [0] }), { checkout })[0]?.ms).toBe(0);
});

it.each([
  ["missing end", undefined, [1000, 1000], "invalid"],
  ["sample before its start", 1_002_000, [1000, -1001], "sample-before-start: timeDeltas[1]"],
  ["fractional delta", 1_002_000, [1000, 0.5], "invalid"],
  ["reversed interval", 999_999, [0, 0], "end-before-start"],
  ["cumulative overrun", 1_001_999, [1000, 1000], "sample-after-end: timeDeltas[1]"],
  ["missing delta", 1_002_000, [1000], "delta-missing: timeDeltas[1]"],
] as const)("refuses an Inspector profile with a %s", (_reason, endTime, timeDeltas, error) => {
  expect(() => parseCpuProfile({ ...cpuProfile, samples: [2, 2], endTime, timeDeltas })).toThrow(`checkpoint-profile-${error}`);
});

it("orders out-of-order samples by timestamp and attributes only non-negative intervals", () => {
  const profile = parseCpuProfile(outOfOrderCpuProfile);
  expect(profile.samples.map(({ atUs, delta }) => [atUs, delta])).toEqual([[1_001_000, 1000], [1_003_000, 2000], [1_005_000, 2000], [1_008_000, 3000]]);
  expect(topInclusive(profile, { checkout })).toEqual([{ name: "serve (src/backend/serve.ts:10:5)", ms: 8 }, { name: "step (src/backend/step.ts:10:5)", ms: 4 }]);
  expect(() => parseCpuProfile({ ...outOfOrderCpuProfile, endTime: 1_007_000 })).toThrow("checkpoint-profile-sample-after-end: timeDeltas[3]");
});

it("parses a V8-shaped trace whose nodes omit unknown positions and keeps those nodes apart in attribution", () => {
  expect(topInclusive(parseTraceProfile(v8TraceEvents), { checkout })).toEqual([{ name: "render (src/app.tsx:10:5)", ms: 3.5 }, { name: "render (src/app.tsx:0:0)", ms: 0.5 }]);
  expect(() => parseTraceProfile(v8TraceWithTextLine)).toThrow("checkpoint-trace-chunk-invalid");
});

it("keeps same-named trace frames apart by URL and both coordinates, even on one stack", () => {
  const node = (id: number, parent: number, callFrame: object) => ({ id, parent, callFrame: { scriptId: 1, ...callFrame } });
  const local = { functionName: "load", url: "file:///checkout/src/a.ts", lineNumber: 0 };
  const nodes = [{ id: 1, callFrame: frame("(root)") }, node(2, 1, { functionName: "render" }), node(3, 2, { functionName: "render", lineNumber: 9, columnNumber: 4 }),
    node(4, 1, { ...local, columnNumber: 4 }), node(5, 4, local)];
  const frames = traceChunk({ cpuProfile: { nodes, samples: [3, 2, 5] }, timeDeltas: [1000, 2000, 4000] });
  expect(() => parseTraceProfile([header, frames])).toThrow("checkpoint-profile-end-missing");
  const profile = parseTraceProfile([header, frames, finish]);
  expect(topInclusive(profile, { checkout })).toEqual([{ name: "load (src/a.ts)", ms: 4 }, { name: "load (src/a.ts)", ms: 4 }, { name: "render", ms: 3 }, { name: "render", ms: 1 }]);
});

it("refuses an empty backend CPU capture", () => {
  expect(() => parseCpuProfile({ ...cpuProfile, samples: [], timeDeltas: [] })).toThrow("checkpoint-profile-samples-missing");
});

it("refuses backend CPU samples without a matching node", () => {
  expect(() => parseCpuProfile({ ...cpuProfile, samples: [99], timeDeltas: [1] })).toThrow("checkpoint-profile-node-missing");
});

const identity = { pid: 7, id: 1 };
const header = { ...identity, name: "Profile", args: { data: { startTime: 0 } } };
const traceNode = { id: 2, callFrame: frame("render") };
const traceChunk = (data: unknown) => ({ ...identity, name: "ProfileChunk", args: { data } });
const finish = traceChunk({ endTime: 10000 });
const sampleChunk = traceChunk({ cpuProfile: { samples: [2] }, timeDeltas: [1000] });
const root = traceChunk({ cpuProfile: { nodes: [{ id: 1, callFrame: frame("(root)") }] } });
const render = traceChunk({ cpuProfile: { nodes: [{ ...traceNode, parent: 1 }] } });

it.each([
  ["missing header", [sampleChunk, render, root], "start-missing"],
  ["repeated header", [header, header, sampleChunk, render, root], "start-duplicate"],
  ["missing process", [header, { ...sampleChunk, pid: undefined }, render, root], "identity-invalid"],
  ["missing ID", [{ ...header, id: undefined }, sampleChunk, render, root], "identity-invalid"],
  ["blank ID", [header, { ...sampleChunk, id: " " }, render, root], "identity-invalid"],
  ["mixed ID types", [header, { ...sampleChunk, id: "1" }, render, root], "start-missing"],
  ["truncated stack", [header, sampleChunk, traceChunk({ cpuProfile: { nodes: [traceNode] } })], "root-invalid"],
] as const)("refuses a trace with %s", (_reason, events, error) => {
  expect(() => parseTraceProfile(events)).toThrow(`checkpoint-profile-${error}`);
});

const timedTrace = [{ ...header, args: { data: { startTime: 50, source: "devtools" } } }, root, render,
  traceChunk({ cpuProfile: { samples: [2] }, timeDeltas: [100] })];

it.each([
  ["end time", { endTime: 60 }],
  ["samples", { cpuProfile: { samples: [2] }, timeDeltas: [100] }],
] as const)("refuses a Profile header carrying %s", (_reason, extra) => {
  const start = { ...header, args: { data: { startTime: 50, source: "devtools", ...extra } } };
  expect(() => parseTraceProfile([start, ...timedTrace.slice(1)])).toThrow("checkpoint-profile-start-invalid");
});

it.each([
  ["function name", { url: "", lineNumber: 0, columnNumber: 0 }, "checkpoint-trace-chunk-invalid"],
  ["URL", { functionName: "", lineNumber: 0, columnNumber: 0 }, { functionName: "", url: "", lineNumber: 0, columnNumber: 0 }],
  ["line", { functionName: "", url: "", columnNumber: 0 }, { functionName: "", url: "", lineNumber: -1, columnNumber: 0 }],
  ["column", { functionName: "", url: "", lineNumber: 0 }, { functionName: "", url: "", lineNumber: 0, columnNumber: -1 }],
] as const)("refuses an Inspector frame missing its %s and defaults only a trace frame's absent position", (_reason, callFrame, trace) => {
  const nodes = [{ id: 1, callFrame: frame("(root)"), children: [2] }, { id: 2, callFrame }];
  expect(() => parseCpuProfile({ ...cpuProfile, nodes, samples: [2], timeDeltas: [100] })).toThrow("checkpoint-profile-invalid");
  const parse = () => parseTraceProfile([header, root, traceChunk({ cpuProfile: { nodes: [{ id: 2, parent: 1, callFrame }] } }), sampleChunk, finish]);
  if (typeof trace === "string") expect(parse).toThrow(trace); else expect(parse().samples[0]?.stack.callFrame).toEqual(trace);
});

it("rejects undeclared Inspector fields while retaining explicit anonymous frames", () => {
  const child = { id: 2, callFrame: { ...frame(""), scriptId: "1" }, hitCount: 1 };
  const parent = { id: 1, callFrame: frame("(root)"), children: [2] };
  const profile = { ...cpuProfile, nodes: [parent, child], samples: [2], timeDeltas: [1000] };
  expect(topInclusive(parseCpuProfile(profile), { checkout })).toEqual([{ name: "(anonymous)", ms: 1 }]);
  expect(() => parseCpuProfile({ ...profile, unexpected: true })).toThrow("checkpoint-profile-invalid");
  expect(() => parseCpuProfile({ ...profile, nodes: [parent, { ...child, unexpected: true }] })).toThrow("checkpoint-profile-invalid");
  const callFrame = { ...child.callFrame, unexpected: true };
  expect(() => parseCpuProfile({ ...profile, nodes: [parent, { ...child, callFrame }] })).toThrow("checkpoint-profile-invalid");
});

it("accepts a completed trace through its exact end and refuses a sample past it", () => {
  const complete = parseTraceProfile([...timedTrace, traceChunk({ endTime: 150 })]);
  expect(topInclusive(complete, { checkout })).toEqual([{ name: "render", ms: 0.1 }]);
  expect(() => parseTraceProfile([...timedTrace, traceChunk({ endTime: 60 })])).toThrow("checkpoint-profile-sample-after-end");
});

it.each([
  ["reversed interval", [traceChunk({ endTime: 49 })], "end-before-start"],
  ["duplicate end", [traceChunk({ endTime: 150 }), traceChunk({ endTime: 150 })], "end-duplicate"],
  ["conflicting end", [traceChunk({ endTime: 150 }), traceChunk({ endTime: 151 })], "end-duplicate"],
  ["chunk after finalization", [traceChunk({ endTime: 1200 }), sampleChunk], "chunk-after-end"],
  ["cumulative overrun", [sampleChunk, traceChunk({ endTime: 1149 })], "sample-after-end"],
] as const)("refuses a trace with a %s", (_reason, chunks, error) => {
  expect(() => parseTraceProfile([...timedTrace, ...chunks])).toThrow(`checkpoint-profile-${error}`);
});

it("resolves trace samples across chunks before ranking threads", () => {
  const events = [header, sampleChunk, render, root, finish];
  expect(() => parseTraceProfile(events.slice(0, -1))).toThrow("checkpoint-profile-end-missing");
  expect(topInclusive(parseTraceProfile(events), { checkout })).toEqual([{ name: "render", ms: 1 }]);
  expect(() => parseTraceProfile([...events, { ...header, id: 2 }, { ...sampleChunk, id: 2 }])).toThrow("checkpoint-profile-node-missing");
});

it("requires both a resolved sampled stack and an end time before attribution", () => {
  const sample = traceChunk({ cpuProfile: { nodes: [{ id: 3, parent: 2, callFrame: frame("render") }], samples: [3] }, timeDeltas: [1000] });
  const parent = traceChunk({ cpuProfile: { nodes: [{ id: 2, parent: 1, callFrame: frame("dispatch") }] } });
  expect(() => parseTraceProfile([header, sample, parent])).toThrow("checkpoint-profile-node-missing: 1");
  expect(() => parseTraceProfile([header, sample, parent, root])).toThrow("checkpoint-profile-end-missing");
  expect(topInclusive(parseTraceProfile([header, sample, parent, root, finish]), { checkout })).toEqual([
    { name: "render", ms: 1 }, { name: "dispatch", ms: 1 },
  ]);
});

it("rejects a cycle above a sampled trace node before attribution", () => {
  const nodes = [
    { id: 3, parent: 2, callFrame: frame("render") },
    { id: 2, parent: 1, callFrame: frame("dispatch") },
    { id: 1, parent: 2, callFrame: frame("loop") },
  ];
  const chunk = traceChunk({ cpuProfile: { nodes, samples: [3] }, timeDeltas: [1000] });
  expect(() => parseTraceProfile([header, chunk])).toThrow("checkpoint-profile-cycle: 2");
});

it("refuses a trace that exhausted its chunks without samples", () => {
  expect(() => parseTraceProfile([header])).toThrow("checkpoint-trace-profile-missing");
});

it("reads the busiest sampled thread from trace events", () => {
  const chunk = (id: string, samples: number[], timeDeltas: number[], named: string) => ({ name: "ProfileChunk", id, pid: 7, args: { data: {
    cpuProfile: { nodes: [{ id: 1, callFrame: frame("(root)") }, { id: 2, parent: 1, callFrame: frame(named, "http://127.0.0.1:4000/assets/app.js") }], samples },
    timeDeltas,
  } } });
  const threads = [
    { name: "Profile", id: "0x1", pid: 7, args: { data: { startTime: 50 } } },
    chunk("0x1", [2, 2], [100, 300], "render"),
    { ...header, id: "0x2" },
    chunk("0x2", [2], [50], "quiet"),
    { ...finish, id: "0x1" },
    { name: "RunTask", pid: 7 },
  ];
  expect(() => parseTraceProfile(threads)).toThrow("checkpoint-profile-end-missing");
  const profile = parseTraceProfile([...threads, { ...finish, id: "0x2" }]);
  expect(profile.startUs).toBe(50);
  expect(() => parseTraceProfile([header, sampleChunk, render, root, chunk("0x2", [2], [50], "quiet")])).toThrow("checkpoint-profile-start-missing");
  expect(topInclusive(profile, { checkout })).toEqual([{ name: "render (assets/app.js:10:5)", ms: 0.4 }]);
  expect(() => parseTraceProfile([{ name: "RunTask" }])).toThrow("checkpoint-trace-profile-missing");
});

it.each([
  [frame("(program)"), undefined],
  [frame("", ""), "(anonymous)"],
  [frame("open", "node:fs"), "open (node:fs:10:5)"],
  [frame("load", "file:///elsewhere/private/tool.js"), "load (tool.js:10:5)"],
])("labels %j without a path outside the checkout", (callFrame, label) => {
  expect(frameLabel(callFrame, checkout)).toBe(label);
});

it("marks a measure over its target and renders the table", () => {
  const ready = summarizeMeasure({ name: "Backend ready", unit: "ms", samples: [900, 1200, 1100, 950, 1000], target: { p: "p95", limit: 1000 } });
  const stalls = summarizeMeasure({ name: "Longest stall", unit: "ms", samples: [0, 0, 40], target: { p: "max", limit: 50 } });
  const unmeasured = summarizeMeasure({ name: "OCR review first read", unit: "ms", samples: [], target: { p: "p95", limit: 1000 } });
  expect(ready).toMatchObject({ p50: 1000, p95: 1200, min: 900, max: 1200, over: true });
  expect(stalls.over).toBe(false);
  expect(checkpointTable([ready, stalls, unmeasured]).split("\n").slice(2)).toEqual([
    "| Backend ready | ms | 1000 | 1200 | 900–1200 | 5 | p95 ≤ 1000 | over |",
    "| Longest stall | ms | 0.0 | 40.0 | 0.0–40.0 | 3 | max ≤ 50 | met |",
    "| OCR review first read | ms | n/a | n/a | n/a–n/a | 0 | p95 ≤ 1000 | unmeasured |",
  ]);
});

const MiB = 1024 * 1024;
const heapReady = { rssBytes: 100 * MiB, heapUsedBytes: 30 * MiB, heapTotalBytes: 40 * MiB, externalBytes: 4 * MiB, arrayBuffersBytes: 2 * MiB,
  workers: [{ name: "relay-dashboard-read-queue", heapUsedBytes: 8 * MiB, heapTotalBytes: 10 * MiB, externalBytes: MiB }] };
const heapPeak = { ...heapReady, rssBytes: 164 * MiB, heapTotalBytes: 70 * MiB,
  workers: [...heapReady.workers, { name: "relay-dashboard-read-detail", heapUsedBytes: 12 * MiB, heapTotalBytes: 20 * MiB, externalBytes: 0 }] };
const launch: CheckpointLaunch = {
  kind: "profiled", launchEpochMs: 10_000, backendReadyMs: 2_000, finisherMs: 31_000,
  probe: { pid: 1, readyEpochMs: 12_000, quitEpochMs: 13_100, quitMs: 700, rssReadyBytes: 100 * 1024 * 1024, rssPeakBytes: 164 * 1024 * 1024, rssQuitBytes: 120 * 1024 * 1024,
    stalls: [{ atEpochMs: 12_500, ms: 60 }, { atEpochMs: 13_000, ms: 90 }], heapReady, heapPeak, profileStartEpochMs: 10_001 },
  reads: [
    { screen: "Queue", read: "first", ms: 400, startEpochMs: 12_100, endEpochMs: 12_500 },
    { screen: "Settings", read: "first", ms: 300, startEpochMs: 12_600, endEpochMs: 12_900 },
    { screen: "Queue", read: "warm", ms: 80, startEpochMs: 13_000, endEpochMs: 13_080 },
  ],
  longTasks: [{ atEpochMs: 12_200, ms: 120 }], dayStream: { requestEpochMs: 12_150, responseEpochMs: 12_400 },
};

it("builds one measure per screen read, stall, memory and quit figure", () => {
  const measures = new Map(checkpointMeasures([launch], ["Queue", "Settings"]).map(measure => [measure.name, measure]));
  expect(measures.get("Launch to backend ready")).toMatchObject({ samples: [2_000], target: { p: "p95", limit: 1000 } });
  expect(measures.get("Launch to first Queue paint")?.samples).toEqual([2_400]);
  expect(measures.get("First day stream, request to response")?.samples).toEqual([250]);
  expect(measures.get("Queue warm read")).toMatchObject({ samples: [80], target: { p: "p95", limit: 150 } });
  expect(measures.get("Settings warm read")?.samples).toEqual([]);
  expect(measures.get("Backend stalls over 50 ms, ready to quit")?.samples).toEqual([2]);
  expect(measures.get("Longest backend stall, ready to quit")?.samples).toEqual([90]);
  expect(measures.get("Longest browser long task")?.samples).toEqual([120]);
  expect(measures.get("Backend RSS added, ready to quit (peak)")?.samples).toEqual([64]);
  expect(measures.get("Quit time")).toMatchObject({ samples: [700], target: { p: "p95", limit: 10_000 } });
  expect(measures.get("Quit to verified backup (detached finisher)")?.samples).toEqual([31_000]);
});

it("reports missing OCR reads as unmeasured", () => {
  const measures = checkpointMeasures([launch], ["Queue", "OCR review"]).map(summarizeMeasure);
  const table = checkpointTable(measures);
  expect(table).toContain("| OCR review warm read | ms | n/a | n/a | n/a–n/a | 0 | p95 ≤ 150 | unmeasured |");
  expect(table).toContain("| Queue warm read | ms | 80.0 | 80.0 | 80.0–80.0 | 1 | p95 ≤ 150 | met |");
});

const rssRows = (launches: readonly CheckpointLaunch[], rssTargets?: typeof SEEDED_BUNDLE_RSS_TARGETS) =>
  checkpointTable(checkpointMeasures(launches, ["Queue"], rssTargets === undefined ? {} : { rssTargets }).map(summarizeMeasure))
    .split("\n").filter(row => row.startsWith("| Backend RSS at ready |") || row.startsWith("| Backend RSS added, ready to quit (peak) |"));
const withRss = (readyMiB: number, peakMiB: number): CheckpointLaunch =>
  ({ ...launch, probe: { ...launch.probe, rssReadyBytes: readyMiB * MiB, rssPeakBytes: peakMiB * MiB } });

it("holds the seeded bundle RSS rows to 700 MiB at ready and 600 MiB added at p95", () => {
  expect(rssRows([launch], SEEDED_BUNDLE_RSS_TARGETS)).toEqual([
    "| Backend RSS at ready | MiB | 100 | 100 | 100–100 | 1 | p95 ≤ 700 | met |",
    "| Backend RSS added, ready to quit (peak) | MiB | 64.0 | 64.0 | 64.0–64.0 | 1 | p95 ≤ 600 | met |",
  ]);
  expect(rssRows([withRss(701, 1_302)], SEEDED_BUNDLE_RSS_TARGETS)).toEqual([
    "| Backend RSS at ready | MiB | 701 | 701 | 701–701 | 1 | p95 ≤ 700 | over |",
    "| Backend RSS added, ready to quit (peak) | MiB | 601 | 601 | 601–601 | 1 | p95 ≤ 600 | over |",
  ]);
});

it("keeps the copy report's RSS rows without targets", () => {
  expect(rssRows([withRss(701, 1_302)])).toEqual([
    "| Backend RSS at ready | MiB | 701 | 701 | 701–701 | 1 |  |  |",
    "| Backend RSS added, ready to quit (peak) | MiB | 601 | 601 | 601–601 | 1 |  |  |",
  ]);
});

it.each([
  ["Backend main heap committed at ready", 40], ["Backend worker heaps committed at ready", 10], ["Backend RSS outside V8 heaps at ready", 50],
  ["Backend main heap committed at peak RSS", 70], ["Backend worker heaps committed at peak RSS", 30], ["Backend RSS outside V8 heaps at peak RSS", 64],
])("splits backend RSS into %s", (name, mebibytes) => {
  const measure = checkpointMeasures([launch], ["Queue"]).find(entry => entry.name === name);
  expect(measure).toMatchObject({ unit: "MiB", samples: [mebibytes] });
});

it("lists the heap of every thread and the remainder outside the V8 heaps", () => {
  expect(heapBreakdownList("Backend memory at peak RSS", heapPeak).split("\n")).toEqual([
    "**Backend memory at peak RSS: RSS 164.0 MiB**",
    "- main thread: heap 30.0 MiB used of 70.0 MiB committed, external 4.0 MiB, of which array buffers 2.0 MiB",
    "- relay-dashboard-read-queue: heap 8.0 MiB used of 10.0 MiB committed, external 1.0 MiB",
    "- relay-dashboard-read-detail: heap 12.0 MiB used of 20.0 MiB committed, external 0.0 MiB",
    "- outside the V8 heaps: 64.0 MiB",
  ]);
});

it("attributes backend profile time to launch, first reads, the longest stalls and quit", () => {
  expect(backendWindows(launch).map(window => window.title)).toEqual([
    "Launch to backend ready", "Queue first read", "Settings first read", "Backend stall of 90 ms", "Backend stall of 60 ms", "Quit",
  ]);
  const profile = parseCpuProfile({ ...cpuProfile, startTime: 0, samples: [3, 3], timeDeltas: [500_000, 3_200_000] });
  const sections = backendAttribution(launch, profile, checkout).split("\n\n");
  expect(sections[0]).toBe("**Launch to backend ready: backend main thread, own code**\n- 500.0 ms `serve (src/backend/serve.ts:10:5)`");
  expect(sections[1]).toBe("**Queue first read: backend main thread, own code**");
  expect(sections.at(-1)).toBe("**Quit: backend main thread, own code**\n- 3200.0 ms `serve (src/backend/serve.ts:10:5)`");
  expect(() => backendAttribution({ ...launch, probe: { ...launch.probe, profileStartEpochMs: undefined } }, profile, checkout))
    .toThrow("checkpoint-profile-start-missing");
});

it("attributes a read lane's profile time before the window load, during the first day stream and after it", () => {
  const profile = parseCpuProfile({ ...cpuProfile, startTime: 2_049_000, samples: [3, 3, 3], timeDeltas: [30_000, 200_000, 170_000] });
  const serve = "`serve (src/backend/serve.ts:10:5)`";
  expect(laneAttribution(launch, { name: "navigation-1", profile }, { backendStartUs: 0, checkout }).split("\n\n")).toEqual([
    "Read lane navigation-1 started 50 ms after backend ready and 50 ms before the window load.",
    `**Read lane navigation-1, from its start to the window load (50 ms)**\n- 30.0 ms ${serve}`,
    `**Read lane navigation-1, first day stream, request to response (250 ms)**\n- 200.0 ms ${serve}`,
    `**Read lane navigation-1, day stream response to Queue visible (100 ms)**\n- 170.0 ms ${serve}`,
  ]);
  expect(() => laneAttribution({ ...launch, reads: [] }, { name: "navigation-1", profile }, { backendStartUs: 0, checkout })).toThrow("checkpoint-queue-read-missing");
});

it("refuses offsetting sample and delta counts across trace chunks", () => {
  expect(() => parseTraceProfile([
    header, traceChunk({ cpuProfile: { nodes: [traceNode], samples: [2, 2] }, timeDeltas: [100] }),
    traceChunk({ cpuProfile: { samples: [2] }, timeDeltas: [200, 300] }),
  ])).toThrow("checkpoint-profile-delta-missing: timeDeltas[1]");
});

it("refuses a trace node redefinition that erases a missing parent", () => {
  expect(() => parseTraceProfile([
    header, traceChunk({ cpuProfile: { nodes: [{ ...traceNode, parent: 1 }], samples: [2] }, timeDeltas: [100] }),
    traceChunk({ cpuProfile: { nodes: [traceNode] } }),
  ])).toThrow("checkpoint-profile-node-duplicate: 2");
});

it("refuses undeclared fields inside trace call frames", () => {
  const node = { ...traceNode, callFrame: { ...traceNode.callFrame, unexpected: true } };
  expect(() => parseTraceProfile([header, traceChunk({ cpuProfile: { nodes: [node], samples: [2] }, timeDeltas: [1] })]))
    .toThrow("checkpoint-trace-chunk-invalid");
});

it("refuses a sampled stack ending at a disconnected second root", () => {
  const nodes = [{ id: 1, callFrame: frame("(root)") }, traceNode];
  expect(() => parseTraceProfile([header, traceChunk({ cpuProfile: { nodes, samples: [2] }, timeDeltas: [1] })]))
    .toThrow("checkpoint-profile-root-conflict");
});

it.each([
  { node: traceNode, error: "checkpoint-profile-node-duplicate: 2" },
  { node: { id: 6, callFrame: frame("other"), children: [2] }, error: "checkpoint-profile-parent-duplicate: 2" },
])("refuses ambiguous backend stacks with $error", ({ node, error }) => {
  expect(() => parseCpuProfile({ ...cpuProfile, nodes: [...cpuProfile.nodes, node] })).toThrow(error);
});

it("keeps Queue timing without attributing Queue work to an unobserved day stream", () => {
  const missing = { ...launch, dayStream: undefined };
  const profile = parseCpuProfile({ ...cpuProfile, startTime: 2_049_000, samples: [3], timeDeltas: [200_000] });
  const report = laneAttribution(missing, { name: "navigation-1", profile }, { backendStartUs: 0, checkout });
  expect(report.split("\n\n").slice(2)).toEqual([
    "**Read lane navigation-1, first day stream, request to response (unmeasured)**",
    "**Read lane navigation-1, day stream response to Queue visible (unmeasured)**",
  ]);
  expect(checkpointTable(checkpointMeasures([missing], ["Queue"]).map(summarizeMeasure))).toContain("| Queue first read | ms | 400 | 400 |");
});

it("withholds a mixed day-stream aggregate and compares both Queue paints", () => {
  const timed = { ...launch, kind: "timed" as const };
  const missing = { ...timed, dayStream: undefined };
  const faster = { ...timed, dayStream: { requestEpochMs: 12_150, responseEpochMs: 12_200 } };
  const rows = (first: CheckpointLaunch, second: CheckpointLaunch) => checkpointMeasures([first, second], ["Queue"]).map(summarizeMeasure);
  const mixed = rows(timed, missing);
  expect(mixed.find(row => row.name === "First day stream, request to response")).toMatchObject({ runs: 0 });
  expect(mixed.find(row => row.name === "Launch to first Queue paint")).toMatchObject({ runs: 2, p95: 2400 });
  expect(comparisonTable(mixed, rows(faster, faster))).toContain("| First day stream, request to response | ms | n/a | n/a | n/a–n/a | 0 | 50.0 | 50.0 | 50.0–50.0 | 2 | unmeasured |");
});
