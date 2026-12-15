import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { metadataHistory } from "../ci/names-check-metadata.js";
import {
  expression, filters, job, jobNames, load, planFor, portableResults, selectUsingAdapter, summary, workflowSources,
} from "../../support/helpers/scripts/workflow-steps.js";
const { development, pr, staging, production, checks } = workflowSources;
const taskBranch = "task/ci/demo";

describe("development task push", () => {
  it("passes the pinned development revision to shared checks and reports one required result on the pushed head", () => {
    expect(development.split("\npermissions:\n")[0]).toContain("on:\n  push:\n    branches: ['task/**']\n");
    expect(development).not.toMatch(/pull_request:|schedule:|workflow_dispatch:|ci-runners/u);
    expect(jobNames(development)).toEqual(["checks", "docs", "package-paths", "mac-package", "mac-update-pair", "windows", "development"]);
    const call = job(development, "checks");
    expect(call).toContain("uses: ./.github/workflows/checks.yml");
    expect(call).toContain("kind: fast");
    expect(call.match(/^ {4}(?:if|needs):.*$/gmu)).toEqual(["    needs: package-paths"]);
    expect(call).toContain("development: ${{ needs.package-paths.outputs.development }}");
    const gate = job(development, "development");
    expect(gate).toContain("name: ${{ startsWith(github.ref_name, 'task/') && 'development' || 'Task branch gate' }}");
    expect(gate).toContain("needs: [checks, docs, package-paths, mac-package, mac-update-pair, windows]");
    expect(gate).toContain("if: ${{ !cancelled() && startsWith(github.ref_name, 'task/') }}");
    expect(gate).toContain('scripts/test/ci-plan.ts verify "$PLAN" "$RESULTS"');
    expect(job(checks, "changes")).not.toContain("names:check");
  });

  it("scopes cancellation to newer pushes to the same task branch", () => {
    const header = development.split("\njobs:\n")[0];
    expect(header).toContain("group: ci-${{ github.workflow }}-${{ github.ref }}");
    expect(header).toContain("cancel-in-progress: true");
  });

  it("selects task-branch push shards like a pull request, refuses other pushes", () => {
    expect(selectUsingAdapter("fast", "push", { head: "task/ci/push" }, filters))
      .toEqual(selectUsingAdapter("fast", "pull_request", { base: "development", head: "task/ci/test" }, filters));
    expect(() => selectUsingAdapter("fast", "push", { head: "fix/ci" }, filters)).toThrow("Push CI runs only fast checks on task branches.");
    const affected = { core: true, shardCount: 9, shards: [["tests/a.integration.test.ts"], ["tests/b.integration.test.ts"]] };
    expect(selectUsingAdapter("fast", "push", { head: "task/ci/push", affected }, filters).ubuntu.include.slice(5))
      .toEqual(affected.shards.map((files, i) => ({ suite: "integration", shard: i + 1, shards: 2, files })));
    const select = job(checks, "changes").split("id: affected")[1]?.split("\n      - ")[0] ?? "";
    expect(select).toContain("if: inputs.kind == 'fast'");
    expect(select).toContain("base=$(git merge-base origin/development HEAD)");
    expect(select).not.toContain("--all");
    expect(select).toContain('scripts/test/affected-tests.ts "$base" HEAD');
    expect(job(checks, "changes")).toContain("fetch-depth: ${{ inputs.kind != 'fast' && 1 || 0 }}");
  });

  it("runs affected shards by their file lists and other shards through ci-run", () => {
    const ubuntu = job(checks, "ubuntu");
    const steps = ubuntu.split(/\n {6}- /u);
    const tests = steps.find(step => step.startsWith("name: Tests"));
    const affected = steps.find(step => step.startsWith("name: Affected integration tests"));
    expect(tests).toContain("if: runner.os == 'Linux' && env.FILES == 'null'");
    expect(affected).toContain("if: runner.os == 'Linux' && env.FILES != 'null'");
    const shard = steps.find(step => step.startsWith("uses: ./.github/actions/test-shard"));
    expect(shard).toContain("FILES: ${{ toJSON(matrix.files) }}");
    expect(affected).toContain("for (const file of JSON.parse(process.env.FILES)) console.log(file)");
    expect(affected).toContain('npm run test:integration -- "${files[@]}" --reporter=verbose --maxWorkers=3');
  });

  it.each([
    { draft: false, markdown: false, count: 10 },
    { draft: true, markdown: false, count: 7 },
    { draft: false, markdown: true, count: 5 },
  ])("starts $count runner jobs for draft=$draft markdown=$markdown and no affected tests", ({ draft, markdown, count }) => {
    const plan = selectUsingAdapter("fast", "pull_request", { base: "development", head: "task/ci/test", draft }, { ...filters, shared: markdown ? "false" : "true" });
    const needs = { changes: { result: "success", outputs: { plan: JSON.stringify(plan) } } };
    const started = jobNames(checks).filter(name => {
      const condition = job(checks, name).match(/^ {4}if: (.+)$/mu)?.[1];
      return !condition || expression(condition, needs, {}, "fast");
    });
    expect(started).toEqual(["changes", ...(!draft ? ["lint"] : []), "static", "privacy", ...(!markdown ? ["ubuntu"] : [])]);
    const callerResultRunners = 1;
    const runners = started.reduce((total, name) => total + (name === "ubuntu" ? plan.ubuntu.include.length : 1), callerResultRunners);
    expect(runners).toBe(count);
    expect(plan.ubuntu.include.map(row => row.suite)).toEqual(markdown ? [] : draft
      ? ["unit", "unit", "unit"] : ["unit", "unit", "unit", "architecture", "architecture"]);
    for (const name of ["lint", "static", "privacy", "ubuntu"]) expect(job(checks, name)).toContain("needs: changes");
  });

  it.each([
    { workflow: development, resultJob: "development", needed: "checks" },
    { workflow: pr, resultJob: "non-task-result", needed: "non-task-checks" },
  ])("rejects failed, cancelled, skipped and missing proofs in $resultJob", ({ workflow, resultJob, needed }) => {
    const skipped = { result: "skipped" };
    for (const plan of [planFor("fast"), planFor("fast", { draft: true }),
      selectUsingAdapter("fast", "push", { head: taskBranch }, { ...filters, smoke: "true" })]) {
      const positive = { ...portableResults, "red-on-base": { result: "success" }, lint: plan.lint ? portableResults.lint : skipped,
        integration: skipped, architecture: skipped, macos: skipped, "unit-proofs": skipped,
        unit: skipped, perf: skipped, smoke: plan.smoke ? portableResults.smoke : skipped };
      const run = (result: string, outcomes: Record<string, { result: string }>) => summary(workflow, resultJob, plan, {
        outcomes: { [needed]: { result, outputs: { plan: JSON.stringify(plan), results: JSON.stringify(outcomes) } }, "package-paths": { result: "success", outputs: { changed: "false" } }, "mac-package": skipped, "mac-update-pair": skipped },
        context: { ref_name: taskBranch, event_name: "pull_request", head_ref: "fix/ci-pr", event: { action: "opened" } },
      });
      expect(run("success", positive)).toBe("success");
      for (const result of ["failure", "cancelled"]) {
        expect(run(result, positive)).toBe("failure");
        expect(run("success", { ...positive, ubuntu: { result } })).toBe("failure");
      }
      if (plan.smoke) {
        expect(run("success", { ...positive, smoke: { result: "failure" } })).toBe("failure");
        expect(run("success", { ...positive, smoke: skipped })).toBe("failure");
      }
      expect(run("skipped", positive)).toBe("failure");
      const missing: Record<string, { result: string }> = { ...positive };
      delete missing.static;
      expect(run("success", missing)).toBe("failure");
    }
  });
});

