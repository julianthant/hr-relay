import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { readTestSettings } from "../../../scripts/test/test-settings.js";
import { LINUX_NATIVE_FILES, NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES, selectCiFiles } from "../../../scripts/test/ci-files.js";
import { dialogsShareShape } from "../../support/helpers/dashboard/smoke/state-rules.js";
import {
  discoverTimings, expandActions, expression, filters, githubScript, job, jobNames, planFor, portableResults,
  publication, releaseResults, selectUsingAdapter, summary, uploadGate, workflowSources,
} from "../../support/helpers/scripts/workflow-steps.js";

const { development, pr, staging, production } = workflowSources;

const taskBranch = "task/ci/demo";
function expectNodeVersionPins(body: string, name: string): void {
  const uses = body.match(/uses: actions\/setup-node@/gu)?.length ?? 0;
  const pins = body.match(/node-version-file: \.node-version/gu)?.length ?? 0;
  expect(pins, name).toBe(uses);
  expect(body, name).not.toContain("node-version-file: package.json");
  const setupSteps = body.split(/\n {6}- /u).filter(step => /(?:^|\n {8})uses: actions\/setup-node@/u.test(step));
  expect(setupSteps, name).toHaveLength(uses);
  for (const [index, step] of setupSteps.entries()) {
    const inputs = step.match(/(?:^|\n {8})with:\s*\n((?: {10}[^\n]*(?:\n|$))*)/u)?.[1] ?? "";
    expect(inputs, `${name} setup-node step ${index + 1}`).toMatch(/^ {10}node-version-file: \.node-version[ \t]*$/mu);
  }
}

