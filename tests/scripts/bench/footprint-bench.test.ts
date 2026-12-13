import { describe, expect, it } from "vitest";
import { classifyProcesses, dashboardDayUrl, footprintRepeatability, parseFootprints, roleChargeDrift, settleBlocker, spreadPercent, UnstableProcessSampleError } from "../../../scripts/bench/footprint-bench.js";

describe("footprint benchmark", () => {
  it("pins the initial dashboard and its read sequence to the recorded run's day", () => {
    const url = dashboardDayUrl("http://127.0.0.1:3940", "2026-11-28");
    expect(url.href).toBe("http://127.0.0.1:3940/?day=2026-11-28");
    expect(url.searchParams.has("run")).toBe(false);
  });

  it("attributes dashboard and workflow Chromium trees, including reparented crash handlers", () => {
    const rows = classifyProcesses(`
     9   1  10 S node bench
    10   9  20 S node bench --serve
    11  10  30 S node /repo/scripts/dev/secure-env-bootstrap.ts cli worker person-lookup --pool-index 0
    12   9  40 S /Google Chrome for Testing --user-data-dir=/tmp/copy/dashboard
    13  12  50 S /Chromium Helper --type=renderer
    14  11  60 S /Chromium --user-data-dir=/tmp/copy/worker --headless=new
    15  14  70 S /Chromium Helper --type=utility --utility-sub-type=network.mojom.NetworkService
    16   1  80 S /chrome_crashpad_handler --database=/tmp/copy/worker/Crashpad
    17   1  90 S /chrome_crashpad_handler --database=/tmp/unrelated/Crashpad
    18  10   0 Z (node)
    `, 10, "/tmp/copy/dashboard", "/tmp/copy");
    expect(rows.map(row => [row.pid, row.role, row.browserPid])).toEqual([
      [10, "dashboard backend", undefined],
      [11, "workflow worker (person-lookup)", undefined],
      [12, "dashboard Chromium (browser)", 12],
      [13, "dashboard Chromium (renderer)", 12],
      [14, "workflow Chromium (browser)", 14],
      [15, "workflow Chromium (network.mojom.NetworkService)", 14],
      [16, "workflow Chromium (crash handler)", 14],
    ]);
    expect(rows.find(row => row.pid === 14)?.rssBytes).toBe(60 * 1024);
  });

  it("attributes the built backend's workers and finds no TypeScript loader", () => {
    const rows = classifyProcesses(`
    10   9  20 S node /repo/dist/footprint-bench/footprint-serve.js /tmp/copy
    11  10  30 S node /repo/dist/backend/secure-env-bootstrap.js cli worker person-lookup --pool-index 0
    12   9  40 S /Google Chrome for Testing --user-data-dir=/tmp/copy/dashboard
    13  10  50 S node /repo/dist/backend/profile-settings-processes.js --x editor
    14  10  60 S node /repo/dist/backend/backup-inspection-worker.js
    `, 10, "/tmp/copy/dashboard", "/tmp/copy");
    expect(rows.map(row => row.role)).toEqual(["dashboard backend", "workflow worker (person-lookup)", "dashboard Chromium (browser)",
      "profile settings (editor)", "backup inspection"]);
  });

  it("refuses unknown descendants and ambiguous browser ownership", () => {
    const roots = "10 9 1 S backend\n12 9 1 S /Google Chrome for Testing --user-data-dir=/tmp/copy/dashboard";
    expect(() => classifyProcesses(`${roots}\n11 10 1 S mystery`, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toThrow(UnstableProcessSampleError);
    expect(() => classifyProcesses(`${roots}\n11 10 1 S /Chromium --type=renderer`, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toThrow("unclassified-process");
  });

  it("rejects a Chromium snapshot taken before a child declares its process type", () => {
    const rows = `10 9 1 S backend
12 9 1 S /Google Chrome for Testing --user-data-dir=/tmp/copy/dashboard
13 12 1 S /Google Chrome for Testing Helper`;
    expect(() => classifyProcesses(rows, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toThrow(UnstableProcessSampleError);
    expect(classifyProcesses(`${rows} --type=renderer`, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toContainEqual(expect.objectContaining({ pid: 13, role: "dashboard Chromium (renderer)" }));
  });

  it("reads the kernel charge for each process and refuses missing data", () => {
    const output = `Chromium [12]: 64-bit    Footprint: 30 B (16384 bytes per page)
Auxiliary data:
    phys_footprint: 42 B
    phys_footprint_peak: 58 B
node [10]: 64-bit    Footprint: 20 B (16384 bytes per page)
Auxiliary data:
    phys_footprint: 25 B
`;
    expect([...parseFootprints(output, [10, 12])]).toEqual([[12, 42], [10, 25]]);
    expect(() => parseFootprints(output, [10, 12, 13])).toThrow("incomplete-footprints");
  });

  it("compares the full spread against the smallest of the three observations", () => {
    expect(spreadPercent([110, 101, 100])).toBe(10);
    expect(spreadPercent([100, 0, 100])).toBe(Infinity);
    expect(spreadPercent([0, 0, 0])).toBe(0);
  });

  it("reports drift across summed role charges, including roles that disappeared", () => {
    const row = (pid: number, role: string, privateBytes: number) => ({ pid, role, privateBytes });
    expect(roleChargeDrift([
      [row(10, "renderer", 60), row(11, "renderer", 40), row(12, "loader", 10)],
      [row(10, "renderer", 80), row(13, "renderer", 30)],
    ], [row(10, "renderer", 70), row(13, "renderer", 30)])).toEqual(new Map([["renderer", 10], ["loader", Infinity]]));
  });

  it("rejects an idle checkpoint without any earlier drift reading", () => {
    expect(() => roleChargeDrift([], [{ role: "dashboard backend", privateBytes: 100 }]))
      .toThrow("footprint-idle-drift-coverage-missing");
  });

  it("requires 30 seconds of the same processes with less than 2% private-charge spread per PID", () => {
    const reading = (atMs: number, privateBytes: number, pid = 10) => ({
      atMs,
      processes: [{ pid, role: "dashboard backend", privateBytes }],
    });
    expect(settleBlocker([reading(0, 100), reading(29_999, 101)])).toEqual({ kind: "duration", detail: "fewer than 30 seconds of readings" });
    expect(settleBlocker([reading(0, 100), reading(15_000, 101), reading(30_000, 100)])).toBeUndefined();
    expect(settleBlocker([reading(0, 100), reading(15_000, 102), reading(30_000, 100)])).toEqual({
      kind: "charge", detail: "dashboard backend (PID 10) 100–102 bytes (2.00%)",
    });
    expect(settleBlocker([reading(0, 100), reading(15_000, 100, 11), reading(30_000, 100)])).toEqual({
      kind: "inventory", detail: "removed dashboard backend (PID 10), added dashboard backend (PID 11)",
    });
  });

  const checkpoints = ["idle after ready", "after dashboard reads", "five minutes after reads"] as const;
  const browserTrial = (readyMs: number, rssBytes: number, rendererBytes: number, totalBytes = 200) => ({
    readyMs,
    samples: checkpoints.map(checkpoint => ({
      checkpoint,
      load: [0, 0, 0],
      processes: [
        { pid: 10, browserPid: 10, role: "dashboard Chromium (browser)", rssBytes, privateBytes: totalBytes - rendererBytes },
        { pid: 11, browserPid: 10, role: "dashboard Chromium (renderer)", rssBytes, privateBytes: rendererBytes },
      ],
    })),
  });

  it("rejects incomplete trials before calculating spread", () => {
    const trial = browserTrial(0, 0, 0, 0);
    expect(footprintRepeatability([trial, trial, trial]).passed).toBe(true);
    expect(() => footprintRepeatability([trial, trial, { ...trial, samples: [] }])).toThrow("footprint-sample-missing");
    const incomplete = { ...trial, samples: trial.samples.slice(1) };
    expect(() => footprintRepeatability([incomplete, incomplete, incomplete])).toThrow("footprint-sample-missing");
    const duplicate = { ...trial, samples: [...trial.samples, trial.samples[0]] };
    expect(() => footprintRepeatability([trial, duplicate, trial])).toThrow("footprint-sample-missing");
    const absent = browserTrial(0, 0, 0, 0);
    expect(footprintRepeatability([trial, absent, trial]).measures).toContainEqual(expect.objectContaining({
      key: "idle after ready / dashboard Chromium (renderer) / privateBytes", ordered: [0, 0, 0],
    }));
    absent.samples[0].processes.pop();
    expect(() => footprintRepeatability([trial, absent, trial])).toThrow("idle after ready / dashboard Chromium (renderer)");
    expect(() => footprintRepeatability([])).toThrow("footprint-sample-missing");
  });

  it("passes repeatability when only RSS and startup drift", () => {
    const result = footprintRepeatability([browserTrial(100, 200, 100), browserTrial(120, 400, 100), browserTrial(140, 600, 100)]);
    expect(result.passed).toBe(true);
    expect(result.measures).toContainEqual(expect.objectContaining({ key: "idle after ready / total / rssBytes", spread: 200, gate: "reported" }));
    expect(result.measures).toContainEqual(expect.objectContaining({ key: "start to ready (ms)", spread: 40, gate: "reported" }));
  });

  it("reports a Chromium role's drift and passes when total private charge stays stable", () => {
    const result = footprintRepeatability([browserTrial(100, 200, 100), browserTrial(100, 200, 120), browserTrial(100, 200, 100)]);
    expect(result.passed).toBe(true);
    expect(result.measures).toContainEqual(expect.objectContaining({ key: "idle after ready / total / privateBytes", spread: 0, gate: "PASS" }));
    expect(result.measures).toContainEqual(expect.objectContaining({ key: "idle after ready / dashboard Chromium (renderer) / privateBytes", spread: 20, gate: "reported" }));
  });

  it("fails when total private charge exceeds 10% across trials", () => {
    const result = footprintRepeatability([browserTrial(100, 200, 100), browserTrial(100, 200, 120, 225), browserTrial(100, 200, 100)]);
    expect(result.passed).toBe(false);
    expect(result.measures).toContainEqual(expect.objectContaining({ key: "idle after ready / total / privateBytes", spread: 12.5, gate: "FAIL" }));
  });
});