describe("development pull requests", () => {
  it("runs metadata on the requested PR events without polling workflow runs", () => {
    expect(pr.split("\npermissions:\n")[0]).toContain("on:\n  pull_request:\n    branches: [development]\n"
      + "    types: [opened, edited, synchronize, reopened, ready_for_review, labeled, unlabeled]");
    expect(jobNames(pr)).toEqual(["metadata", "non-task-checks", "docs", "non-task-result"]);
    expect(pr.split("\njobs:\n")[0]).not.toContain("concurrency:");
    expect(pr).not.toMatch(/listWorkflowRuns|listJobsForWorkflowRun|setTimeout|\bsleep\b/u);
    const metadata = job(pr, "metadata");
    expect(metadata).toMatch(/^ {4}name: PR metadata$/mu);
    expect(metadata).not.toMatch(/^\s*(?:if|needs):|npm ci|ci-plan\.ts/u);
    expect(metadata).toContain("group: ci-${{ github.workflow }}-${{ github.event.pull_request.number }}-metadata");
    expect(metadata).toContain("cancel-in-progress: false");
    expect(metadata).toContain("PR_BODY: ${{ github.event.pull_request.body }}");
    expect(metadata).toContain('git cat-file -e "$PR_BASE_SHA^{commit}"');
    expect(metadata).toContain('|| git fetch --no-tags --depth=1 origin "$PR_BASE_SHA"');
    expect(metadata).toContain("is not available to fetch");
    expect(metadata.indexOf("git fetch")).toBeLessThan(metadata.indexOf("allowed-workflows.ts"));
  });

  it("keeps metadata-only events from superseding a non-Task fast result", () => {
    const call = job(pr, "non-task-checks");
    const result = job(pr, "non-task-result");
    expect(call).toContain("uses: ./.github/workflows/checks.yml");
    expect(call).toContain("kind: fast");
    expect(call).toContain("group: ci-${{ github.workflow }}-${{ github.event.pull_request.number }}-fast");
    expect(call).toContain("cancel-in-progress: true");
    const condition = call.match(/^ {4}if: (.+)$/mu)?.[1];
    const resultCondition = result.match(/^ {4}if: (.+)$/mu)?.[1];
    const name = result.match(/^ {4}name: (.+)$/mu)?.[1];
    assert.ok(condition);
    assert.ok(resultCondition);
    assert.ok(name);
    expect(result).toContain("needs: [non-task-checks, docs]");
    for (const head_ref of [taskBranch, "fix/ci-other", "chore/ci-other", "dependabot/npm_and_yarn/tool"]) {
      for (const [action, rerun] of [
        ["opened", true], ["synchronize", true], ["reopened", true], ["ready_for_review", true],
        ["edited", false], ["labeled", false], ["unlabeled", false],
      ] as const) {
        const context = { head_ref, event: { action } };
        const fast = rerun && head_ref !== taskBranch;
        expect(expression(condition, {}, context)).toBe(fast);
        expect(expression(resultCondition, {}, context)).toBe(fast);
        expect(expression(name, {}, context)).toBe(fast ? "development" : "Non-task result");
      }
    }
  });

  it.each([
    { head: taskBranch, title: "CI: check metadata", body: "Update the gate.\r\n\r\nCloses #669\r\n", error: "" },
    { head: "fix/ci-other", title: "CI: retain fast proof", body: "", error: "" },
    { head: "chore/ci-other", title: "CI: keep chore metadata", body: "Updated the runners.", error: "" },
    { head: "dependabot/npm_and_yarn/tool", title: "Dependencies: bump tool", body: "Automated dependency update.", error: "" },
    { head: "feature/ci", title: "CI: check metadata", body: "Closes #669", error: "branch name" },
    { head: taskBranch, title: "ci: use conventional title", body: "Closes #669", error: "pull request title" },
    { head: taskBranch, title: "CI: check metadata", body: "", error: "pull request body" },
    { head: taskBranch, title: "CI: check metadata",
      body: "Summary.\n\nCloses #669\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n", error: "" },
    { head: taskBranch, title: "CI: check metadata", body: "This Closes #669", error: "pull request body" },
    { head: "fix/ci-other", title: "fix: conventional title", body: "", error: "pull request title" },
    { head: "chore/ci-other", title: "chore: conventional title", body: "", error: "pull request title" },
    { head: "dependabot/npm_and_yarn/tool", title: "Bump tool", body: "", error: "pull request title" },
  ])("validates the shipped metadata command for $head with error=$error", ({ head, title, body, error }) => {
    const step = job(pr, "metadata").split("\n      - name: Check the development pull request metadata\n")[1];
    const script = step?.match(/^ {8}run: \|\n((?: {10}[^\n]*\n)+)/mu)?.[1];
    assert.ok(script);
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      env: { ...process.env, ...metadataHistory(head), NAMES_BASE: "development", NAMES_HEAD: head, NAMES_TITLE: title, PR_BODY: body }, encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(error ? 1 : 0);
    if (error) expect(result.stderr).toContain(error);
  });
});