describe("development task push", () => {
  it("rejects an independent gallery story that draws a cross-story dialog reference", async () => {
    const page = {
      viewportSize: () => ({ width: 1280, height: 720 }),
      evaluate: vi.fn().mockResolvedValue([{ kind: "dialog:custom", variant: null, shape: {} }]),
      context: vi.fn(), url: vi.fn(),
    };
    await expect(dialogsShareShape({
      page, storyId: "queue/status/queued", story: { title: "Queued", render: () => null }, dialogShapes: new Map(),
    })).rejects.toThrow("queue/status/queued draws dialog:custom with a cross-story reference");
  });

  it("runs the shared smoke command for browser inputs on task pushes", () => {
    const filter = job(development, "changes").match(/^ {12}smoke:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
    assert.ok(filter);
    for (const checks of [development, staging, production]) expect(job(checks, "changes")).toContain("predicate-quantifier: every");
    const patterns = [...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern);
    const matches = (file: string) => patterns.every(pattern => pattern.startsWith("!")
      ? !matchesGlob(file, pattern.slice(1)) : matchesGlob(file, pattern));
    for (const file of ["tests/smoke/dashboard.smoke.ts", "tests/smoke/dashboard-states.gallery.ts", "tests/smoke/gallery/index.html",
      "playwright.smoke.config.ts", ".github/workflows/development.yml", "tests/support/helpers/dashboard/smoke/stories/catalogue.ts",
      "tests/support/helpers/dashboard/served-fixtures/seeded-bff.ts", "tests/support/fixtures/dashboard/fixture-day.ts",
      "tests/support/fixtures/operator-command-fixtures.ts", "tests/support/helpers/synthetic-storage-admission.ts",
      "tsconfig.json", ".node-version", "scripts/build/windows-observer-policy.ts", "vite.dashboard.config.ts", "src/dashboard/index.html",
      "tests/support/helpers/credential-keychain-fake.ts"]) {
      expect(matches(file), file).toBe(true);
    }
    for (const file of ["README.md", "tests/smoke/README.md", "tests/scripts/test/ci-plan.test.ts"]) {
      expect(matches(file), file).toBe(false);
    }
    const body = job(development, "smoke");
    const changes = job(development, "changes");
    expect(changes).toContain("smoke-matrix: ${{ steps.smoke-matrix.outputs.matrix }}");
    expect(changes).toContain("python3 tests/support/helpers/dashboard/smoke/smoke-lanes.py matrix");
    expect(body).toContain("matrix: ${{ fromJSON(needs.changes.outputs.smoke-matrix) }}");
    expect(body).toContain("SLOTS: ${{ strategy.job-total }}");
    expect(body).toContain('run: npm run test:smoke -- --test-list "$RUNNER_TEMP/smoke-tests.txt"');
    expect(body).toContain("-f tests/support/helpers/dashboard/smoke/verify-shard.jq");
    const condition = body.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    const affected = { core: false, shardCount: 0, shards: [], landing: true };
    for (const [file, expected] of [
      ["src/backend/runtime/workers/worker-ipc-router.ts", false],
      ["src/dashboard/index.html", true],
      ["tests/support/helpers/dashboard/smoke/smoke-fixtures.ts", true],
      ["src/backend/transports/http/routes/shell.ts", true],
    ] as const) {
      const plan = selectUsingAdapter("fast", "push", { head: taskBranch, affected }, { ...filters, smoke: String(matches(file)) });
      expect(plan.smoke, file).toBe(expected);
      expect(expression(condition, { changes: { outputs: { plan: JSON.stringify(plan) } } }, {}, "fast"), file).toBe(expected);
    }
  });
});

describe("separate event and admitted proof workflows", () => {
  it("pins every setup-node step to the Node 26.14.0 version file", () => {
    expect(readFileSync(new URL("../../../.node-version", import.meta.url), "utf8")).toBe("26.14.0\n");
    expect(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))).toMatchObject({ engines: { node: ">=26.14.0" } });
    for (const name of readdirSync(new URL("../../../.github/workflows/", import.meta.url))) {
      if (!name.endsWith(".yml")) continue;
      const body = readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
      expectNodeVersionPins(expandActions(body), name);
    }
  });

  it("rejects a missing setup-node pin even when another step balances the count", () => {
    const malformed = `    steps:
      - uses: actions/setup-node@v7
        with:
          node-version-file: .node-version
      - name: Set up Node again
        uses: actions/setup-node@v7
        with:
          cache: npm
      - uses: example/another-action@v1
        with:
          node-version-file: .node-version
`;
    expect(() => expectNodeVersionPins(malformed, "malformed.yml")).toThrow("malformed.yml setup-node step 2");
  });

  it("executes the shared selection adapter for staging, release and manual entries", () => {
    expect(selectUsingAdapter("portable", "pull_request", { base: "staging", head: "development" }, filters)).toEqual(planFor("portable"));
    expect(() => selectUsingAdapter("portable", "pull_request", { base: "main", head: "staging" }, filters)).toThrow("Portable CI requires a staging pull request.");
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "staging" }, { ...filters, shared: "false" }))
      .toMatchObject({ workflow: "release", fullRelease: true, coverage: true, perf: true, smoke: true, testJobs: 40 });
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "staging", draft: true }, filters))
      .toMatchObject({ fullRelease: true, coverage: false, integration: false });
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "fix/other" }, filters).fullRelease).toBe(false);
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "hotfix/x" }, filters)).toEqual(planFor("release", { head: "hotfix/x" }));
    expect(planFor("release", { head: "hotfix/x" }).fullRelease).toBe(true);
    expect(selectUsingAdapter("release", "workflow_dispatch", {}, {})).toMatchObject({ perf: false, smoke: false });
    expect(selectUsingAdapter("release", "workflow_dispatch", {}, {}).testJobs).toBe(40);
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "hotfix/x" }, { ...filters, shared: "false" }).testJobs).toBe(0);
    expect(() => selectUsingAdapter("portable", "pull_request", { base: "staging", head: "development" }, {})).toThrow();
  });

  it("uses standard runners for Development setup and small runners for the other pinned jobs", () => {
    for (const name of ["changes", "development"]) expect(job(development, name)).toMatch(/^ {4}runs-on: ubuntu-latest$/mu);
    for (const [workflow, name] of [
      [pr, "metadata"],
      [staging, "changes"], [staging, "staging"], [production, "production"],
    ]) expect(job(workflow, name)).toContain("runs-on: ubuntu-slim");
  });

  it.each(["perf", "smoke"])("runs %s separately on Ubuntu with the integration-shard setup", name => {
    const body = job(name === "perf" ? staging : development, name);
    expect(body).toContain(`name: ${name}`);
    expect(body).toContain("runs-on: ubuntu-latest");
    expect(body).toContain(name === "perf" ? "needs: changes" : "needs: [changes, checks]");
    expect(body).toContain("timeout-minutes: 20");
    for (const setup of ["actions/checkout@v7", "actions/setup-node@v7", "node-version-file: .node-version",
      "cache: npm", "run: npm ci", "actions/cache@v6",
      "path: ~/.cache/ms-playwright", "key: ${{ runner.os }}-${{ runner.arch }}-playwright-chromium-${{ hashFiles('package-lock.json') }}",
      "run: npx playwright install chromium", "run: npm run web:build", "mktemp -d /dev/shm/relay-tmp.XXXXXX",
      String.raw`printf 'TMPDIR=%s\nTEMP=%s\nTMP=%s\n' "$dir" "$dir" "$dir" >> "$GITHUB_ENV"`]) {
      expect(body).toContain(setup);
    }
    if (name === "smoke") expect(body).toContain("run: npm run build:observer-policy");
    expect(body).toContain(`run: npm run test:${name}`);
    const condition = body.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    for (const workflow of ["portable", "release"] as const) {
      for (const draft of [false, true]) {
        const plan = planFor(workflow, { draft, filters: { ...filters, shared: "false" } });
        expect(expression(condition, { changes: { outputs: { plan: JSON.stringify(plan) } } }, {})).toBe(!draft);
      }
    }
    const manual = selectUsingAdapter("release", "workflow_dispatch", {}, {});
    expect(expression(condition, { changes: { outputs: { plan: JSON.stringify(manual) } } }, {})).toBe(false);
  });

  it("collects and merges coverage in Production alone among the entry workflows", () => {
    const directory = new URL("../../../.github/workflows/", import.meta.url);
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (!file.isFile() || !/\.ya?ml$/u.test(file.name)) continue;
      const workflow = expandActions(readFileSync(new URL(file.name, directory), "utf8"));
      expect(workflow).not.toContain("test:coverage");
      if (["staging.yml", "development.yml"].includes(file.name)) expect(workflow).not.toMatch(/(?<!\$\{COVERAGE_FLAGS:\+)--coverage/u);
      else if (file.name !== "production.yml") expect(workflow).not.toContain("--coverage");
      if (file.name === "staging.yml") expect(staging).not.toMatch(/--coverage|COVERAGE_FLAGS:|coverage-ubuntu/u);
    }
    const coverage = job(production, "coverage");
    const condition = coverage.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    const cut = planFor("release", { head: "staging" });
    for (const plan of [planFor("fast"), planFor("portable"), planFor("release"), planFor("release", { head: "staging", draft: true }), cut]) {
      const needs = { changes: { outputs: { plan: JSON.stringify(plan) } } };
      expect(expression(condition, needs, {}, plan.workflow)).toBe(plan === cut);
      for (const shard of ["ubuntu", "macos"]) {
        const body = job(production, shard);
        const flags = body.match(/^ {6}COVERAGE_FLAGS: (.+)$/mu)?.[1];
        assert.ok(flags);
        expect(expression(flags, needs, {}, plan.workflow)).toBe(plan === cut
          ? "--coverage --no-coverage.thresholds --coverage.reporter=json" : "");
        expect(body).toContain("coverage-final.json");
        expect(body).toContain("if: fromJSON(needs.changes.outputs.plan).coverage");
      }
    }
    expect(coverage).toContain("needs: [changes, ubuntu, macos]");
    expect(coverage).toContain("pattern: coverage-*");
    expect(coverage).toContain('scripts/ci/full-coverage.ts "$RUNNER_TEMP/full-coverage" "$PLAN"');
    expect(coverage).not.toContain("npm run test:");
    expect(production).not.toContain("coverage-result");
    expect(jobNames(production)).not.toContain("release-batch");
  });

  it.each(["portable", "release"] as const)("requires perf and smoke in the %s workflow that owns timing publication", workflow => {
    const source = workflow === "release" ? production : staging;
    const positive = workflow === "portable" ? portableResults : releaseResults;
    const plan = planFor(workflow);
    for (const name of ["perf", "smoke"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        const outcomes = { ...positive, [name]: { result } };
        expect(summary(source, "unit", plan, { outcomes })).toBe("failure");
        expect(publication(source, plan, outcomes)).toBe("upload=false\n");
      }
      const missing: Record<string, { result: string }> = { ...positive };
      delete missing[name];
      expect(summary(source, "unit", plan, { outcomes: missing })).toBe("failure");
    }
    const draft = planFor(workflow, { draft: true });
    const skipped = { ...positive, perf: { result: "skipped" }, smoke: { result: "skipped" } };
    expect(summary(source, "unit", draft, { outcomes: skipped })).toBe("success");
    for (const name of ["perf", "smoke"]) {
      expect(summary(source, "unit", draft, { outcomes: { ...skipped, [name]: { result: "success" } } })).toBe("failure");
    }
  });

  it("keeps portable timing discovery and browser suites in Staging", () => {
    const portableLookup = githubScript("timings", staging);
    expect(portableLookup).not.toContain("listArtifactsForRepo");
    expect(githubScript("timings")).toContain("listArtifactsForRepo");
    const developmentLookup = githubScript("timings");
    expect(githubScript("timings", staging)).toBe(developmentLookup.slice(developmentLookup.indexOf("const { execFileSync } = require('node:child_process');")));
    for (const name of ["perf", "smoke"]) {
      expect(job(staging, name)).toContain(`run: npm run test:${name}`);
      expect(job(staging, name)).toContain(`if: \${{ fromJSON(needs.changes.outputs.plan).${name} }}`);
    }
    expect(job(staging, "smoke")).toContain("verify-shard.jq");
  });

  it("loads the memory and time scale from the runner's settings file in every test job", () => {
    const loader = 'node --import tsx scripts/test/test-settings.ts "$GITHUB_ENV"';
    expect(readTestSettings(fileURLToPath(new URL("../../..", import.meta.url)))).toEqual({ RELAY_TEST_RAM_MB: "2048", RELAY_TEST_TIME_SCALE: "2.5" });
    for (const [name, workflow] of Object.entries(workflowSources)) expect(workflow, name).not.toMatch(/RELAY_TEST_(?:RAM_MB|TIME_SCALE):/u);
    for (const checks of [development, staging, production]) expect(checks.match(/- &test-settings\n {8}name: Load the test settings\n {8}shell: bash\n {8}run: (.+)\n/u)?.[1]).toBe(loader);
    expect(job(staging, "static")).toContain(loader);
    const loads = [
      ...["checks", "red-on-base", "ubuntu", "smoke", "windows-setup"].map(name => [name, job(development, name), "test-settings"] as const),
      ...["static", "ubuntu", "perf", "smoke"].map(name => [name, job(staging, name), "test-settings"] as const),
      ...["static", "ubuntu", "macos", "perf", "smoke"].map(name => [name, job(production, name), "test-settings"] as const),
      ["windows", job(development, "windows"), loader] as const,
    ];
    for (const [name, body, step] of loads) {
      const at = body.indexOf(step);
      expect(at, name).toBeGreaterThan(body.indexOf("run: npm ci"));
      expect(body.indexOf("run: npm ci"), name).toBeGreaterThan(-1);
      for (const use of ["ram-tmp.sh", "ci-run.sh", "npm test", "npm run test:", "red-on-base.ts --prove"]) {
        if (body.includes(use)) expect(at, `${name} ${use}`).toBeLessThan(body.indexOf(use));
      }
    }
  });

  it("checks the proof graph and timing publication in the inline jobs", () => {
    for (const workflow of [staging, production]) {
      if (workflow !== staging) expect(job(workflow, "unit")).toContain("needs: [changes, lint, static, privacy, ubuntu, integration, architecture, macos, coverage, unit-proofs, perf, smoke]");
      expect(workflow === staging ? workflow.split("\njobs:\n")[1] : workflow).not.toContain("group: ci-runners");
      expect(job(workflow, "changes")).toContain("scripts/test/ci-plan.ts', 'plan'");
      expect(job(workflow, "unit")).toContain("!cancelled()");
      expect(job(workflow, "unit")).not.toContain("train");
      expect(workflow).not.toMatch(/^ {2}timings:$/mu);
      expect(job(workflow, "unit")).toContain('scripts/test/ci-plan.ts proofs "$PLAN" "$RESULTS"');
      expect(job(workflow, "unit")).toContain("scripts/test/ci-files.ts durations");
      expect(job(workflow, "unit")).toContain("name: ci-timings");
      expect(job(workflow, "unit")).toContain('scripts/test/ci-plan.ts verify "$PLAN" "$RESULTS"');
      expect(job(workflow, "unit").match(/actions\/checkout@v7/gu)).toHaveLength(1);
      expect(job(workflow, "unit").match(/run: npm ci/gu)).toHaveLength(1);
    }
    expect(job(development, "development")).not.toMatch(/^ {4}needs:.*\btimings\b/mu);
    expect(job(staging, "staging")).toContain("needs: [names, unit]");
    expect(job(production, "production")).toContain("needs: [unit, dependencies]");
  });

  it("retains native/bootstrap budgets, post-failure groups and exact file membership", () => {
    const body = job(production, "macos");
    expect(body).toContain("timeout-minutes: 30");
    expect(body).toContain("fail-fast: false");
    expect(body).toContain("scripts/test/chromium-preflight.ts");
    expect(body).toContain("if: ${{ !cancelled() }}");
    expect(body).toContain("INTEGRATION: ${{ fromJSON(needs.changes.outputs.plan).integration }}");
    expect(body).toContain("UNIT: ${{ fromJSON(needs.changes.outputs.plan).unit }}");
    const steps = body.split(/\n {6}- /u).filter(step => step.includes("scripts/test/ci-run.sh") && !step.includes("ubuntu"));
    expect(steps).toHaveLength(4);
    for (const step of steps) expect(step).toContain("!cancelled()");
    expect(steps.map(step => step.match(/scripts\/test\/ci-run\.sh (\S+ \S+) "\$SLICE"/u)?.[1]))
      .toEqual(["integration serial", "integration storage", "unit native", "integration native"]);
    expect(steps[1]).toContain('integration storage "$SLICE" --maxWorkers=1 --no-file-parallelism');
    const native = planFor("release").macos.include.filter(row => row.suite === "native");
    const all = [...new Set([...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES])];
    for (const project of ["unit", "integration"] as const) {
      const pinned = all.filter(file => file.endsWith(".integration.test.ts") === (project === "integration"));
      const listed = [`tests/portable${project === "integration" ? ".integration" : ""}.test.ts`, ...pinned];
      expect(selectCiFiles(listed, project, "ubuntu", { job: 1, jobs: 1, durations: {} })).toEqual([listed[0], ...pinned.filter(file => LINUX_NATIVE_FILES.includes(file))].sort());
      const [storage, ...otherGroups] = (["storage", "native", "serial"] as const).map(group => native.flatMap(({ shard, shards }) =>
        selectCiFiles(listed, project, group, { job: shard, jobs: shards, durations: {} })));
      expect([storage, ...otherGroups].flat().sort()).toEqual(pinned.sort());
      if (project === "integration") expect(storage).toEqual(expect.arrayContaining(["copy-signin", "seed-copy"]
        .map(name => `tests/scripts/profiles/${name}.integration.test.ts`)));
    }
  });

  it.each(["portable", "release"] as const)("executes the actual final unit shell and rejects incomplete %s pipelines", workflow => {
    const source = workflow === "release" ? production : staging;
    const plan = planFor(workflow);
    const positive = workflow === "portable" ? portableResults : releaseResults;
    expect(summary(source, "unit", plan, { outcomes: positive })).toBe("success");
    for (const result of ["failure", "cancelled"]) {
      expect(summary(source, "unit", plan, { outcomes: { ...positive, ubuntu: { result } } })).toBe("failure");
    }
    expect(summary(source, "unit", plan, { outcomes: { ...positive, static: { result: "failure" } } })).toBe("failure");
    expect(summary(source, "unit", plan, { outcomes: { ...positive, changes: { result: "failure" } } })).toBe("failure");
  });

  it.each(["portable", "release"] as const)("uploads ci-timings only after every %s proof passes", workflow => {
    const source = workflow === "release" ? production : staging;
    const plan = planFor(workflow);
    const positive = workflow === "portable" ? portableResults : releaseResults;
    expect(publication(source, plan, positive)).toBe("upload=true\n");
    expect(publication(source, plan, { ...positive, static: { result: "failure" } })).toBe("upload=false\n");
    expect(publication(source, plan, { ...positive, static: { result: "cancelled" } })).toBe("upload=false\n");
    expect(uploadGate(source, "true", true)).toBe(true);
    expect(uploadGate(source, "false", true)).toBe(false);
    expect(uploadGate(source, "true", false)).toBe(false);
    const omitted = planFor(workflow, { filters: { ...filters, shared: "false" } });
    const quiet = { ...releaseResults, ubuntu: { result: "skipped" }, macos: { result: "skipped" } };
    expect(publication(source, omitted, quiet)).toBe("upload=false\n");
  });

  it("requires selected native work through the inline release proof and production gate", () => {
    const plan = planFor("release");
    expect(summary(production, "integration", plan, { outcomes: releaseResults })).toBe("success");
    for (const platform of ["macos"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(summary(production, "integration", plan, { outcomes: { ...releaseResults, [platform]: { result } } })).toBe("failure");
      }
    }
    const omitted = planFor("release", { filters: { ...filters, shared: "false" } });
    const outcomes = { ...releaseResults, ubuntu: { result: "skipped" }, macos: { result: "skipped" } };
    expect(summary(production, "unit", omitted, { outcomes })).toBe("success");
    expect(summary(production, "production", omitted, { outcomes: { unit: { result: "success" }, dependencies: { result: "success" } } })).toBe("success");
  });
});

