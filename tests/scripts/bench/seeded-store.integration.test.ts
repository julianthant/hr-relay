import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { RunSchema } from "../../../scripts/bench/read-lanes-measure.js";
import { nativeStatePath, seededHistory, withSeededStore } from "../../../scripts/bench/seeded-store.js";
import { nativeTemplates } from "../../../scripts/bench/seeded-store-native.js";
import { seededSizeFromOptions } from "../../../scripts/bench/seeded-store-options.js";
import { inspectNativeAuthority } from "../../../src/backend/storage/sqlite/authority-inspection.js";
import { invariantQueries, invariantViolations } from "../../../src/backend/storage/sqlite/authority-stored-rows.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { testProcessImport } from "../../support/compiled-process.js";

const run = promisify(execFile);
const STORE_PREFIX = "relay-bench-seeded-";
const SIZE = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5, mix: "development" } as const;
const STATE_COUNTS = { development: { done: 6, cancelled: 2, failed: 1, waiting: 1 }, unfinished: { done: 0, cancelled: 0, failed: 0, waiting: 10 } };
const SIZE_ARGS = ["--seed-runs", "12", "--seed-paused", "2", "--seed-timeline", "8", "--seed-notifications", "5"];
const CountSchema = z.strictObject({ count: z.number() });
const StatSchema = z.strictObject({ stat: z.string() });
const PlanSchema = z.array(z.looseObject({ detail: z.string() }));

const tmp = () => realpathSync(tmpdir());
const workerRoot = tmp();
const seededStores = () => readdirSync(tmp()).filter(name => name.startsWith(STORE_PREFIX)).sort();
const entry = (name: string) => join(import.meta.dirname, "../../../scripts/bench", name);

beforeEach(() => {
  const root = mkdtempSync(join(workerRoot, "seed-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root);
  const { execArgv } = process;
  process.execArgv = ["--import", testProcessImport()];
  return () => {
    const compiledAgain = readdirSync(root).filter(name => name.startsWith("tsx-")).flatMap(name => readdirSync(join(root, name)));
    process.execArgv = execArgv;
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    expect(compiledAgain).toHaveLength(0);
  };
});

it("removes the seeded log probe store while preserving a concurrent peer", async () => {
  const peer = mkdtempSync(join(workerRoot, STORE_PREFIX));
  try {
    await withSeededStore({ ...SIZE, mix: "unfinished" }, async owned => {
      expect(seededStores()).toEqual([basename(owned)]);
      expect(count(nativeStatePath(owned), "SELECT count(*) AS count FROM runs WHERE state='terminal' AND dry_run=1")).toBe(1);
      expect(count(nativeStatePath(owned), "SELECT count(*) AS count FROM runs WHERE outcome='interrupted' AND dry_run=1")).toBe(1);
    }, { checkpoint: true, logPush: true });
    expect(seededStores()).toEqual([]);
    expect(existsSync(peer)).toBe(true);
  } finally { rmSync(peer, { recursive: true, force: true }); }
});

function bench(script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, ["--import", testProcessImport(), entry(script), "--seeded", ...args], {
    env: { ...process.env, ...env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 170_000, maxBuffer: 16 * 1024 * 1024,
  });
}

function count(path: string, sql: string): number {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return CountSchema.parse(database.prepare(sql).get()).count; } finally { database.close(); }
}

function findFile(directory: string, name: string): string {
  const [found, ...others] = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(`/${name}`));
  if (found === undefined || others.length > 0) throw new Error(`expected exactly one ${name}`);
  return join(directory, found);
}

