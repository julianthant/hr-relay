import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";

const run = promisify(execFile);
const STORE_PREFIX = "relay-bench-seeded-";
const SIZE = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5 };
const SIZE_ARGS = ["--seed-runs", "12", "--seed-paused", "2", "--seed-timeline", "8", "--seed-notifications", "5"];
const CountSchema = z.strictObject({ count: z.number() });
const CpuProfileSchema = z.object({
  nodes: z.array(z.object({ id: z.number(), callFrame: z.object({ functionName: z.string(), url: z.string() }) })),
  samples: z.array(z.number()),
  timeDeltas: z.array(z.number()),
});
const archiveProbe = `data:text/javascript,${encodeURIComponent(`
  import { DatabaseSync } from "node:sqlite";
  const prepare = DatabaseSync.prototype.prepare;
  const statements = [
    "SELECT 1 FROM timeline_events WHERE id=?",
    "SELECT 1 FROM timeline_events WHERE id=? LIMIT 1",
    "INSERT INTO timeline_events (",
    "INSERT INTO run_state_facts(cursor,run_id,payload_json,kind,worker_id) VALUES(?,?,?,?,?)",
  ];
  const counts = statements.map(() => 0);
  DatabaseSync.prototype.prepare = function (sql) {
    const index = statements.findIndex(statement => sql === statement || statement.endsWith("(") && sql.startsWith(statement));
    if (index >= 0) counts[index]++;
    return prepare.call(this, sql);
  };
  process.on("exit", () => process.stdout.write(JSON.stringify(counts)));
`)}`;

const tmp = () => realpathSync(tmpdir());
const seededStores = () => readdirSync(tmp()).filter(name => name.startsWith(STORE_PREFIX)).sort();
const entry = (name: string) => join(import.meta.dirname, "../../../scripts/bench", name);

function bench(script: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return run(process.execPath, ["--import", "tsx", entry(script), "--seeded", ...args], {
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

function reportCpuProfile(directory: string): void {
  const path = readdirSync(directory).find(name => name.endsWith(".0.001.cpuprofile"));
  assert(path !== undefined, "expected a main-thread CPU profile");
  const { nodes, samples, timeDeltas } = CpuProfileSchema.parse(JSON.parse(readFileSync(join(directory, path), "utf8")));
  const frames = new Map(nodes.map(node => [node.id, node.callFrame]));
  const self = new Map<string, number>();
  const categories = { zod: 0, canonicalJson: 0, hash: 0, sqlite: 0, other: 0 };
  for (const [index, id] of samples.entries()) {
    const frame = frames.get(id);
    assert(frame !== undefined);
    const ms = timeDeltas[index] / 1_000;
    const label = `${frame.functionName} ${basename(frame.url)}`.trim();
    self.set(label, (self.get(label) ?? 0) + ms);
    const category = frame.url.includes("/zod/") ? "zod"
      : frame.url.includes("canonical-json") ? "canonicalJson"
        : /crypto|sha256|stable-uuid/u.test(frame.url) ? "hash" : frame.url.includes("sqlite") ? "sqlite" : "other";
    categories[category] += ms;
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25);
  process.stderr.write(`${JSON.stringify({ seeded5xCpuSelfMs: { categories, top } })}\n`);
}

it.each([
  SIZE,
  { ...SIZE, runs: 4_565, pausedRuns: 25, timelineEntries: 14 },
  { ...SIZE, runs: 18_260, pausedRuns: 25, timelineEntries: 14 },
])("builds a store at the current schema with $runs runs", async (size) => {
  const directory = mkdtempSync(join(tmp(), STORE_PREFIX));
  const profile = size.runs === 4_565 ? mkdtempSync(join(tmp(), "relay-seed-cpu-")) : undefined;
  try {
    const cpu = profile === undefined ? [] : ["--cpu-prof", "--cpu-prof-dir", profile];
    const { stdout } = await run(process.execPath, [...cpu, "--import", "tsx", "--import", archiveProbe, entry("seeded-store.ts"), directory, JSON.stringify(size)],
      { env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 120_000 });
    if (profile !== undefined) reportCpuProfile(profile);
    expect(JSON.parse(stdout)).toEqual([1, 1, 1, 1]);
    const archive = findFile(directory, "imported-history.sqlite");
    const state = findFile(directory, "state.db");
    expect(count(archive, "SELECT count(*) AS count FROM runs")).toBe(size.runs);
    expect(count(archive, "SELECT count(*) AS count FROM runs WHERE pause_state='paused'")).toBe(size.pausedRuns);
    expect(count(archive, "SELECT count(*) AS count FROM notifications")).toBe(size.notifications);
    expect(count(archive, `SELECT count(*) AS count FROM (SELECT run_id FROM timeline_events GROUP BY run_id HAVING count(*) < ${String(size.timelineEntries)})`)).toBe(0);
    expect(count(state, "SELECT count(*) AS count FROM runs")).toBe(size.runs);
    expect(count(state, "SELECT count(*) AS count FROM runs WHERE pause_state='paused'")).toBe(size.pausedRuns);
  } finally {
    if (profile !== undefined) rmSync(profile, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
}, 180_000);

it.each([
  ["run-detail-lane.ts", ["--runs", "1"], '"results"'],
  ["notification-scan.ts", ["--runs", "1"], '"passed": true'],
])("completes %s in seeded mode and removes the store", async (script, args, marker) => {
  const before = seededStores();
  const { stdout } = await bench(script, [...args, ...SIZE_ARGS]);
  expect(stdout).toContain(marker);
  expect(seededStores()).toEqual(before);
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
    expect(others).toEqual([]);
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
