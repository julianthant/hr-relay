import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { matchesGlob } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { hasTimingArtifact, registeredTimingWorkflows, timingRunIds } from "../../../scripts/test/ci-plan.js";
import { LINUX_NATIVE_FILES, NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES, selectCiFiles } from "../../../scripts/test/ci-files.js";
import { dialogsShareShape } from "../../support/helpers/dashboard/smoke/state-rules.js";
import {
  expression, filters, githubScript, job, jobNames, planFor, portableResults,
  publication, releaseResults, selectUsingAdapter, summary, uploadGate, workflowSources,
} from "../../support/helpers/scripts/workflow-steps.js";

const { development, full, pr, staging, production, checks } = workflowSources;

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
    const filter = job(checks, "changes").match(/^ {12}smoke:\n((?: {14}- '[^'\n]+'\n)+)/mu)?.[1];
    assert.ok(filter);
    expect(job(checks, "changes")).toContain("predicate-quantifier: every");
    const patterns = [...filter.matchAll(/- '([^']+)'/gu)].map(([, pattern]) => pattern);
    const matches = (file: string) => patterns.every(pattern => pattern.startsWith("!")
      ? !matchesGlob(file, pattern.slice(1)) : matchesGlob(file, pattern));
    for (const file of ["tests/smoke/dashboard.smoke.ts", "tests/smoke/dashboard-states.gallery.ts", "tests/smoke/gallery/index.html",
      "playwright.smoke.config.ts", ".github/workflows/checks.yml", "tests/support/helpers/dashboard/smoke/stories/catalogue.ts",
      "tests/support/helpers/dashboard/served-fixtures/seeded-bff.ts", "tests/support/fixtures/dashboard/fixture-day.ts",
      "tests/support/fixtures/operator-command-fixtures.ts", "tests/support/helpers/synthetic-storage-admission.ts",
      "tsconfig.json", ".node-version", "scripts/build/windows-observer-policy.ts", "vite.dashboard.config.ts", "src/dashboard/index.html",
      "tests/support/helpers/credential-keychain-fake.ts"]) {
      expect(matches(file), file).toBe(true);
    }
    for (const file of ["README.md", "tests/smoke/README.md", "tests/scripts/test/ci-plan.test.ts"]) {
      expect(matches(file), file).toBe(false);
    }

    const body = job(checks, "smoke");
    const changes = job(checks, "changes");
    expect(changes).toContain("smoke-matrix: ${{ steps.smoke-matrix.outputs.matrix }}");
    expect(changes).toContain("python3 tests/support/helpers/dashboard/smoke/smoke-lanes.py matrix");
    expect(body).toContain("matrix: ${{ fromJSON(needs.changes.outputs.smoke-matrix) }}");
    expect(body).toContain("SLOTS: ${{ strategy.job-total }}");
    expect(body).toContain('run: npm run test:smoke -- --test-list "$RUNNER_TEMP/smoke-tests.txt"');
    expect(body).toContain("-f tests/support/helpers/dashboard/smoke/verify-shard.jq");
    const condition = body.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    for (const [file, expected] of [
      ["src/backend/runtime/workers/worker-ipc-router.ts", false],
      ["src/dashboard/index.html", true],
      ["tests/support/helpers/dashboard/smoke/smoke-fixtures.ts", true],
      ["src/backend/transports/http/routes/shell.ts", true],
    ] as const) {
      const plan = selectUsingAdapter("fast", "push", { head: taskBranch }, { ...filters, smoke: String(matches(file)) });
      expect(plan.smoke, file).toBe(expected);
      expect(expression(condition, { changes: { outputs: { plan: JSON.stringify(plan) } } }, {}, "fast"), file).toBe(expected);
    }
  });
});

