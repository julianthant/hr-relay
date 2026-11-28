import { describe, expect, it } from "vitest";
import { classifyProcesses, parseFootprints, spreadPercent } from "../../../scripts/bench/footprint-bench.js";

describe("footprint benchmark", () => {
  it("attributes dashboard and workflow Chromium trees, including reparented crash handlers", () => {
    const rows = classifyProcesses(`
     9   1  10 node bench
    10   9  20 node bench --serve
    11  10  30 node /repo/scripts/dev/secure-env-bootstrap.ts cli worker person-lookup --pool-index 0
    12   9  40 /Chromium --user-data-dir=/tmp/copy/dashboard
    13  12  50 /Chromium Helper --type=renderer
    14  11  60 /Chromium --user-data-dir=/tmp/copy/worker --headless=new
    15  14  70 /Chromium Helper --type=utility --utility-sub-type=network.mojom.NetworkService
    16   1  80 /chrome_crashpad_handler --database=/tmp/copy/worker/Crashpad
    17   1  90 /chrome_crashpad_handler --database=/tmp/unrelated/Crashpad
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

  it("refuses unknown descendants and ambiguous browser ownership", () => {
    const roots = "10 9 1 backend\n12 9 1 /Chromium --user-data-dir=/tmp/copy/dashboard";
    expect(() => classifyProcesses(`${roots}\n11 10 1 mystery`, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toThrow("unclassified-process");
    expect(() => classifyProcesses(`${roots}\n11 10 1 /Chromium --type=renderer`, 10, "/tmp/copy/dashboard", "/tmp/copy"))
      .toThrow("unclassified-process");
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
});
