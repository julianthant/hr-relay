import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createCiPlan, hasTimingArtifact, publishTimings, registeredTimingWorkflows, timingRunIds, verifyCiResults, verifyProofs, verifyUnitProof } from "../../../scripts/test/ci-plan.js";

const filters = { shared: "true", unit: "false", integration: "false", architecture: "false", smoke: "false" };
const none = { core: false, shardCount: 0, shards: [] };
const context = (workflow = "portable", extra: Record<string, unknown> = {}) => ({ workflow, event: "pull_request",
  base: workflow === "portable" ? "staging" : "main", head: workflow === "portable" ? "development" : "hotfix/x",
  draft: false, filters, ...extra });
const portableResults = { changes: { result: "success" }, lint: { result: "success" }, static: { result: "success" }, privacy: { result: "success" },
  ubuntu: { result: "success" }, integration: { result: "success" }, architecture: { result: "success" },
  perf: { result: "success" }, smoke: { result: "success" } };
const releaseResults = { ...portableResults, macos: { result: "success" },
  "unit-proofs": { result: "success" } };

const success = { result: "success" };
const fastResults = { changes: success, checks: success, docs: success, "red-on-base": success, ubuntu: success, smoke: { result: "skipped" } };

function cli(command: string, input: unknown, results?: unknown) {
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"),
    fileURLToPath(new URL("../../../scripts/test/ci-plan.ts", import.meta.url)), command, JSON.stringify(input),
    ...(results === undefined ? [] : [JSON.stringify(results)])], { encoding: "utf8" });
}