describe("separate event and admitted proof workflows", () => {
  it("keeps the workflow allowlist and promotion triggers", () => {
    expect(readdirSync(new URL("../../../.github/workflows/", import.meta.url)).filter(name => /\.ya?ml$/u.test(name)).sort()).toEqual([
      "checks.yml", "codeql.yml", "dependency-audit.yml", "development.yml", "perf.yml", "pr.yml",
      "production.yml", "release.yml", "spike.yml", "staging.yml",
    ]);
    const stagingTrigger = staging.split("\npermissions:\n")[0];
    const productionTrigger = production.split("\npermissions:\n")[0];
    expect(stagingTrigger).toContain("run-name: ${{ github.event.pull_request.title }}\n");
    expect(stagingTrigger).not.toMatch(/\n {2}push:|auto_merge_enabled/u);
    expect(stagingTrigger).toContain("pull_request:\n    branches: [staging]");
    const pullRequestTypes = stagingTrigger.match(/types:\s*\[([^\]]*)\]/u)?.[1] ?? "";
    expect(pullRequestTypes.split(",").map((item) => item.trim())).toEqual(["opened", "edited", "synchronize", "reopened", "ready_for_review", "converted_to_draft"]);
    expect(stagingTrigger).not.toContain("workflow_dispatch:");
    expect(productionTrigger).toContain("run-name: ${{ github.event.pull_request.title || inputs.title }}");
    expect(productionTrigger).toContain("pull_request:\n    branches: [main]");
    expect(productionTrigger).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}title:\n[^\n]*\n {8}required: true/u);
    expect(productionTrigger).not.toContain("push:");
  });
  it("runs portable and release jobs inline in Staging and Production", () => {
    expect(staging).not.toContain("uses: ./.github/workflows/");
    expect(job(staging, "changes")).toContain("workflow: 'portable'");
    expect(production).not.toMatch(/uses: \.\/\.github\/workflows\/|inputs\.kind|task-merge/u);
    expect(job(production, "changes")).toContain('workflow: "release"');
    expect(job(production, "lint")).toContain("run: npm run lint");
    expect(job(production, "static")).toContain("run: npm run typecheck");
    expect(job(production, "privacy")).toContain("run: npm run privacy:check");
    expect(job(production, "unit-proofs")).toContain('ci-plan.ts unit-proof "$PLAN" "$RESULTS"');
    for (const platform of ["ubuntu", "macos"]) {
      expect(job(production, platform)).toContain("matrix: ${{ fromJSON(needs.changes.outputs.plan)." + platform + " }}");
    }
    expect(checks).not.toMatch(/uses: \.\/\.github\/workflows\//u);
    expect(checks).not.toMatch(/windows/iu);
    expect(checks.split("\njobs:\n")[0]).toContain("value: ${{ toJSON(jobs) }}");
    expect(jobNames(staging)).toEqual(["names", ...Object.keys(portableResults), "unit", "staging"]);
    expect(jobNames(production)).toEqual(["changes", "lint", "static", "privacy", "ubuntu", "macos", "coverage", "unit-proofs", "integration", "architecture", "perf", "smoke", "unit", "dependencies", "production"]);
    expect(jobNames(checks)).toEqual(["changes", "lint", "static", "privacy", "red-on-base", "ubuntu", "macos", "coverage", "unit-proofs", "integration", "architecture", "perf", "smoke", "unit"]);
    expect(job(checks, "lint")).toContain("run: npm run lint");
    expect(job(checks, "lint")).toContain("working-directory: fast-duo");
    expect(job(checks, "lint")).toContain("if: ${{ fromJSON(needs.changes.outputs.plan).lint }}");
    expect(job(checks, "static")).toContain("run: npm run typecheck");
    expect(job(checks, "static")).not.toContain("npm run lint");
  });

  it("runs only CodeQL on main pushes and audits dependencies on main pull requests", () => {
    const codeql = load("codeql");
    expect(jobNames(codeql)).toEqual(["codeql"]);
    expect(codeql).toContain("pull_request:\n    branches: [main]");
    expect(codeql).toContain("push:\n    branches: [main]");
    expect(codeql).not.toContain("workflow_dispatch:");
    expect(load("release")).toContain("push:\n    tags: ['v*']");
    expect(development).toContain("push:\n    branches: ['task/**']");
    for (const source of [pr, staging, production, checks]) expect(source).not.toMatch(/^ {2}push:/mu);
    expect(job(codeql, "codeql")).not.toMatch(/^ {4}if:/mu);
    expect(job(codeql, "codeql")).toContain("security-events: write");
    expect(job(codeql, "codeql")).toContain("github/codeql-action/init@v4");
    expect(job(codeql, "codeql")).toContain("github/codeql-action/analyze@v4");
    expect(job(production, "dependencies")).toContain("run: npm audit --omit=dev --audit-level=high");
    expect(job(production, "dependencies")).toContain("if: ${{ github.event_name == 'pull_request' }}");
    expect(job(production, "production")).toContain("needs: [unit, dependencies]");
    expect(staging).not.toMatch(/codeql|npm audit/u);
  });
  const productionOk = { unit: { result: "success" }, dependencies: { result: "success" } };
  it.each([
    { event_name: "pull_request", head_ref: "staging", checks: "success", expected: "success" },
    { event_name: "pull_request", head_ref: "hotfix/x", checks: "success", expected: "success" },
    { event_name: "pull_request", head_ref: "fix/other", checks: "success", expected: "failure" },
    { event_name: "pull_request", head_ref: "hotfix", checks: "success", expected: "failure" },
    { event_name: "workflow_dispatch", head_ref: "", checks: "success", expected: "success" },
    { event_name: "workflow_dispatch", head_ref: "", checks: "failure", expected: "failure" },
    ...["failure", "cancelled", "skipped", ""].map(checks => ({ event_name: "pull_request", head_ref: "staging", checks, expected: "failure" })),
  ])("requires the final unit proof for production ($event_name/$head_ref/$checks)", ({ event_name, head_ref, checks: result, expected }) => {
    expect(summary(production, "production", planFor("release"), { outcomes: { ...productionOk, unit: { result } }, context: { event_name, head_ref } })).toBe(expected);
  });
  it.each([
    { head_ref: "staging", name: "unit" },
    { head_ref: "hotfix/x", name: "unit" },
    { head_ref: "staging", name: "dependencies" },
    { head_ref: "hotfix/x", name: "dependencies" },
  ])("requires $name for a $head_ref pull request", ({ head_ref, name }) => {
    const context = { event_name: "pull_request", head_ref };
    expect(summary(production, "production", planFor("release"), { outcomes: productionOk, context })).toBe("success");
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(summary(production, "production", planFor("release"), { outcomes: { ...productionOk, [name]: { result } }, context })).toBe("failure");
    }
  });
  it("accepts a manual run with a successful proof and skipped audit", () => {
    const outcomes = { unit: { result: "success" }, dependencies: { result: "skipped" } };
    expect(summary(production, "production", planFor("release"), { outcomes, context: { event_name: "workflow_dispatch", head_ref: "" } })).toBe("success");
  });
  it.each(["failure", "cancelled", "skipped"])("rejects a %s required staging result", result => {
    const plan = planFor("portable");
    expect(job(staging, "staging")).toContain("needs: [names, unit]");
    const ok = { names: { result: "success" }, unit: { result: "success" } };
    expect(summary(staging, "staging", plan, { outcomes: ok })).toBe("success");
    expect(summary(staging, "staging", plan, { outcomes: { ...ok, unit: { result } } })).toBe("failure");
    expect(summary(staging, "staging", plan, { outcomes: { ...ok, names: { result } } })).toBe("failure");
  });
});

