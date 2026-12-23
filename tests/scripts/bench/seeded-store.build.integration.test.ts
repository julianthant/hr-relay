import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { nativeStatePath, seededHistory, withSeededStore } from "../../../scripts/bench/seeded-store.js";
import { nativeTemplates } from "../../../scripts/bench/seeded-store-native.js";
import { seededSizeFromOptions } from "../../../scripts/bench/seeded-store-options.js";
import { inspectNativeAuthority } from "../../../src/backend/storage/sqlite/authority-inspection.js";
import { invariantQueries, invariantViolations } from "../../../src/backend/storage/sqlite/authority-stored-rows.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { captureNode } from "../../support/helpers/owned-child.js";
import { benchEntry, seededStores, STORE_PREFIX, tmp, useOwnTempRoot, workerRoot } from "../../support/helpers/scripts/seeded-store.js";

const SIZE = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5, mix: "development" } as const;
const OUTPUT_LIMIT = 1024 * 1024;
const STATE_COUNTS = { development: { done: 6, cancelled: 2, failed: 1, waiting: 1 }, unfinished: { done: 0, cancelled: 0, failed: 0, waiting: 10 } };
const buildInChild = async (...[args, options]: Parameters<typeof captureNode>) => {
  const output = await captureNode(args, options);
  expect(output.stdout.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
  expect(output.stderr.length).toBeLessThanOrEqual(OUTPUT_LIMIT);
  return output;
};
const CountSchema = z.strictObject({ count: z.number() });
const StatSchema = z.strictObject({ stat: z.string() });
const PlanSchema = z.array(z.looseObject({ detail: z.string() }));

beforeEach(useOwnTempRoot);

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
    await buildInChild(["--import", "tsx", benchEntry("seeded-store.ts"), directory, JSON.stringify(size)],
      { env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeoutMs: 120_000 });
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
    await buildInChild(["--import", "tsx", benchEntry("seeded-store.ts"), directory, JSON.stringify(SIZE), "--checkpoint-ocr"],
      { env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeoutMs: 120_000 });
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
