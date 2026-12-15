import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { HeapProfileSchema } from "../../../scripts/bench/dashboard-checkpoint-heap-report.js";
import { parseCpuProfile } from "../../../scripts/bench/dashboard-checkpoint-report.js";
import { CHECKPOINT_SCREENS, checkpointProfileFile } from "../../../scripts/bench/dashboard-checkpoint-screens.js";
import { CheckpointProbeSchema } from "../../../scripts/bench/dashboard-checkpoint-serve.js";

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

const run = promisify(execFile);
const entry = fileURLToPath(new URL("../../../scripts/bench/dashboard-checkpoint.ts", import.meta.url));
const leftovers = (root: string) => readdirSync(root).filter(name => /^relay-(?:bench-seeded|checkpoint-(?:timed|profiled))-/u.test(name));

async function withOwnedTemp(use: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "rcit-"));
  try {
    await use(root);
    expect(leftovers(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function printLaneTrace(args: readonly string[], stderr: string) {
  const shape = args.includes("--tsx") ? "tsx" : "bundle";
  const lines = stderr.split("\n").filter(line => line.startsWith("LANEDIAG "));
  const { RUNNER_TEMP } = process.env;
  if (RUNNER_TEMP !== undefined && lines.length > 0) {
    mkdirSync(join(RUNNER_TEMP, "durations"), { recursive: true });
    writeFileSync(join(RUNNER_TEMP, "durations", `lane-trace-${shape}.txt`), lines.map(line => line.slice(0, 320)).join("\n"));
  }
  process.stderr.write(`LANEDIAG ${shape} ${lines.length} lines\n${lines.slice(-600).map(line => `${shape} ${line.slice(0, 320)}`).join("\n")}\n`);
}

function checkpoint(root: string, args: readonly string[], snapshot?: string) {
  return run(process.execPath, ["--import", "tsx", entry, "--seeded", "--warm", "1", ...args], {
    env: { ...process.env, TMPDIR: root, [RUNTIME_PROFILE_ENV]: "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: snapshot },
    timeout: 470_000, maxBuffer: 64 * 1024 * 1024,
  }).then(result => { printLaneTrace(args, result.stderr); return result; }).catch((error: unknown) => {
    if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") {
      printLaneTrace(args, error.stderr);
      const shape = args.includes("--tsx") ? "tsx" : "bundle";
      const deadline = /dashboard read lane exceeded its graceful shutdown deadline: model \(asked to close while [a-z0-9 (),-]+; at the deadline [a-z0-9 (),-]+\)/u.exec(error.stderr);
      if (deadline) process.stderr.write(`Error: seeded checkpoint ${shape} after 2000 ms grace ${deadline[0]}\n`);
      if (error.stderr.includes("RUNTIME_CUSTODY_UNCERTAIN")) process.stderr.write(`Error: seeded checkpoint ${shape} RUNTIME_CUSTODY_UNCERTAIN\n`);
    }
    throw error;
  });
}

it.each(["bundle", "from source through tsx"] as const)("quits and relaunches the seeded backend %s alongside an exported copy snapshot", shape => withOwnedTemp(async root => {
  const snapshot = join(root, "relay-bench-snapshot-checkpoint");
  mkdirSync(snapshot, { mode: 0o700 });
  writeFileSync(join(snapshot, DISPOSABLE_PROFILE_CLONE_MARKER), "", { mode: 0o600 });
  const output = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-test-"));
  try {
    expect(readdirSync(output)).not.toContain("ocr-review.cpuprofile");
    const sourceFlag = shape === "bundle" ? [] : ["--tsx"];
    const { stdout } = await checkpoint(root, [...sourceFlag, "--runs", "1", "--seed-runs", "200", "--seed-paused", "2", "--seed-mix", "unfinished", "--output", output], snapshot);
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
    expect(report).toMatchObject({ dataMode: "seeded store, 200 runs, 2 paused, unfinished mix", runDetailReady: "first log row", seeded: { runs: 200, pausedRuns: 2 } });
    expect(readdirSync(output)).toEqual(expect.arrayContaining(["checkpoint.md", "backend.cpuprofile", "finisher.cpuprofile", "queue.cpuprofile"]));
    expect(report.launches.map(launch => launch.kind)).toEqual(["first-use", "timed", "relaunch", "profiled"]);
    const heaps = report.launches.flatMap(({ probe }) => [probe.heapReady, probe.heapPeak, probe.heapGrowth]);
    expect(heaps.some(heap => heap && heap.workers.length > 0)).toBe(true);
    checkProfiles(output);
    expect(readdirSync(snapshot)).toEqual([DISPOSABLE_PROFILE_CLONE_MARKER]);
  } finally { rmSync(output, { recursive: true, force: true }); }
}), 480_000);

it("stops before timing when the seeded store lacks a screen's run, and removes the store", () => withOwnedTemp(async root => {
  await assert.rejects(checkpoint(root, ["--tsx", "--runs", "1", "--seed-runs", "4", "--seed-paused", "4"]), { stderr: /checkpoint-logs-run-missing/u });
}), 480_000);
