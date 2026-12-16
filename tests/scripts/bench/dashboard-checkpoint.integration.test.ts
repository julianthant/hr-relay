import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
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
import { SEEDED_STORE_PREFIX } from "../../../scripts/bench/seeded-store-binding.js";
import { nativeStatePath } from "../../../scripts/bench/seeded-store.js";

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

function checkpoint(root: string, args: readonly string[], snapshot?: string, onStderr?: (chunk: unknown) => void) {
  const running = run(process.execPath, ["--import", "tsx", entry, "--seeded", "--warm", "1", ...args], {
    env: { ...process.env, TMPDIR: root, [RUNTIME_PROFILE_ENV]: "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: snapshot },
    timeout: 470_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (onStderr !== undefined) running.child.stderr?.on("data", onStderr);
  return running.catch((error: unknown) => {
    if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") {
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

it("stops before timing when the seeded store lacks a screen's run, and removes the store", () => withOwnedTemp(async root => {
  await assert.rejects(checkpoint(root, ["--tsx", "--runs", "1", "--seed-runs", "4", "--seed-paused", "4"]), { stderr: /checkpoint-logs-run-missing/u });
}), 480_000);

const BacklogSchema = z.strictObject({ unfinished: z.number(), notices: z.number() });

function copiedBacklog(root: string) {
  const [store, ...others] = readdirSync(root).filter(name => name.startsWith(SEEDED_STORE_PREFIX));
  if (store === undefined || others.length > 0) throw new Error("checkpoint-test-store-not-unique");
  const source = nativeStatePath(join(root, store)), copy = join(root, "stopped-state.db");
  for (const suffix of ["", "-wal"]) if (existsSync(`${source}${suffix}`)) copyFileSync(`${source}${suffix}`, `${copy}${suffix}`);
  const database = new DatabaseSync(copy);
  try {
    return BacklogSchema.parse({ ...database.prepare(`SELECT count(*) AS unfinished,
      (SELECT count(DISTINCT run_id) FROM notifications WHERE run_id IN (SELECT id FROM runs WHERE state IS NOT 'terminal')) AS notices
      FROM runs WHERE state IS NOT 'terminal'`).get() });
  } finally { database.close(); }
}

it("quits every launch of the seeded bundle with a full backlog of unfinished runs", () => withOwnedTemp(async root => {
  const output = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-test-"));
  let stderr = "", backlog: z.infer<typeof BacklogSchema> | undefined;
  const readBacklog = (chunk: unknown) => {
    stderr += String(chunk);
    if (stderr.includes("Checkpoint launch finished: relaunch,")) backlog ??= copiedBacklog(root);
  };
  try {
    const { stdout } = await checkpoint(root, ["--runs", "1", "--seed-runs", "200", "--seed-paused", "2", "--seed-mix", "unfinished", "--output", output], undefined, readBacklog);
    expect(stdout).toMatch(/^Dashboard checkpoint on [0-9a-f]{40}, seeded store, 200 runs, 2 paused, unfinished mix, backend bundle,/mu);
    const report = z.object({ dataMode: z.string(), launches: z.array(z.object({ kind: z.string() })) })
      .parse(JSON.parse(readFileSync(join(output, "report.json"), "utf8")));
    expect(report.dataMode).toBe("seeded store, 200 runs, 2 paused, unfinished mix");
    expect(report.launches.map(launch => launch.kind)).toEqual(["first-use", "timed", "relaunch", "profiled"]);
    const { unfinished, notices } = BacklogSchema.parse(backlog);
    expect(unfinished).toBeGreaterThanOrEqual(198);
    expect(notices).toBeGreaterThanOrEqual(198);
  } finally { rmSync(output, { recursive: true, force: true }); }
}), 480_000);