describe("flat CI plan", () => {
  it("plans five unit shards and three architecture shards for coder pushes, rejecting draft and pull request contexts", () => {
    const fast = context("fast", { base: "development", head: "task/ci/test", event: "push", affected: none });
    const plan = createCiPlan(fast);
    expect(plan.ubuntu.include).toEqual([
      ...Array.from({ length: 5 }, (_, i) => ({ suite: "unit", shard: i + 1, shards: 5 })),
      ...Array.from({ length: 3 }, (_, i) => ({ suite: "architecture", shard: i + 1, shards: 3 })),
    ]);
    expect(plan).toMatchObject({ workflow: "fast", lint: true, integration: false, perf: false, smoke: false,
      fullRelease: false, coverage: false, macos: { include: [] }, testJobs: 8 });
    for (const invalid of [{ ...fast, draft: true }, { ...fast, base: "staging" }, { ...fast, event: "workflow_dispatch" },
      { ...fast, event: "pull_request" }]) {
      expect(() => createCiPlan(invalid)).toThrow("Fast CI requires a working branch push.");
    }
    expect(createCiPlan({ ...fast, head: "task/ci/push" })).toEqual(plan);
    expect(() => createCiPlan({ ...fast, affected: undefined })).toThrow("Only fast CI takes the affected integration plan.");
    expect(() => createCiPlan(context("portable", { affected: none }))).toThrow("Only fast CI takes the affected integration plan.");
    for (const invalid of [{ ...fast, event: "push", head: "spike/ci" }, context("portable", { event: "push", head: "task/ci/push" })]) {
      expect(() => createCiPlan(invalid)).toThrow("working branch push");
    }
  });

  it("runs the selector's integration shards with their files on fast pushes only", () => {
    const shards = [["tests/a.integration.test.ts", "tests/b.integration.test.ts"], ["tests/c.integration.test.ts"]];
    const affected = { core: false, shardCount: 2, shards };
    let fast = context("fast", { base: "development", head: "task/ci/push", event: "push", landing: true,
      filters: { ...filters, shared: "false" }, affected });
    const plan = createCiPlan(fast);
    expect(plan.ubuntu.include).toEqual(shards.map((files, i) => ({ suite: "integration", shard: i + 1, shards: 2, files })));
    expect(plan).toMatchObject({ integration: true, unit: false, architecture: false, testJobs: 2 });
    expect(createCiPlan({ ...fast, filters }).testJobs).toBe(6);
    expect(createCiPlan({ ...fast, landing: false })).toMatchObject({ testJobs: 2 });
    expect(() => createCiPlan({ ...fast, landing: false, affected: { ...affected, shardCount: 3, shards: shards.slice(0, 1) } }))
      .toThrow("Affected shard count");
    expect(() => createCiPlan({ ...fast, event: "pull_request", draft: true })).toThrow();
    expect(() => createCiPlan({ ...fast, affected: { ...affected, shards: [[]] } })).toThrow();
    expect(() => createCiPlan({ ...fast, affected: { ...affected, shards: [["src/a.ts"]] } })).toThrow();
    fast = context("fast", { ...fast, affected: { ...affected, shardCount: 3, shards: [...shards, ["tests/d.integration.test.ts"]] } });
    expect(createCiPlan(fast).testJobs).toBe(3);
    expect(() => createCiPlan({ ...fast, landing: false })).toThrow("Affected shard count");
  });

  it.each([{ landing: false, units: 5, width: 3, cap: 2 }, { landing: true, units: 2, width: 2, cap: 6 }])(
    "verifies the full fast matrix for landing=$landing", ({ landing, units, width, cap }) => {
      const shards = Array.from({ length: cap }, (_, i) => [`tests/${i}.integration.test.ts`]);
      const push = context("fast", { event: "push", base: "development", head: "task/ci/push", landing,
        filters: { ...filters, smoke: "true" }, affected: { core: true, shardCount: 8, shards } });
      const plan = createCiPlan(push);
      expect(plan.testJobs).toBe(units + width + cap);
      expect(plan.ubuntu.include).toEqual([
        ...Array.from({ length: units }, (_, i) => ({ suite: "unit", shard: i + 1, shards: units })),
        ...Array.from({ length: width }, (_, i) => ({ suite: "architecture", shard: i + 1, shards: width })),
        ...shards.map((files, i) => ({ suite: "integration", shard: i + 1, shards: cap, files })),
      ]);
      expect(() => createCiPlan({ ...push, affected: { core: true, shardCount: 8, shards: [...shards, ["tests/extra.ts"]] } })).toThrow();
      const results = { ...fastResults, smoke: landing ? success : fastResults.smoke };
      expect(cli("verify", plan, results).status).toBe(0);
      expect(cli("verify", plan, { ...results, smoke: landing ? fastResults.smoke : success }).status).toBe(1);
      const incomplete = { ...plan, testJobs: plan.testJobs - 1, ubuntu: { include: plan.ubuntu.include.slice(1) } };
      expect(cli("verify", incomplete, results).status).toBe(1);
      const wrongWidth = { ...plan, ubuntu: { include: plan.ubuntu.include.map((row, i) =>
        i === 0 ? { ...row, shards: row.shards + 1 } : row) } };
      expect(() => verifyCiResults(wrongWidth, results)).toThrow("Fast matrix");
      const excessive = { ...plan, fastShards: { landing, integration: cap + 1 } };
      expect(() => verifyCiResults(excessive, results)).toThrow("Invalid fast shard plan");
    });

  it.each([{ shards: [] }, { shards: [["tests/small.integration.test.ts"]] }])(
    "requires explicit evidence when ordinary files exceed available coder capacity ($shards)", ({ shards }) => {
      const affected = { core: true, shardCount: shards.length + 1, shards, underfilled: true, pastCapCount: 1 };
      const push = context("fast", { base: "development", head: "task/ci/push", event: "push", affected });
      const plan = createCiPlan(push);
      expect(plan).toMatchObject({ integration: shards.length > 0, testJobs: 8 + shards.length });
      expect(() => verifyCiResults(plan, fastResults)).not.toThrow();
      expect(() => createCiPlan({ ...push, landing: true })).toThrow();
      expect(() => createCiPlan({ ...push, affected: { ...affected, underfilled: false } })).toThrow();
      expect(() => createCiPlan({ ...push, affected: { ...affected, core: false } })).toThrow();
      expect(() => createCiPlan({ ...push, affected: { ...affected, shardCount: shards.length } })).toThrow();
      for (const pastCapCount of [undefined, 0, -1, 0.5]) {
        expect(() => createCiPlan({ ...push, affected: { ...affected, pastCapCount } })).toThrow();
      }
      expect(() => createCiPlan({ ...push, affected: { ...affected, shardCount: shards.length + 2 } })).toThrow("Invalid omitted shard plan.");
      const complete = { ...affected, shardCount: shards.length, underfilled: false, pastCapCount: 0 };
      expect(createCiPlan({ ...push, affected: complete }).ubuntu.include).toEqual(plan.ubuntu.include);
    });

  it("selects smoke only for matching landing heads and requires it in their proof", () => {
    const push = context("fast", { event: "push", base: "development", head: "task/ci/push", affected: none });
    const matched = { ...push, landing: true, filters: { ...filters, smoke: "true" } };
    const plan = createCiPlan(matched);
    expect(plan).toMatchObject({ perf: false, smoke: true });
    expect(createCiPlan({ ...matched, landing: false }).smoke).toBe(false);
    expect(createCiPlan({ ...push, landing: true }).smoke).toBe(false);
    expect(createCiPlan(push).smoke).toBe(false);
    expect(() => createCiPlan({ ...matched, event: "pull_request" })).toThrow();
    expect(() => createCiPlan({ ...push, filters: { ...filters, smoke: "invalid" } })).toThrow("Path-filter outputs");

    const results = { ...fastResults, smoke: portableResults.smoke };
    expect(() => verifyCiResults(plan, results)).not.toThrow();
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(() => verifyCiResults(plan, { ...results, smoke: { result } })).toThrow("CI smoke must be success.");
    }
  });

  it.each(["portable", "release"])("selects perf and smoke on ready %s pull requests only", workflow => {
    for (const selectedFilters of [filters, { ...filters, shared: "false" }]) {
      expect(createCiPlan(context(workflow, { filters: selectedFilters }))).toMatchObject({ perf: true, smoke: true });
      expect(createCiPlan(context(workflow, { filters: selectedFilters, draft: true }))).toMatchObject({ perf: false, smoke: false });
    }
    if (workflow === "release") {
      expect(createCiPlan(context(workflow, { event: "workflow_dispatch", filters: {} }))).toMatchObject({ perf: false, smoke: false });
    }
  });

  it("keeps staging portable and preserves release/manual native shards", () => {
    const portable = createCiPlan(context());
    expect(portable.ubuntu.include.filter(row => row.suite === "unit")).toHaveLength(3);
    expect(portable.ubuntu.include.filter(row => row.suite === "architecture")).toHaveLength(2);
    expect(portable.ubuntu.include.filter(row => row.suite === "integration")).toHaveLength(30);
    expect(portable.macos.include).toEqual([]);
    expect(portable).not.toHaveProperty("windows");
    expect(portable.testJobs).toBe(35);
    const unitOnly = createCiPlan(context("portable", { filters: { ...filters, shared: "false", unit: "true" } }));
    expect(unitOnly.ubuntu.include.filter(row => row.suite === "unit")).toHaveLength(3);
    expect(unitOnly.ubuntu.include.filter(row => row.suite === "integration")).toHaveLength(0);
    for (const manual of [false, true]) {
      const plan = createCiPlan(context("release", manual ? { event: "workflow_dispatch", base: "", head: "", filters: {}, draft: true } : {}));
      expect(plan.macos.include).toEqual(Array.from({ length: 5 }, (_, i) => ({ suite: "native", shard: i + 1, shards: 5 })));
      expect(plan).not.toHaveProperty("windows");
      expect(plan.testJobs).toBe(40);
    }
  });

  it.each([
    { suite: "integration", draft: false, shards: 5 },
    { suite: "unit", draft: false, shards: 1 },
    { suite: "shared", draft: true, shards: 1 },
  ])("preserves native-only/draft layout $suite/$draft", ({ suite, draft, shards }) => {
    const plan = createCiPlan(context("release", { filters: { ...filters, shared: "false", [suite]: "true" }, draft }));
    expect(plan.macos.include).toEqual(Array.from({ length: shards }, (_, i) => ({ suite: "native", shard: i + 1, shards })));
  });

  it("preserves Markdown matrix omissions and prevents native work on invalid main heads", () => {
    for (const workflow of ["portable", "release"]) {
      const plan = createCiPlan(context(workflow, { filters: { ...filters, shared: "false" } }));
      expect(plan.testJobs).toBe(0);
    }
    const invalid = createCiPlan(context("release", { head: "fix/other" }));
    expect(invalid.fullRelease).toBe(false);
    expect(invalid.macos.include).toEqual([]);
    const hotfix = createCiPlan(context("release", { head: "hotfix/x" }));
    expect(hotfix.fullRelease).toBe(true);
    expect(hotfix.macos.include).toEqual(createCiPlan(context("release")).macos.include);
    expect(createCiPlan(context("release", { head: "hotfix" })).fullRelease).toBe(false);
  });

  it("plans the staging-to-main release with every suite, perf, smoke, native shards and coverage", () => {
    const cut = context("release", { head: "staging", filters: { ...filters, shared: "false" } });
    const plan = createCiPlan(cut);
    expect(plan).toMatchObject({ workflow: "release", fullRelease: true, coverage: true, lint: true, perf: true, smoke: true,
      unit: true, integration: true, architecture: true, testJobs: 40 });
    expect(plan.ubuntu.include.filter(row => row.suite === "integration")).toHaveLength(30);
    expect(plan.macos.include).toEqual(createCiPlan(context("release")).macos.include);
    const results = { ...releaseResults, coverage: { result: "success" } };
    expect(() => verifyCiResults(plan, results)).not.toThrow();
    expect(publishTimings(plan, results)).toBe(true);
    for (const job of ["macos", "unit-proofs", "perf", "smoke", "coverage"]) {
      expect(() => verifyCiResults(plan, { ...results, [job]: { result: "skipped" } })).toThrow();
    }
    expect(() => verifyCiResults(plan, releaseResults)).toThrow("CI coverage must be success.");
    expect(createCiPlan({ ...cut, draft: true })).toMatchObject({ fullRelease: true, coverage: false,
      unit: false, integration: false, perf: false, smoke: false, testJobs: 0 });
    for (const other of [context(), context("release"), context("release", { event: "workflow_dispatch", base: "", head: "", filters: {} })]) {
      expect(createCiPlan(other).coverage).toBe(false);
    }
    for (const invalid of [{ ...cut, workflow: "full" }, { ...cut, workflow: "feasibility" }, { ...cut, event: "schedule" },
      context("portable", { event: "schedule" }), context("fast", { event: "workflow_dispatch" })]) {
      expect(() => createCiPlan(invalid)).toThrow();
    }
  });

  it("refuses incorrect entry contexts and incomplete filters", () => {
    for (const input of [context("portable", { base: "main" }), context("portable", { base: "main", head: "staging" }), context("portable", { event: "workflow_dispatch" }),
      context("release", { base: "staging" }), context("portable", { filters: {} }), context("portable", { filters: { ...filters, unit: "unknown" } })]) {
      expect(() => createCiPlan(input)).toThrow();
    }
  });

  it("runs the real CLI and preserves failure exit status", () => {
    const valid = cli("plan", context());
    expect(valid.error).toBeUndefined();
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout)).toEqual(createCiPlan(context()));
    expect(cli("verify", createCiPlan(context()), portableResults).status).toBe(0);
    expect(cli("verify", createCiPlan(context()), { ...portableResults, ubuntu: { result: "failure" } }).status).toBe(1);
    expect(cli("verify", createCiPlan(context()), { ...portableResults, ubuntu: { result: "cancelled" } }).status).toBe(1);
    expect(JSON.parse(cli("publish", createCiPlan(context()), portableResults).stdout)).toBe(true);
    expect(JSON.parse(cli("publish", createCiPlan(context()), { ...portableResults, static: { result: "failure" } }).stdout)).toBe(false);
    expect(JSON.parse(cli("publish", createCiPlan(context()), { ...portableResults, static: { result: "cancelled" } }).stdout)).toBe(false);
    expect(cli("plan", context("portable", { filters: {} })).status).toBe(1);
    expect(cli("unknown", {}).status).toBe(1);
  });
});