it.each([
  SIZE,
  { ...SIZE, runs: 4_565, pausedRuns: 25, timelineEntries: 14 },
])("builds a store at the current schema with $runs runs", async (size) => {
  const directory = mkdtempSync(join(tmp(), STORE_PREFIX));
  try {
    await run(process.execPath, ["--import", testProcessImport(), entry("seeded-store.ts"), directory, JSON.stringify(size)],
      { env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 120_000 });
    const archive = findFile(directory, "imported-history.sqlite");
    const state = findFile(directory, "state.db");
    expect(count(archive, "SELECT count(*) AS count FROM runs")).toBe(size.runs);
    expect(count(archive, "SELECT count(*) AS count FROM runs WHERE pause_state='paused'")).toBe(size.pausedRuns);
    expect(count(archive, "SELECT count(*) AS count FROM notifications")).toBe(size.notifications);
    expect(count(archive, `SELECT count(*) AS count FROM (SELECT run_id FROM timeline_events GROUP BY run_id HAVING count(*) < ${String(size.timelineEntries)})`)).toBe(0);
    expect(count(state, "SELECT count(*) AS count FROM runs")).toBe(size.runs);
    expect(count(state, "SELECT count(*) AS count FROM runs WHERE pause_state='paused'")).toBe(size.pausedRuns);
    expect(count(state, "SELECT count(*) AS count FROM runs WHERE workflow IN ('ocr', 'ocr-page')")).toBe(0);
    expect(existsSync(join(directory, ".relay-bench-signin"))).toBe(false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 180_000);

it("adds one finished OCR review and its page only to the checkpoint's native store", async () => {
  const directory = mkdtempSync(join(tmp(), STORE_PREFIX));
  try {
    await run(process.execPath, ["--import", testProcessImport(), entry("seeded-store.ts"), directory, JSON.stringify(SIZE), "--checkpoint-ocr"],
      { env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 120_000 });
    expect(existsSync(join(directory, ".relay-bench-signin"))).toBe(false);
    const state = findFile(directory, "state.db");
    expect(count(state, "SELECT count(*) AS count FROM runs")).toBe(SIZE.runs + 2);
    for (const workflow of ["ocr", "ocr-page"]) {
      expect(count(state, `SELECT count(*) AS count FROM runs WHERE workflow='${workflow}' AND state='terminal' AND outcome='done'`)).toBe(1);
      expect(count(state, `SELECT count(*) AS count FROM runs WHERE workflow='${workflow}' AND state='terminal' AND outcome='done' AND dry_run=0`)).toBe(1);
    }
    expect(count(findFile(directory, "imported-history.sqlite"), "SELECT count(*) AS count FROM runs")).toBe(SIZE.runs);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 180_000);

it("keeps the native store valid for startup after adding the log probe dry run", async () => {
  await withSeededStore(SIZE, async directory => {
    const database = new DatabaseSync(nativeStatePath(directory), { readOnly: true });
    try {
      expect(inspectNativeAuthority(database).profileId).toBeTruthy();
      const targets = database.prepare("SELECT outcome FROM runs WHERE outcome='interrupted' AND dry_run=1").all();
      expect(targets).toEqual([{ outcome: "interrupted" }]);
    } finally { database.close(); }
  }, { checkpoint: true, logPush: true });
}, 180_000);

it("refreshes planner statistics so the completion check looks up each run's result by run ID", async () => {
  const size = { ...SIZE, runs: 60 };
  await withSeededStore(size, async directory => {
    const database = new DatabaseSync(nativeStatePath(directory), { readOnly: true });
    try {
      const results = CountSchema.parse(database.prepare("SELECT count(*) AS count FROM run_results").get()).count;
      const stat = StatSchema.parse(database.prepare("SELECT stat FROM sqlite_stat1 WHERE idx='sqlite_autoindex_run_results_2'").get());
      expect(Number(stat.stat.split(" ")[0])).toBe(results);
      const consequences = invariantQueries().find(({ name }) => name === "run-completion-consequences");
      assert(consequences !== undefined);
      const plan = PlanSchema.parse(database.prepare(`EXPLAIN QUERY PLAN ${consequences.sql}`).all()).map(({ detail }) => detail);
      expect(plan).toContain("SEARCH result USING INDEX sqlite_autoindex_run_results_2 (run_id=?) LEFT-JOIN");
      expect(plan).not.toContain("SCAN result LEFT-JOIN");
      expect(invariantViolations(database)).toEqual([]);
      expect(count(nativeStatePath(directory), "SELECT count(*) AS count FROM runs")).toBe(size.runs + 2);
    } finally { database.close(); }
  }, { checkpoint: true });
}, 180_000);

it("sizes 20x archive and native pools with 25 paused runs", () => {
  const size = seededSizeFromOptions({ seeded: true, "seed-runs": "18260", "seed-paused": "25", "seed-mix": "unfinished" });
  const now = new Date("2026-12-11T18:00:00.000Z");
  const history = seededHistory(size, now, "bench-sizing").build([]).runs;
  expect(history).toHaveLength(18_260);
  expect(history.filter(({ run }) => run.pause?.state === "paused")).toHaveLength(25);
  expect(history.every(({ events }) => events.length >= size.timelineEntries)).toBe(true);

  const native = nativeTemplates(now, "bench-sizing", size);
  expect(native.filter(({ state }) => state === "paused")).toHaveLength(25);
  expect(native.filter(({ state }) => state === "waiting")).toHaveLength(18_235);
}, 120_000);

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

it.each(["development", "unfinished"] as const)("builds a valid %s store whose failed runs are already published", async mix => {
  await withSeededStore({ ...SIZE, mix }, async directory => {
    const state = nativeStatePath(directory), { done, cancelled, failed, waiting } = STATE_COUNTS[mix];
    for (const [outcome, expected] of Object.entries({ done, cancelled, failed })) {
      expect(count(state, `SELECT count(*) AS count FROM runs WHERE outcome='${outcome}'`)).toBe(expected);
    }
    expect(count(state, "SELECT count(*) AS count FROM runs WHERE state='parked-gate'")).toBe(waiting);
    expect(count(state, "SELECT count(*) AS count FROM run_results")).toBe(done + cancelled + failed);
    expect(count(state, `SELECT count(*) AS count FROM run_failures failure WHERE EXISTS (SELECT 1 FROM notifications, json_each(publications_json) publication
      WHERE json_extract(publication.value,'$.event.failureId')=failure.id)`)).toBe(failed);
    const database = new DatabaseSync(state, { readOnly: true });
    try { expect(inspectNativeAuthority(database).profileId).toBeTruthy(); } finally { database.close(); }
  });
}, 180_000);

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
