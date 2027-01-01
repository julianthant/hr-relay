import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { createAffectedTestsPlanner } from "../../../scripts/test/affected-tests.js";
import stoppedRun from "../../support/fixtures/ci/landing-integration.json" with { type: "json" };
import { captureNode } from "../../support/helpers/owned-child.js";
import { fixture } from "../../support/helpers/scripts/affected-plan-world.js";
import { job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

it("keeps changed and required landing tests and lists distant importers past the six jobs", () => {
  const changed = "tests/changed.integration.test.ts";
  const required = "tests/backend/assistant/plugins/workflows/facts.integration.test.ts";
  const near = Array.from({ length: 4 }, (_, i) => `tests/z-${i}.integration.test.ts`);
  const far = ["tests/a.integration.test.ts", "tests/b.integration.test.ts"];
  const times = Object.fromEntries([...near, ...far].map(file => [file, 1800]));
  const { root, write, commit } = fixture({ ...times, [changed]: 1810, [required]: 1810 });
  write("src/workflows/source.ts", "export const value = 1;");
  write("src/barrel.ts", 'import "./workflows/source.js";');
  write(required, "");
  for (const file of near) write(file, 'import "../src/workflows/source.js";');
  for (const file of far) write(file, 'import "../src/barrel.js";');
  const base = commit();
  write("src/workflows/source.ts", "export const value = 2;");
  write(changed, "");
  const plan = createAffectedTestsPlanner(root)(base, commit(), 6);
  expect(plan.shards).toHaveLength(6);
  expect(plan.shards.flat().sort()).toEqual([changed, required, ...near].sort());
  expect(plan.pastCap).toEqual(far);
  expect(plan.core).toBe(true);
});

it("counts missing landing times at the positive integration mean when filling six jobs", () => {
  const { root, write, commit } = fixture({
    "tests/a.integration.test.ts": 100,
    "tests/b.integration.test.ts": 100,
    "tests/c.integration.test.ts": 700,
    "tests/zero.integration.test.ts": 0,
    "tests/unit.test.ts": 9000,
  });
  const files = Array.from({ length: 37 }, (_, i) => `tests/new-${i}.integration.test.ts`).sort();
  write("src/source.ts", "export const value = 1;");
  for (const file of files) write(file, 'import "../src/source.js";');
  const base = commit();
  write("src/source.ts", "export const value = 2;");
  const plan = createAffectedTestsPlanner(root)(base, commit(), 6);
  expect(plan.shards.map(shard => shard.length)).toEqual([6, 6, 6, 6, 6, 6]);
  expect(plan.shards.flat().sort()).toEqual(files.slice(0, 36));
  expect(plan.pastCap).toEqual(files.slice(36));
});

it("runs every affected landing file when a small change fits one job", () => {
  const { root, write, commit } = fixture();
  const files = ["tests/a.integration.test.ts", "tests/b.integration.test.ts"];
  write("src/source.ts", "export const value = 1;");
  for (const file of files) write(file, 'import "../src/source.js";');
  const base = commit();
  write("src/source.ts", "export const value = 2;");
  expect(createAffectedTestsPlanner(root)(base, commit(), 6)).toEqual({
    core: false, shardCount: 1, shards: [files], pastCap: [], excluded: [],
  });
});

it("balances every file from the stopped six-job landing run", () => {
  const times: Record<string, number> = stoppedRun;
  const { root, write, commit } = fixture(times);
  const base = commit();
  for (const file of Object.keys(times)) write(file, "");
  const plan = createAffectedTestsPlanner(root)(base, commit(), 6);
  expect(plan.shards).toHaveLength(6);
  expect(plan.shards.flat().sort()).toEqual(Object.keys(times).sort());
  expect(plan.pastCap).toEqual([]);
  const loads = plan.shards.map(files => files.reduce((sum, file) => sum + (times[file] ?? 0), 0));
  expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(5);
});

it("shares unknown files even when five long tests leave one shard empty", () => {
  const heavy = Array.from({ length: 5 }, (_, i) => `tests/heavy-${i}.integration.test.ts`);
  const light = Array.from({ length: 6 }, (_, i) => `tests/light-${i}.integration.test.ts`);
  const unknown = Array.from({ length: 24 }, (_, i) => `tests/new-${i}.integration.test.ts`);
  const times = Object.fromEntries([...heavy, ...light].map(file => [file, heavy.includes(file) ? 400 : 5]));
  const { root, write, commit } = fixture(times);
  const base = commit();
  for (const file of [...heavy, ...unknown]) write(file, "");
  const { shards } = createAffectedTestsPlanner(root)(base, commit(), 6);
  expect(shards.flat().sort()).toEqual([...heavy, ...unknown].sort());
  expect(shards.map(files => files.filter(file => unknown.includes(file)).length)).toEqual([4, 4, 4, 4, 4, 4]);
});

it("records affected file times and merges them into inherited times only after successful proofs", () => {
  const ubuntu = job(workflowSources.development, "ubuntu");
  const step = ubuntu.split("name: Affected integration tests")[1]?.split("\n      - ")[0];
  expect(step).toContain('report="$RUNNER_TEMP/durations/Linux-integration-ubuntu-${SLICE%/*}.json"');
  expect(step).toContain('--reporter=json --outputFile.json="$report"');
  expect(step).toContain('node --import tsx scripts/test/ci-files.ts compact-report "$report"');
  const gate = job(workflowSources.development, "development");
  const publish = gate.slice(gate.indexOf("node --import tsx scripts/test/ci-plan.ts verify"));
  expect(publish).toContain("name: ci-balancing");
  expect(publish).toContain("pattern: durations-ubuntu-integration-*");
  expect(publish).toContain('node --import tsx scripts/test/ci-files.ts durations "$RUNNER_TEMP/durations"');
  expect(publish).toContain("name: ci-timings");
  expect(publish.match(/if: \$\{\{ success\(\) && fromJSON\(needs.changes.outputs.plan\).integration \}\}/gu)).toHaveLength(4);
});

function integrationLookup() {
  const changes = job(workflowSources.development, "changes");
  const script = changes.match(/id: integration-times\n[\s\S]*?script: \|\n((?: {12}[^\n]*\n)+)/u)?.[1];
  assert.ok(script);
  return script;
}

it("chooses newer retained successful Development times only for landing selection", async () => {
  const changes = job(workflowSources.development, "changes");
  const script = integrationLookup();
  const setOutput = vi.fn();
  const artifacts = [9, 8, 7, 6, 5].map(id => ({ workflow_run: { id }, expired: id === 7 }));
  const listArtifactsForRepo = vi.fn().mockResolvedValue({ data: { artifacts } });
  const listWorkflowRuns = vi.fn().mockResolvedValue({ data: { workflow_runs: [9, 7, 6, 5].map(id => ({ id })) } });
  for (const full of ["5", "6"]) {
    await runInNewContext(`(async () => {${script}})()`, {
      github: { rest: { actions: { listArtifactsForRepo, listWorkflowRuns } } },
      context: { repo: {}, runId: 9 }, process: { env: { FULL_RUN: full } }, core: { setOutput },
    });
  }
  expect(listWorkflowRuns).toHaveBeenCalledWith({ workflow_id: "development.yml", status: "success", per_page: 100 });
  expect(setOutput).toHaveBeenCalledExactlyOnceWith("run", "6");
  expect(changes).toContain('if [[ "$cap" == 6 && -n "${INTEGRATION_RUN:-}" ]]; then');
});

it.each(["listArtifactsForRepo", "listWorkflowRuns"] as const)("keeps the existing times when %s rejects", async request => {
  const actions = {
    listArtifactsForRepo: vi.fn().mockResolvedValue({ data: { artifacts: [{ workflow_run: { id: 6 }, expired: false }] } }),
    listWorkflowRuns: vi.fn(),
  };
  actions[request].mockRejectedValue(new Error("unavailable"));
  const core = { warning: vi.fn(), setOutput: vi.fn() };
  await runInNewContext(`(async () => {${integrationLookup()}})()`, {
    github: { rest: { actions } }, context: { repo: {}, runId: 9 }, process: { env: { FULL_RUN: "5" } }, core,
  });
  expect(core.warning).toHaveBeenCalledOnce();
  expect(core.setOutput).not.toHaveBeenCalled();
});

function mergeTimes(root: string, input: string, output: string) {
  const script = fileURLToPath(new URL("../../../scripts/test/ci-files.ts", import.meta.url));
  return captureNode(["--import", import.meta.resolve("tsx"), script, "merge-times", input, output], {
    cwd: root, env: {}, timeoutMs: 10_000,
  });
}

it.each(["development", "staging", "production"] as const)("keeps seed-only times when %s downloads full checks", async workflow => {
  const changes = job(workflowSources[workflow], "changes");
  const path = changes.match(/name: ci-timings\n +path: (.+)/u)?.[1];
  assert.ok(path);
  const { root, write } = fixture({ "tests/seed.test.ts": 445.6, "tests/both.test.ts": 5, "tests/gone.test.ts": 7 });
  write("tests/seed.test.ts", "");
  write("tests/both.test.ts", "");
  const seed = "scripts/test/ci-durations.json";
  const input = join(path.replace("${{ runner.temp }}", "temp"), "ci-durations.json");
  write(input, JSON.stringify({ "tests/both.test.ts": 20, "tests/deleted.test.ts": 8 }));
  if (input !== seed) await mergeTimes(root, input, seed);
  expect(JSON.parse(readFileSync(join(root, seed), "utf8"))).toEqual({ "tests/seed.test.ts": 445.6, "tests/both.test.ts": 20 });
  expect(path).toBe("${{ runner.temp }}/full-times/");
  expect(changes).toContain('node --import tsx scripts/test/ci-files.ts merge-times "$RUNNER_TEMP/full-times/ci-durations.json" scripts/test/ci-durations.json');
});

it("retains full-check files while newer Development times take precedence", async () => {
  const changes = job(workflowSources.development, "changes");
  expect(changes).toContain('recent="$RUNNER_TEMP/integration-times/ci-durations.json"');
  expect(changes).toContain('node --import tsx scripts/test/ci-files.ts merge-times "$recent" "$recent"');
  const { root, write } = fixture({ "tests/full.test.ts": 30, "tests/both.test.ts": 5 });
  for (const file of ["full", "both", "new"]) write(`tests/${file}.test.ts`, "");
  const full = join(root, "scripts/test/ci-durations.json");
  const recent = join(root, "integration-times/ci-durations.json");
  write("integration-times/ci-durations.json", JSON.stringify({ "tests/new.test.ts": 10, "tests/both.test.ts": 20 }));
  await mergeTimes(root, recent, recent);
  expect(JSON.parse(readFileSync(recent, "utf8"))).toEqual({ "tests/full.test.ts": 30, "tests/both.test.ts": 20, "tests/new.test.ts": 10 });
  expect(JSON.parse(readFileSync(full, "utf8"))).toEqual({ "tests/full.test.ts": 30, "tests/both.test.ts": 5 });
});

it.each([
  { initial: 5, before: [[0, 1, 2, 3]] },
  { initial: 130, before: [[0, 1], [2, 3]] },
])("redistributes only the selected dashboard tests after packing them at $initial seconds", ({ initial, before }) => {
  const selected = ["a", "b", "c", "d"].map(id => `tests/dashboard/${id}.integration.test.ts`);
  const deferred = "tests/dashboard/later.integration.test.ts";
  const isolated = "tests/dashboard/serial.integration.test.ts";
  const times = (seconds: number[]) => Object.fromEntries(selected.map((file, i) => [file, seconds[i]]));
  const { root, write, commit } = fixture({ ...times(selected.map(() => initial)), [deferred]: 601 });
  write("src/dashboard/start.ts", "export const ready = false;");
  for (const file of [...selected, deferred, isolated]) write(file, 'import "../../src/dashboard/start.js";');
  const base = commit();
  write("src/dashboard/start.ts", "export const ready = true;");
  const head = commit();
  const plan = createAffectedTestsPlanner(root, new Set([isolated]));
  const original = { core: true, shardCount: before.length + 1, shards: before.map(bin => bin.map(i => selected[i])),
    pastCap: [deferred], excluded: [isolated] };
  const landing = plan(base, head, 6);
  expect(plan(base, head)).toEqual(original);
  vi.stubEnv("RUNNER_TEMP", root);
  vi.stubEnv("INTEGRATION_RUN", "27");
  try {
    const report = (seconds: number[]) => write("integration-times/ci-durations.json", JSON.stringify({ ...times(seconds), [deferred]: 1, [isolated]: 1 }));
    report([110, 90, 55, 45]);
    expect(plan(base, head)).toEqual(original);
    report([420, 350, 230, 160]);
    expect(plan(base, head)).toEqual({
      ...original, shardCount: 3, shards: [[selected[0], selected[3]], [selected[1], selected[2]]],
    });
    expect(plan(base, head, 6)).toEqual(landing);
  } finally {
    vi.unstubAllEnvs();
  }
});