describe("complete FIFO pipelines", () => {
  it("queues Staging from names through timing publication and the gate", () => {
    const [header, jobs] = staging.split("\njobs:\n");
    expect(header).toContain("concurrency:\n  group: ci-runners\n  queue: max\n  cancel-in-progress: false");
    expect(jobs).not.toContain("concurrency:");
    expect(job(staging, "changes")).toContain("needs: names");
    expect(job(staging, "unit")).toContain(`needs: [${Object.keys(portableResults).join(", ")}]`);
    expect(job(staging, "ubuntu")).toContain("matrix: ${{ fromJSON(needs.changes.outputs.plan).ubuntu }}");
    expect(job(staging, "static")).toContain("scripts/ci/allowed-workflows.ts");
    expect(job(staging, "static")).toContain("run: npm run typecheck");
    expect(job(staging, "lint")).toContain("run: npm run lint");
    expect(job(staging, "privacy")).toContain("run: npm run privacy:check");
  });

  it.each(["codeql"])("supersedes the same PR while separating other keys in %s", file => {
    const header = load(file).split("\njobs:\n")[0];
    const group = header.match(/^ {2}group: (.+)$/mu)?.[1];
    assert.ok(group);
    const name = "CodeQL";
    const key = (number: number | undefined, ref: string, action = "synchronize") => group.replace(/\$\{\{(.*?)\}\}/gu, (_, code: string) => String(runInNewContext(code, {
      github: { workflow: name, event: { action, pull_request: { number } }, ref },
    })));
    expect(key(90, "refs/pull/90/merge")).toBe(key(90, "refs/heads/updated-source"));
    expect(key(90, "refs/pull/90/merge")).toBe(`ci-${name}-90`);
    expect(key(90, "refs/pull/90/merge")).not.toBe(key(91, "refs/pull/91/merge"));
    expect(key(undefined, "refs/heads/main", "")).toBe("ci-CodeQL-refs/heads/main");
    expect(key(undefined, "refs/heads/main", "")).not.toBe(key(undefined, "refs/heads/other", ""));
    const cancel = header.match(/^ {2}cancel-in-progress: (.+)$/mu)?.[1];
    assert.ok(cancel);
    const cancels = (event_name: string, action: string): unknown => runInNewContext(cancel.replace(/^\$\{\{\s*|\s*\}\}$/gu, ""), { github: { event_name, event: { action } } });
    expect(cancels("pull_request", "synchronize")).toBe(true);
  });
  it.each([staging, production])("queues the complete staging call or inline production graph through its final proof", source => {
    const admitted = source.split("\njobs:\n")[0];
    expect(admitted).toContain(source === staging ? "group: ci-runners" : "group: release-runners");
    if (source === production) expect(admitted).not.toContain("group: ci-runners");
    expect(admitted).toContain("queue: max");
    expect(admitted).toContain("cancel-in-progress: false");
    const covered = jobNames(source);
    for (const name of ["changes", "static", "privacy", "ubuntu", "integration", "architecture", "unit"]) expect(covered).toContain(name);
    expect(covered).not.toContain("timings");
    expect(covered).not.toContain("train");
    const closure = (name: string, ancestors: string[] = []): string[] => {
      expect(ancestors).not.toContain(name);
      const dependencies = job(source, name).match(/^ {4}needs: \[(.+)\]$/mu)?.[1]?.split(", ") ?? [];
      return [name, ...dependencies.flatMap(dependency => closure(dependency, [...ancestors, name]))];
    };
    const gate = source === staging ? "staging" : "production";
    expect([...new Set(closure(gate))].sort()).toEqual(covered.sort());
    expect(source.split("\njobs:\n")[1]).not.toContain("concurrency:");
    for (const name of source === staging ? ["perf", "smoke"] : ["macos", "unit-proofs", "perf", "smoke"]) expect(covered).toContain(name);
  });
});
describe("cancelled admitted source work", () => {
  it.each(["staging", "production"])("stops inner checkout work while the %s gate rejects cancellation", name => {
    const entry = name === "staging" ? staging : production;
    const inner = job(entry, "unit");
    const outer = job(entry, name);
    const condition = (body: string, cancelled: boolean) => {
      const code = body.match(/^ {4}if: \$\{\{ (.+) \}\}$/mu)?.[1];
      assert.ok(code);
      return Boolean(runInNewContext(code, { cancelled: () => cancelled, always: () => true, inputs: { kind: name === "staging" ? "portable" : "release" }, github: { event_name: "pull_request", event: { action: "synchronize" } } }));
    };
    expect(inner).toContain("uses: actions/checkout@v7");
    expect(inner).toContain("run: npm ci");
    expect(outer).not.toContain("actions/checkout");
    expect(outer).not.toContain("npm ci");
    expect(condition(inner, false)).toBe(true);
    expect(condition(inner, true)).toBe(false);
    expect(condition(outer, true)).toBe(true);
  });
});