describe("flat CI failure fences", () => {
  it("folds fast proofs into the development gate and rejects unsuccessful or missing results", () => {
    const skipped = { result: "skipped" };
    const push = { event: "push", base: "development", affected: none };
    for (const prefix of ["task", "feat", "fix", "chore", "ci", "docs", "refactor", "perf", "test", "deps", "revert", "dependabot"]) {
      const plan = createCiPlan(context("fast", { ...push, head: prefix + "/ci/demo" }));
      expect(plan.redOnBase).toBe(prefix === "task");
      const positive: Record<string, { result: string }> = { ...fastResults, "red-on-base": prefix === "task" ? success : skipped };
      expect(() => verifyCiResults(plan, positive)).not.toThrow();
      for (const job of Object.keys(positive)) {
        for (const result of ["failure", "cancelled", positive[job].result === "success" ? "skipped" : "success"]) {
          expect(() => verifyCiResults(plan, { ...positive, [job]: { result } })).toThrow();
        }
        const missing = { ...positive };
        delete missing[job];
        expect(() => verifyCiResults(plan, missing)).toThrow();
      }
    }
    const omitted = createCiPlan(context("fast", { ...push, head: "docs/guide", filters: { ...filters, shared: "false" } }));
    expect(omitted.testJobs).toBe(0);
    const results = { ...fastResults, ubuntu: skipped, "red-on-base": skipped };
    expect(() => verifyCiResults(omitted, results)).not.toThrow();
    expect(() => verifyCiResults(omitted, { ...results, ubuntu: success })).toThrow("CI ubuntu must be skipped.");
  });

  it("requires every proof, and publishes timings only after every proof passes", () => {
    expect(() => verifyCiResults(createCiPlan(context()), portableResults)).not.toThrow();
    expect(() => verifyCiResults(createCiPlan(context("release")), releaseResults)).not.toThrow();
    const manual = createCiPlan(context("release", { event: "workflow_dispatch", base: "", head: "", filters: {} }));
    expect(() => verifyCiResults(manual, { ...releaseResults, perf: { result: "skipped" }, smoke: { result: "skipped" } })).not.toThrow();
    expect(publishTimings(createCiPlan(context()), portableResults)).toBe(true);
    expect(publishTimings(createCiPlan(context("release")), releaseResults)).toBe(true);
    expect(publishTimings(manual, { ...releaseResults, perf: { result: "skipped" }, smoke: { result: "skipped" } })).toBe(true);
    expect(publishTimings(createCiPlan(context()), { ...portableResults, privacy: { result: "failure" } })).toBe(false);
    expect(publishTimings(createCiPlan(context()), { ...portableResults, privacy: { result: "cancelled" } })).toBe(false);
    expect(() => publishTimings(createCiPlan(context()), { changes: { result: "bogus" } })).toThrow();
    for (const workflow of ["portable", "release"]) {
      const plan = createCiPlan(context(workflow, { filters: { ...filters, shared: "false" } }));
      const omitted = { ...releaseResults, ubuntu: { result: "skipped" }, macos: { result: "skipped" } };
      expect(() => verifyCiResults(plan, omitted)).not.toThrow();
      expect(publishTimings(plan, omitted)).toBe(false);
      expect(() => verifyCiResults(plan, { ...omitted, ubuntu: { result: "success" } })).toThrow();
      expect(publishTimings(plan, { ...omitted, ubuntu: { result: "failure" } })).toBe(false);
    }
  });

  it.each(["failure", "cancelled", "skipped"])("refuses unsuccessful or missing mandatory outcomes %s", result => {
    for (const workflow of ["portable", "release"]) {
      const plan = createCiPlan(context(workflow));
      const positive: Record<string, { result: string }> = workflow === "portable" ? portableResults : releaseResults;
      for (const job of Object.keys(positive)) {
        expect(() => verifyCiResults(plan, { ...positive, [job]: { result } })).toThrow();
        const missing = { ...positive };
        delete missing[job];
        expect(() => verifyCiResults(plan, missing)).toThrow();
      }
    }
  });

  it("requires timing input proofs before publication and both selected native platforms", () => {
    const plan = createCiPlan(context("release"));
    expect(() => verifyProofs(plan, releaseResults)).not.toThrow();
    expect(() => verifyProofs(plan, { ...releaseResults, architecture: { result: "failure" } })).toThrow();
    expect(() => verifyUnitProof(plan, releaseResults)).not.toThrow();
    for (const platform of ["macos"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(() => verifyUnitProof(plan, { ...releaseResults, [platform]: { result } })).toThrow();
      }
    }
    const empty = { ...plan, macos: { include: [] }, testJobs: plan.ubuntu.include.length };
    expect(() => verifyUnitProof(empty, { ...releaseResults, macos: { result: "skipped" } })).toThrow();
    const missing = { ...plan, macos: undefined };
    expect(() => verifyUnitProof(missing, releaseResults)).toThrow();
  });

  it("refuses malformed selectors, matrices and timing counts", () => {
    const plan = createCiPlan(context());
    for (const field of ["unit", "integration", "architecture", "fullRelease", "coverage", "redOnBase", "lint", "perf", "smoke"]) {
      for (const value of [undefined, "false", 1, {}]) {
        expect(() => verifyCiResults({ ...plan, [field]: value }, portableResults)).toThrow();
      }
    }
    for (const testJobs of [undefined, -1, 1.5, NaN, Infinity, 0]) {
      expect(() => verifyCiResults({ ...plan, testJobs }, portableResults)).toThrow();
    }
  });
});