describe("shared timing discovery adapters", () => {
  const stagingWorkflow = { id: 1, path: ".github/workflows/staging.yml" };
  const archiveQuery = { owner: "owner", repo: "relay", name: "ci-timings", per_page: 1 };

  it("uses committed timings without discovering workflows when the archive is confirmed empty", async () => {
    const listArtifactsForRepo = vi.fn().mockResolvedValue({ data: { total_count: 0, artifacts: [] } });
    const listWorkflows = vi.fn();
    const info = vi.fn();
    expect(await discoverTimings([stagingWorkflow], false, "", { listArtifactsForRepo, listWorkflows, info }))
      .toEqual({ queried: [], artifacts: [], output: {} });
    expect(listArtifactsForRepo).toHaveBeenCalledExactlyOnceWith(archiveQuery);
    expect(listWorkflows).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("using committed file timings."));
  });

  it.each([
    { response: { total_count: 1, artifacts: [{ name: "ci-timings" }] }, label: "nonempty archive" },
    { response: { total_count: 0, artifacts: [{ name: "ci-timings" }] }, label: "inconsistent archive" },
    { response: { total_count: 0 }, label: "missing artifact list" },
    { response: { artifacts: [] }, label: "missing total" },
    { response: null, label: "failed archive request" },
  ])("uses the trusted run lookup after a $label", async ({ response }) => {
    const listArtifactsForRepo = response === null ? vi.fn().mockRejectedValue(new Error("API failed"))
      : vi.fn().mockResolvedValue({ data: response });
    const listWorkflows = vi.fn();
    expect(await discoverTimings([stagingWorkflow], false, "", { listArtifactsForRepo, listWorkflows }))
      .toEqual({ queried: [1], artifacts: [10], output: { run: "10" } });
    expect(listArtifactsForRepo).toHaveBeenCalledExactlyOnceWith(archiveQuery);
    expect(listWorkflows).toHaveBeenCalledTimes(1);
    expect(listArtifactsForRepo).toHaveBeenCalledBefore(listWorkflows);
  });

  it("uses one policy and handles an unregistered new release workflow without a 404 query", async () => {
    expect(await discoverTimings([stagingWorkflow])).toEqual({ queried: [1], artifacts: [10], output: { run: "10" } });
    expect(await discoverTimings([stagingWorkflow, { id: 2, path: ".github/workflows/production.yml" }]))
      .toEqual({ queried: [1, 2], artifacts: [30, 20], output: { run: "20" } });
  });

  it("uses committed timings for absent reports and rejects invalid timing policy inputs", async () => {
    expect(await discoverTimings([])).toEqual({ queried: [], artifacts: [], output: {} });
    expect(await discoverTimings([stagingWorkflow], true)).toEqual({ queried: [1], artifacts: [], output: {} });
    await expect(discoverTimings([{ ...stagingWorkflow, id: 0 }])).rejects.toThrow(/too_small/u);
  });

  it.each(["workflows", "runs", "artifacts"])("uses committed timings when the %s request fails", async failAt => {
    const warning = vi.fn();
    expect((await discoverTimings([stagingWorkflow], false, failAt, warning)).output).toEqual({});
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("using committed file timings."));
    warning.mockClear();
    const listArtifactsForRepo = vi.fn().mockRejectedValue(new Error("Archive API failed"));
    expect((await discoverTimings([stagingWorkflow], false, failAt, { warning, listArtifactsForRepo })).output).toEqual({});
    expect(listArtifactsForRepo).toHaveBeenCalledExactlyOnceWith(archiveQuery);
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("using committed file timings."));
  });
});