describe("separate event and admitted proof workflows", () => {
  it("pins every setup-node step to the Node 26 version file", () => {
    expect(readFileSync(new URL("../../../.node-version", import.meta.url), "utf8")).toBe("26\n");
    for (const name of readdirSync(new URL("../../../.github/workflows/", import.meta.url))) {
      if (!name.endsWith(".yml")) continue;
      const body = readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), "utf8");
      expectNodeVersionPins(body, name);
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

  it("runs codeql on hotfix pull requests and main pushes, dependencies on main pull requests, and both in the full run", () => {
    const codeql = job(production, "codeql").match(/^ {4}if: \$\{\{ (.+) \}\}$/mu)?.[1];
    assert.ok(codeql);
    const runsCodeql = (event_name: string, head_ref: string) => runInNewContext(codeql, { github: { event_name, head_ref },
      startsWith: (value: string, prefix: string) => value.startsWith(prefix) }) as boolean;
    expect(runsCodeql("pull_request", "hotfix/x-y")).toBe(true);
    expect(runsCodeql("push", "")).toBe(true);
    expect(runsCodeql("pull_request", "staging")).toBe(false);
    expect(runsCodeql("workflow_dispatch", "")).toBe(false);
    for (const workflow of [production, full]) {
      expect(job(workflow, "codeql")).toContain("security-events: write");
      expect(job(workflow, "codeql")).toContain("github/codeql-action/init@v4");
      expect(job(workflow, "codeql")).toContain("github/codeql-action/analyze@v4");
      expect(job(workflow, "dependencies")).toContain("run: npm audit --omit=dev --audit-level=high");
    }
    expect(job(production, "dependencies")).toContain("if: ${{ github.event_name == 'pull_request' }}");
    expect(job(production, "checks")).toContain("if: ${{ github.event_name != 'push' }}");
    expect(job(production, "production")).toContain("github.event_name != 'push'");
    expect(staging).not.toMatch(/codeql|npm audit/u);
  });

  it("executes each entry's actual shared selection adapter", () => {
    expect(selectUsingAdapter("portable", "pull_request", { base: "staging", head: "development" }, filters)).toEqual(planFor("portable"));
    expect(selectUsingAdapter("portable", "pull_request", { base: "main", head: "staging" }, filters)).toEqual(planFor("portable"));
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "staging" }, filters).fullRelease).toBe(false);
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "fix/other" }, filters).fullRelease).toBe(false);
    expect(selectUsingAdapter("full", "push", { head: "staging" }, {})).toMatchObject({ workflow: "full", fullRelease: true, perf: true, smoke: true, testJobs: 40 });
    expect(selectUsingAdapter("full", "workflow_dispatch", { head: "staging" }, {})).toMatchObject({ workflow: "full", fullRelease: true, testJobs: 40 });
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "hotfix/x" }, filters)).toEqual(planFor("release", { head: "hotfix/x" }));
    expect(planFor("release", { head: "hotfix/x" }).fullRelease).toBe(true);
    expect(selectUsingAdapter("release", "workflow_dispatch", {}, {})).toMatchObject({ perf: false, smoke: false });
    expect(selectUsingAdapter("release", "workflow_dispatch", {}, {}).testJobs).toBe(40);
    expect(selectUsingAdapter("release", "pull_request", { base: "main", head: "staging" }, { ...filters, shared: "false" }).testJobs).toBe(0);
    expect(() => selectUsingAdapter("portable", "pull_request", { base: "staging", head: "development" }, {})).toThrow();
  });

  it("uses small runners for selection, metadata, and workflow results", () => {
    for (const [workflow, name] of [
      [checks, "changes"], [development, "development"], [pr, "metadata"], [pr, "non-task-result"], [full, "full"],
      [staging, "staging"], [production, "production"],
    ]) expect(job(workflow, name)).toContain("runs-on: ubuntu-slim");
  });

  it.each(["perf", "smoke"])("runs %s separately on Ubuntu with the integration-shard setup", name => {
    const body = job(checks, name);
    expect(body).toContain(`name: ${name}`);
    expect(body).toContain("runs-on: ubuntu-latest");
    expect(body).toContain("needs: changes");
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

  it("collects coverage on existing Full shards and merges it without a second test pass", () => {
    const directory = new URL("../../../.github/workflows/", import.meta.url);
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (!file.isFile() || !/\.ya?ml$/u.test(file.name)) continue;
      const workflow = readFileSync(new URL(file.name, directory), "utf8");
      expect(workflow).not.toContain("test:coverage");
      if (file.name !== "checks.yml") expect(workflow).not.toContain("--coverage");
    }
    const coverage = job(checks, "coverage");
    const condition = coverage.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    for (const kind of ["fast", "portable", "release", "full"]) {
      expect(expression(condition, {}, {}, kind)).toBe(kind === "full");
      for (const shard of ["ubuntu", "macos"]) {
        const body = job(checks, shard);
        const flags = body.match(/^ {6}COVERAGE_FLAGS: (.+)$/mu)?.[1];
        assert.ok(flags);
        expect(expression(flags, {}, {}, kind)).toBe(kind === "full"
          ? "--coverage --no-coverage.thresholds --coverage.reporter=json" : "");
        expect(body).toContain("coverage-final.json");
        expect(body).toContain("if: inputs.kind == 'full'");
      }
    }
    expect(coverage).toContain("needs: [changes, ubuntu, macos]");
    expect(coverage).toContain("pattern: coverage-*");
    expect(coverage).toContain('scripts/ci/full-coverage.ts "$RUNNER_TEMP/full-coverage" "$PLAN"');
    expect(coverage).not.toContain("npm run test:");
    expect(checks).toContain("value: ${{ jobs.coverage.result }}");
    expect(jobNames(checks)).not.toContain("release-batch");
  });

  it.each(["portable", "release"] as const)("requires perf and smoke through the shipped %s gate and publication shell", workflow => {
    const positive = workflow === "portable" ? portableResults : releaseResults;
    const plan = planFor(workflow);
    for (const name of ["perf", "smoke"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        const outcomes = { ...positive, [name]: { result } };
        expect(summary(checks, "unit", plan, { outcomes })).toBe("failure");
        expect(publication(checks, plan, outcomes)).toBe("upload=false\n");
      }
      const missing: Record<string, { result: string }> = { ...positive };
      delete missing[name];
      expect(summary(checks, "unit", plan, { outcomes: missing })).toBe("failure");
    }
    const draft = planFor(workflow, { draft: true });
    const skipped = { ...positive, perf: { result: "skipped" }, smoke: { result: "skipped" } };
    expect(summary(checks, "unit", draft, { outcomes: skipped })).toBe("success");
    for (const name of ["perf", "smoke"]) {
      expect(summary(checks, "unit", draft, { outcomes: { ...skipped, [name]: { result: "success" } } })).toBe("failure");
    }
  });

  it("retains explicit budgets and complete inner/outer fences without nested admission", () => {
    for (const workflow of [checks]) {
      expect(workflow).not.toContain("group: ci-runners");
      expect(workflow).toContain('RELAY_TEST_RAM_MB: "2048"');
      expect(workflow).toContain('RELAY_TEST_TIME_SCALE: "2.5"');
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
    expect(job(checks, "unit")).toContain("needs: [changes, lint, static, privacy, ubuntu, integration, architecture, macos, coverage, unit-proofs, perf, smoke]");
    expect(job(checks, "unit")).not.toMatch(/^ {4}needs:.*\btimings\b/mu);
    expect(job(staging, "staging")).toContain("needs: [names, checks, full-proof]");
    expect(job(production, "production")).toContain("needs: [checks, codeql, dependencies, full-proof]");
  });

  it("retains native/bootstrap budgets, post-failure groups and exact file membership", () => {
    const body = job(checks, "macos");
    expect(body).toContain("timeout-minutes: 30");
    expect(body).toContain("fail-fast: false");
    expect(body).toContain("scripts/test/chromium-preflight.ts");
    const steps = body.split(/\n {6}- /u).filter(step => step.includes("scripts/test/ci-run.sh"));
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
      expect(selectCiFiles(listed, project, "ubuntu", 1, 1, {})).toEqual([listed[0], ...pinned.filter(file => LINUX_NATIVE_FILES.includes(file))].sort());
      const [storage, ...otherGroups] = (["storage", "native", "serial"] as const).map(group => native.flatMap(({ shard, shards }) =>
        selectCiFiles(listed, project, group, shard, shards, {})));
      expect([storage, ...otherGroups].flat().sort()).toEqual(pinned.sort());
      if (project === "integration") expect(storage).toEqual(expect.arrayContaining(["copy-signin", "seed-copy"]
        .map(name => `tests/scripts/profiles/${name}.integration.test.ts`)));
    }
  });

  it.each(["portable", "release"] as const)("executes the actual final unit shell and rejects incomplete %s pipelines", workflow => {
    const source = checks;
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
    const source = checks;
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

  it("requires both selected native groups and preserves legitimate work omissions", () => {
    const plan = planFor("release");
    expect(summary(checks, "integration", plan, { outcomes: releaseResults })).toBe("success");
    for (const platform of ["macos"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(summary(checks, "integration", plan, { outcomes: { ...releaseResults, [platform]: { result } } })).toBe("failure");
      }
    }
    const omitted = planFor("release", { filters: { ...filters, shared: "false" } });
    const outcomes = { ...releaseResults, ubuntu: { result: "skipped" }, macos: { result: "skipped" } };
    expect(summary(checks, "unit", omitted, { outcomes })).toBe("success");
    expect(summary(production, "production", omitted, { outcomes: { checks: { result: "success" }, codeql: { result: "skipped" }, dependencies: { result: "success" }, "full-proof": { result: "success" } } })).toBe("success");
  });
});

async function discoverTimings(workflows: { id: number; path: string }[], emptyHistory = false, failAt = "", warning = vi.fn()) {
  const queried: number[] = [];
  const artifacts: number[] = [];
  const output: Record<string, string> = {};
  const policies: Record<string, (input: unknown) => unknown> = {
    workflows: registeredTimingWorkflows, history: timingRunIds, artifact: hasTimingArtifact,
  };
  await runInNewContext(`(async () => {${githubScript("timings")}\n})()`, {
    require: () => ({ execFileSync: (_node: string, args: string[]) => {
      const policy = policies[args[3] ?? ""];
      assert.ok(policy);
      return JSON.stringify(policy(JSON.parse(args[4] ?? "")));
    } }),
    context: { repo: { owner: "owner", repo: "relay" }, runId: 99 },
    github: {
      paginate: async (operation: string, args: { run_id?: number }) => {
        if (failAt === operation) throw new Error(`API ${operation} failed`);
        if (operation === "workflows") return workflows;
        assert.equal(operation, "artifacts");
        assert.ok(args.run_id);
        artifacts.push(args.run_id);
        return [{ name: "ci-timings", expired: args.run_id === 30 }];
      },
      rest: { actions: { listRepoWorkflows: "workflows", listWorkflowRunArtifacts: "artifacts",
        listWorkflowRuns: async ({ workflow_id }: { workflow_id: number }) => {
          if (failAt === "runs") throw new Error("API runs failed");
          queried.push(workflow_id);
          assert.ok(workflows.some(row => row.id === workflow_id), "Must not query an unregistered workflow");
          return { data: { workflow_runs: emptyHistory ? [] : workflow_id === 1
            ? [{ id: 10, created_at: "2026-11-01T00:00:00Z", conclusion: "success" }]
            : [{ id: 30, created_at: "2026-11-03T00:00:00Z", conclusion: "success" },
              { id: 20, created_at: "2026-11-02T00:00:00Z", conclusion: "success" },
              { id: 99, created_at: "2026-11-04T00:00:00Z", conclusion: "success" }] } };
        } } },
    },
    core: { info: () => undefined, warning, setOutput: (key: string, value: string) => { output[key] = value; } },
  });
  return { queried, artifacts, output };
}

describe("shared timing discovery adapters", () => {
  const stagingWorkflow = { id: 1, path: ".github/workflows/staging.yml" };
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
  });
});
