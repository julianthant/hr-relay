import { expect, it } from "vitest";
import {
  backendAttribution, backendWindows, checkpointMeasures, checkpointTable, frameLabel, laneAttribution, parseCpuProfile, parseTraceProfile, summarizeMeasure,
  topInclusive, type CheckpointLaunch,
} from "../../../scripts/bench/dashboard-checkpoint-report.js";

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
  startTime: 1_000_000, samples: [4, 3, 5, 4], timeDeltas: [1000, 2000, 4000, 8000],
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
  expect(() => parseCpuProfile({ ...cpuProfile, nodes: [{ id: 1, callFrame: frame("(root)"), children: [7] }] }))
    .toThrow("checkpoint-profile-child-missing");
});

it("reads the busiest sampled thread from trace events", () => {
  const chunk = (id: string, samples: number[], timeDeltas: number[], named: string) => ({ name: "ProfileChunk", id, pid: 7, args: { data: {
    cpuProfile: { nodes: [{ id: 1, callFrame: frame("(root)") }, { id: 2, parent: 1, callFrame: frame(named, "http://127.0.0.1:4000/assets/app.js") }], samples },
    timeDeltas,
  } } });
  const profile = parseTraceProfile([
    { name: "Profile", id: "0x1", pid: 7, args: { data: { startTime: 50 } } },
    chunk("0x1", [2, 2], [100, 300], "render"),
    chunk("0x2", [2], [50], "quiet"),
    { name: "RunTask", pid: 7 },
  ]);
  expect(profile.startUs).toBe(50);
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

const launch: CheckpointLaunch = {
  kind: "profiled", launchEpochMs: 10_000, backendReadyMs: 2_000, finisherMs: 31_000,
  probe: { pid: 1, readyEpochMs: 12_000, quitEpochMs: 13_100, quitMs: 700, rssReadyBytes: 100 * 1024 * 1024, rssPeakBytes: 164 * 1024 * 1024, rssQuitBytes: 120 * 1024 * 1024,
    stalls: [{ atEpochMs: 12_500, ms: 60 }, { atEpochMs: 13_000, ms: 90 }], profileStartEpochMs: 10_001 },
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
