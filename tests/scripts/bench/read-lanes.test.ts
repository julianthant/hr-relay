import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { expect, it } from "vitest";
import { bindG4LogPush } from "../../../scripts/bench/read-lanes-log-push.js";
import { admitG2Evidence, summarizeG4 } from "../../../scripts/bench/read-lanes.js";

const commit = "a".repeat(40);
const receipt = {
  gate: "G2", commit, profile: "development", freshCopy: true,
  shapes: [
    { shape: "A", verdict: "pass", runCount: 5, ranges: { readyMs: [2_000, 3_000], addedRssMiB: [230, 260] } },
    { shape: "B", verdict: "fail", runCount: 5, ranges: { readyMs: [5_500, 6_000], addedRssMiB: [370, 410] } },
  ],
};

const click = { start: 0, end: 400 };
const work = { start: 10, end: 550 };
const scan = { start: 20, end: 30, cached: false };
const sample = { click, search: work, calendar: work, settings: work, sse: { ...work, firstFrameMs: 500 } };
const run = {
  baseline: [{ start: 0, end: 100 }],
  uncontendedSse: [{ start: 0, end: 100, firstFrameMs: 100 }],
  contention: [sample],
  metrics: { stallMs: 20, stallSamples: 1, scans: [scan], scanFailures: 0 },
  startLoad: [0, 0, 0], endLoad: [0, 0, 0],
};

it("reports ratios above their former bounds and passes when the absolute bounds are met", () => {
  const result = summarizeG4("A", [run], admitG2Evidence(receipt, commit, "development"));
  expect(result).toMatchObject({ passesG2: true, verdict: "pass", limits: [],
    summaries: [{ p50Ratio: 4, p95Ratio: 4, sseRatio: 5, workloadOverlap: 1 }] });
});

it("names every absolute bound exceeded by a qualifying workload", () => {
  const slow = { ...run, metrics: { ...run.metrics, stallMs: 20.005 },
    contention: [{ ...sample, click: { start: 0, end: 801 }, sse: { ...sample.sse, firstFrameMs: 501 } }] };
  expect(summarizeG4("A", [slow], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "fail", limits: ["p50Ms", "p95Ms", "sseMs", "stallMs"] });
});

it("checks the delivery and publication bounds when the one-window run includes a pushed log batch", () => {
  const gate = admitG2Evidence(receipt, commit, "development");
  const pushed = { ...run, logPush: { notes: 50, deliveryMs: 500, publishMaxMs: 20 } };
  expect(summarizeG4("A", [pushed], gate)).toMatchObject({ verdict: "pass", limits: [], summaries: [{ logPush: pushed.logPush }] });
  const slow = { ...pushed, logPush: { ...pushed.logPush, deliveryMs: 501, publishMaxMs: 20.01 } };
  expect(summarizeG4("A", [slow], gate)).toMatchObject({ verdict: "fail", limits: ["logPush.deliveryMs", "logPush.publishMaxMs"] });
});

it("binds the G4 log probe to the compiled dashboard's note producer and committed-note subscriber", () => {
  const wiring = readFileSync(new URL("../../../src/backend/app/composition/dashboard/dashboard-wiring.ts", import.meta.url), "utf8");
  const loaded = transformSync(wiring, { loader: "ts", format: "esm", target: "esnext", keepNames: true }).code;
  const instrumented = bindG4LogPush(loaded, "globalThis.probe");
  expect(instrumented).toContain("globalThis.probe.registerLogPush(");
  expect(instrumented).toContain("globalThis.probe.observeLogPush(notes,");
  expect(() => transformSync(instrumented, { loader: "js", format: "esm" })).not.toThrow();
});

it("binds both G4 log probe seams in compact output without semicolons", () => {
  const loaded = [
    "const{noteWriter,stopTimeline,diagnosticRetentionTimer}=composeDashboardTimeline({database,clock})",
    "try{listener(notes)}catch(error){projection.backgroundReadFailed(error)}",
  ].join("\n");
  const instrumented = bindG4LogPush(loaded, "globalThis.probe");
  expect(instrumented).toContain("globalThis.probe.registerLogPush(");
  expect(instrumented).toContain("globalThis.probe.observeLogPush(notes,");
  expect(() => transformSync(instrumented, { loader: "js", format: "esm" })).not.toThrow();
});

it("refuses overlap counts contributed by different clicks", () => {
  const outside = { start: 401, end: 901 };
  const split = { ...run, contention: [
    { ...sample, search: outside },
    { ...sample, calendar: outside },
  ] };
  expect(summarizeG4("A", [split], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "inconclusive",
      summaries: [{ overlap: { search: 1, calendar: 1, settings: 2, sse: 2 }, scanOverlap: 2, workloadOverlap: 0 }] });
});

it("requires the uncached scan to run during the shared workload interval", () => {
  const earlyScan = { start: 0, end: work.start, cached: false };
  const split = { ...run, metrics: { ...run.metrics, scans: [earlyScan, { ...scan, cached: true }] } };
  expect(summarizeG4("A", [split], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "inconclusive", summaries: [{ scanOverlap: 1, workloadOverlap: 0 }] });
});

it("admits G2 eligibility only for the current commit and a fresh copy of the selected profile", () => {
  expect(admitG2Evidence(receipt, commit, "development")).toEqual(receipt);
  expect(() => admitG2Evidence(receipt, "b".repeat(40), "development")).toThrow("read-lanes-g4-g2-commit-mismatch");
  expect(() => admitG2Evidence(receipt, commit, "staging")).toThrow("read-lanes-g4-g2-profile-mismatch");
  expect(() => admitG2Evidence({ ...receipt, freshCopy: false }, commit, "development")).toThrow(/freshCopy/u);
});