describe("local CI actions", () => {
  it.each([
    ["checks", "setup-node", "changes lint static privacy red-on-base ubuntu macos coverage unit-proofs perf smoke unit"],
    ["production", "setup-node", "changes lint static privacy ubuntu macos coverage unit-proofs perf smoke unit"],
    ["production", "browser-environment", "ubuntu macos perf smoke"],
    ["production", "test-shard", "ubuntu macos"],
    ["development", "setup-node", "docs mac-package mac-update-pair windows development"],
    ["pr", "setup-node", "docs non-task-result"],
    ["release", "setup-node", "package"],
    ["staging", "setup-node", "changes lint static privacy ubuntu perf smoke unit"],
    ["staging", "browser-environment", "ubuntu perf smoke"],
    ["staging", "test-shard", "ubuntu"],
    ["checks", "browser-environment", "ubuntu macos perf smoke"],
    ["checks", "test-shard", "ubuntu macos"],
  ])("uses %s jobs for %s", (workflow, action, jobs) => {
    const source = load(workflow);
    const callers = jobNames(source).filter(name => {
      const body = job(source, name, false);
      if (!body.includes(`uses: ./.github/actions/${action}`)) return false;
      if (body.includes("sparse-checkout:")) expect(body).toMatch(/sparse-checkout: \|\n(?: {12}[^\n]+\n)* {12}\.github\/actions\n/u);
      return true;
    });
    expect(callers).toEqual(jobs.split(" "));
  });

  it("keeps scheduling and permissions in the workflows", () => {
    const root = new URL("../../../.github/actions/", import.meta.url);
    for (const name of ["setup-node", "browser-environment", "test-shard"]) {
      const action = readFileSync(new URL(`${name}/action.yml`, root), "utf8");
      expect(action).toContain("using: composite");
      expect(action).not.toMatch(/^ *(?:jobs|strategy|matrix|permissions|concurrency|queue):|secrets\.|needs\.|matrix\./mu);
    }
    const release = load("release");
    expect(release).toContain("tags: ['v*']");
    expect(jobNames(release)).toEqual(["package", "sign-dry-run", "publish"]);
    for (const name of ["sign-dry-run", "publish"]) expect(job(release, name)).toContain("needs: package");
  });
});
