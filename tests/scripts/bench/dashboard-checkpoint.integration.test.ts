import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { HeapProfileSchema } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { parseCpuProfile } from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS, checkpointProfileFile } from "../../../scripts/bench/dashboard-checkpoint-screens.js";
import { CheckpointProbeSchema } from "../../../scripts/bench/dashboard-checkpoint-serve.js";
import { checkpoint, withOwnedTemp } from "../../support/helpers/scripts/dashboard-checkpoint.js";

function checkProfiles(output: string) {
  const files = readdirSync(output);
  expect(files).toEqual(expect.arrayContaining([
    ...CHECKPOINT_SCREENS.map(checkpointProfileFile), "heap-ready-main.heapprofile", "heap-quit-main.heapprofile",
    expect.stringMatching(/-worker-.*\.heapprofile$/u),
  ]));
  for (const file of files) {
    if (file.endsWith(".cpuprofile")) parseCpuProfile(JSON.parse(readFileSync(join(output, file), "utf8")));
    if (file.endsWith(".heapprofile")) HeapProfileSchema.parse(JSON.parse(readFileSync(join(output, file), "utf8")));
  }
}

it.each(["bundle", "from source through tsx"] as const)("quits and relaunches the seeded backend %s alongside an exported copy snapshot", shape => withOwnedTemp(async root => {
  const snapshot = join(root, "relay-bench-snapshot-checkpoint");
  mkdirSync(snapshot, { mode: 0o700 });
  writeFileSync(join(snapshot, DISPOSABLE_PROFILE_CLONE_MARKER), "", { mode: 0o600 });
  const output = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-test-"));
  try {
    expect(readdirSync(output)).not.toContain("ocr-review.cpuprofile");
    const sourceFlag = shape === "bundle" ? [] : ["--tsx"];
    const { stdout } = await checkpoint(root, [...sourceFlag, "--runs", "1", "--seed-runs", "200", "--seed-paused", "2", "--output", output], snapshot);
    const header = stdout.split("\n").find(line => line.startsWith("Dashboard checkpoint on "));
    expect(header).toMatch(/^Dashboard checkpoint on [0-9a-f]{40}, seeded store, 200 runs, 2 paused,/u);
    expect(header).toContain(`backend ${shape},`);
    expect(stdout).toContain("| Launch to backend ready | ms |");
    expect(stdout).toContain("Run Detail with Logs reads end at the first log row;");
    expect(readdirSync(output)).toContain("ocr-review.cpuprofile");
    const report = z.object({ dataMode: z.string(), runDetailReady: z.string(), seeded: z.object({ runs: z.number(), pausedRuns: z.number() }),
      measures: z.array(z.object({ name: z.string(), runs: z.number(), p95: z.number().optional() })),
      launches: z.array(z.object({ kind: z.string(), probe: CheckpointProbeSchema, finisherMs: z.number().nonnegative() })) })
      .parse(JSON.parse(readFileSync(join(output, "report.json"), "utf8")));
    for (const read of ["first", "warm"]) {
      const measure = report.measures.find(row => row.name === `OCR review ${read} read`);
      expect(measure?.runs).toBe(1);
      expect(measure?.p95).toBeGreaterThanOrEqual(0);
      expect(stdout).toContain(`| OCR review ${read} read | ms |`);
    }
    expect(report).toMatchObject({ dataMode: "seeded store, 200 runs, 2 paused, development mix", runDetailReady: "first log row", seeded: { runs: 200, pausedRuns: 2 } });
    expect(readdirSync(output)).toEqual(expect.arrayContaining(["checkpoint.md", "backend.cpuprofile", "finisher.cpuprofile", "queue.cpuprofile"]));
    expect(report.launches.map(launch => launch.kind)).toEqual(["first-use", "timed", "relaunch", "profiled"]);
    const heaps = report.launches.flatMap(({ probe }) => [probe.heapReady, probe.heapPeak, probe.heapGrowth]);
    expect(heaps.some(heap => heap && heap.workers.length > 0)).toBe(true);
    checkProfiles(output);
    expect(readdirSync(snapshot)).toEqual([DISPOSABLE_PROFILE_CLONE_MARKER]);
  } finally { rmSync(output, { recursive: true, force: true }); }
}), 480_000);
