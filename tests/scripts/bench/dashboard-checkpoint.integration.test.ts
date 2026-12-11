import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";

const run = promisify(execFile);
const entry = join(import.meta.dirname, "../../../scripts/bench/dashboard-checkpoint.ts");
const leftovers = (root: string) => readdirSync(root).filter(name => /^relay-(?:bench-seeded|checkpoint-(?:timed|profiled))-/u.test(name));

async function withOwnedTemp(use: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-it-"));
  try {
    await use(root);
    expect(leftovers(root)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function checkpoint(root: string, args: readonly string[]) {
  return run(process.execPath, ["--import", "tsx", entry, "--seeded", "--tsx", "--warm", "1", ...args], {
    env: { ...process.env, TMPDIR: root, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 470_000, maxBuffer: 64 * 1024 * 1024,
  });
}

it("runs one seeded checkpoint, names the seeded data mode and removes the store", () => withOwnedTemp(async root => {
  const output = mkdtempSync(join(realpathSync(tmpdir()), "relay-checkpoint-test-"));
  try {
    const { stdout } = await checkpoint(root, ["--runs", "1", "--seed-runs", "200", "--seed-paused", "2", "--output", output]);
    expect(stdout).toMatch(/^Dashboard checkpoint on [0-9a-f]{40}, seeded store, 200 runs, 2 paused, backend from source through tsx,/u);
    expect(stdout).toContain("| Launch to backend ready | ms |");
    expect(stdout).toContain("Run Detail with Logs reads end at the first log row;");
    expect(stdout).toContain("| OCR review first read | ms | n/a | n/a | n/a–n/a | 0 | p95 ≤ 1000 | not seeded (#2712) |");
    expect(readdirSync(output)).not.toContain("trace-ocr-review.json");
    const report = z.object({ dataMode: z.string(), runDetailReady: z.string(), seeded: z.object({ runs: z.number(), pausedRuns: z.number() }) })
      .parse(JSON.parse(readFileSync(join(output, "report.json"), "utf8")));
    expect(report).toMatchObject({ dataMode: "seeded store, 200 runs, 2 paused", runDetailReady: "first log row", seeded: { runs: 200, pausedRuns: 2 } });
    expect(readdirSync(output)).toEqual(expect.arrayContaining(["checkpoint.md", "backend.cpuprofile", "finisher.cpuprofile"]));
  } finally { rmSync(output, { recursive: true, force: true }); }
}), 480_000);

it("stops before timing when the seeded store lacks a screen's run, and removes the store", () => withOwnedTemp(async root => {
  await assert.rejects(checkpoint(root, ["--runs", "1", "--seed-runs", "4", "--seed-paused", "4"]), { stderr: /checkpoint-logs-run-missing/u });
}), 480_000);