describe("registered CI timing history", () => {
  it("queries only registered eligible workflow IDs, including before release registration", () => {
    expect(registeredTimingWorkflows([{ id: 1, path: ".github/workflows/staging.yml" }, { id: 3, path: ".github/workflows/other.yml" }])).toEqual([1]);
    expect(registeredTimingWorkflows([{ id: 1, path: ".github/workflows/staging.yml" }, { id: 2, path: ".github/workflows/production.yml" }])).toEqual([1, 2]);
    expect(registeredTimingWorkflows([])).toEqual([]);
    expect(timingRunIds({ currentRunId: 9, runs: [] })).toEqual([]);
    expect(hasTimingArtifact([])).toBe(false);
  });

  it("orders CI and release history together, excludes the current run, and rejects corrupt responses", () => {
    expect(timingRunIds({ currentRunId: 9, runs: [
      { id: 5, created_at: "2026-11-02T00:00:00Z", conclusion: "success" },
      { id: 9, created_at: "2026-11-03T00:00:00Z", conclusion: "success" },
      { id: 4, created_at: "2026-11-03T00:00:00Z", conclusion: "success" },
      { id: 6, created_at: "2026-11-03T00:00:00Z", conclusion: "success" },
    ] })).toEqual([6, 4, 5]);
    expect(hasTimingArtifact([{ name: "ci-timings", expired: true }])).toBe(false);
    expect(hasTimingArtifact([{ name: "ci-timings", expired: false }])).toBe(true);
    expect(() => registeredTimingWorkflows([{ path: ".github/workflows/staging.yml" }])).toThrow();
    expect(() => timingRunIds({ currentRunId: 9, runs: [{ id: 1, created_at: "invalid", conclusion: "success" }] })).toThrow();
    expect(() => timingRunIds({ currentRunId: 9, runs: [{ id: 1, created_at: "2026-11-03T00:00:00Z", conclusion: "failure" }] })).toThrow();
    expect(() => hasTimingArtifact([{ name: "ci-timings" }])).toThrow();
  });
});
