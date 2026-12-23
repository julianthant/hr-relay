import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { RunSchema } from "../../../scripts/bench/read-lanes-measure.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { benchEntry, seededStores, tmp, useOwnTempRoot } from "../../support/helpers/scripts/seeded-store.js";

const run = promisify(execFile);
const SIZE_ARGS = ["--seed-runs", "12", "--seed-paused", "2", "--seed-timeline", "8", "--seed-notifications", "5"];

beforeEach(useOwnTempRoot);

function bench(script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, ["--import", "tsx", benchEntry(script), "--seeded", ...args], {
    env: { ...process.env, ...env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 170_000, maxBuffer: 16 * 1024 * 1024,
  });
}

it.each([
  ["run-detail-lane.ts", ["--runs", "1"], '"results"'],
  ["notification-scan.ts", ["--runs", "1"], '"passed": true'],
])("completes %s in seeded mode and removes the store", async (script, args, marker) => {
  const before = seededStores();
  const { stdout } = await bench(script, [...args, ...SIZE_ARGS]);
  expect(stdout).toContain(marker);
  expect(stdout).toContain('"seedMix": "development"');
  expect(seededStores()).toEqual(before);
}, 180_000);

async function checkNotificationDrain(mix: string, expected: number) {
  const { stdout, stderr } = await bench("run-detail-lane.ts", ["--runs", "1", "--seed-mix", mix, ...SIZE_ARGS]);
  expect(stdout).toContain(`"seedMix": "${mix}"`);
  expect(stdout).toContain(`"expected": ${String(expected)},\n    "published": ${String(expected)}`);
  expect(stderr).toMatch(new RegExp(`Notification backlog: ${String(expected)} published in \\d+ ms, stream delivery in another \\d+ ms before the first trial`, "u"));
}

it("drains the development mix's startup notifications before the Run Detail trials", () => checkNotificationDrain("development", 1), 180_000);

it("drains the seeded notification backlog before the Run Detail trials", () => checkNotificationDrain("unfinished", 10), 180_000);

it("writes the seeded G2 report outside the checkout and removes the store", async () => {
  const reports = () => readdirSync(process.cwd()).filter(name => name.startsWith("read-lanes-g2-")).sort();
  const before = { stores: seededStores(), reports: reports() };
  const directory = mkdtempSync(join(tmp(), "relay-bench-report-"));
  try {
    const { stdout } = await bench("read-lanes.ts", ["--runs", "1", "--g2-output-dir", directory]);
    expect(stdout).toContain('"verdict"');
    const [report, ...others] = readdirSync(directory);
    expect(report).toMatch(/^read-lanes-g2-.*\.json$/u);
    expect(stdout).toContain('"seedMix": "development"');
    expect(others).toEqual([]);
    assert(report !== undefined);
    const trials = z.array(RunSchema);
    const saved = z.object({ runs: z.object({ A: trials, B: trials }) }).parse(JSON.parse(readFileSync(join(directory, report), "utf8")));
    expect(saved.runs.A).toHaveLength(1);
    expect(saved.runs.B).toHaveLength(1);
    expect(seededStores()).toEqual(before.stores);
    expect(reports()).toEqual(before.reports);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 180_000);

it("removes the store when the bench fails", async () => {
  const before = seededStores();
  await assert.rejects(bench("run-detail-lane.ts", ["--runs", "1", "--seed-runs", "4", "--seed-paused", "4"]), {
    stderr: /run-detail-bench-copy-run-required/u,
  });
  expect(seededStores()).toEqual(before);
}, 180_000);

it("reads no installed-profile path", async () => {
  const home = mkdtempSync(join(tmp(), "relay-bench-home-"));
  const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), LOCALAPPDATA: join(home, "Local"),
    XDG_DATA_HOME: join(home, "share"), XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  mkdirSync(env.APPDATA);
  try {
    const { stdout } = await bench("notification-scan.ts", ["--runs", "1", ...SIZE_ARGS], env);
    expect(stdout).toContain('"passed": true');
    expect(readdirSync(home, { recursive: true }).filter(path => !String(path).startsWith("AppData"))).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 180_000);
