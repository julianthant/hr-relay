import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  expression, filters, job, jobNames, load, planFor, portableResults, selectUsingAdapter, summary, workflowSources,
} from "../../support/helpers/scripts/workflow-steps.js";

const { development, full, pr, staging, production, checks } = workflowSources;
const taskBranch = "task/ci/demo";

describe("development task push", () => {
  it("goes straight to shared checks and reports one required result on the pushed head", () => {
    expect(development.split("\npermissions:\n")[0]).toContain("on:\n  push:\n    branches: [development, 'task/**', 'feasibility/**']\n");
    expect(development).not.toMatch(/pull_request:|schedule:|workflow_dispatch:|ci-runners/u);
    expect(jobNames(development)).toEqual(["checks", "docs", "package-paths", "mac-package", "mac-update-pair", "development", "past-cap-plan", "past-cap", "past-cap-bugs"]);
    const call = job(development, "checks");
    expect(call).toContain("uses: ./.github/workflows/checks.yml");
    expect(call).toContain("kind: ${{ startsWith(github.ref_name, 'feasibility/') && 'feasibility' || 'fast' }}");
    expect(call.match(/^ {4}(?:if|needs):.*$/gmu)).toEqual(["    if: github.ref_name != 'development'"]);
    const gate = job(development, "development");
    expect(gate).toContain("name: ${{ startsWith(github.ref_name, 'task/') && 'development' || 'Task branch gate' }}");
    expect(gate).toContain("needs: [checks, docs, package-paths, mac-package, mac-update-pair]");
    expect(gate).toContain("if: ${{ !cancelled() && startsWith(github.ref_name, 'task/') }}");
    expect(gate).toContain('scripts/test/ci-plan.ts verify "$PLAN" "$RESULTS"');
    expect(job(checks, "changes")).not.toContain("names:check");
  });

  it("runs the red-on-base proof only on fast task pushes on Ubuntu", () => {
    const proof = job(checks, "red-on-base");
    const condition = proof.match(/^ {4}if: (.+)$/mu)?.[1];
    assert.ok(condition);
    expect(proof).toContain("runs-on: ubuntu-latest");
    const taskPush = { ref_name: taskBranch, event_name: "push" };
    expect(expression(condition, {}, taskPush, "fast")).toBe(true);
    for (const kind of ["full", "feasibility", "portable", "release"]) {
      expect(expression(condition, {}, taskPush, kind)).toBe(false);
    }
    expect(expression(condition, {}, { ...taskPush, event_name: "pull_request" }, "fast")).toBe(false);
    expect(expression(condition, {}, { ...taskPush, ref_name: "development" }, "fast")).toBe(false);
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
    expect(tests).toContain("if: matrix.files == null");
    expect(affected).toContain("if: matrix.files != null");
    expect(affected).toContain("FILES: ${{ toJSON(matrix.files) }}");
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
      if (resultJob === "development") {
        for (const result of ["failure", "cancelled", "skipped"]) {
          expect(run("success", { ...positive, "red-on-base": { result } })).toBe("failure");
        }
        const missingProof: Record<string, { result: string }> = { ...positive };
        delete missingProof["red-on-base"];
        expect(run("success", missingProof)).toBe("failure");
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
      env: { ...process.env, NAMES_BASE: "development", NAMES_HEAD: head, NAMES_TITLE: title, PR_BODY: body }, encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(error ? 1 : 0);
    if (error) expect(result.stderr).toContain(error);
  });
});

describe("staging push full run", () => {
  it("runs every full job on the staging push or dispatch, with no schedule or decision", () => {
    const trigger = full.split("\npermissions:\n")[0];
    expect(trigger).toContain("on:\n  push:\n    branches: [staging]\n  workflow_dispatch:\n");
    expect(trigger).not.toMatch(/schedule:|cron:|pull_request:/u);
    expect(full).not.toMatch(/decide/u);
    expect(jobNames(full)).toEqual(["full-checks", "codeql", "dependencies", "full"]);
    for (const name of ["full-checks", "codeql", "dependencies"]) {
      expect(job(full, name)).not.toMatch(/^ {4}(?:needs|if):/mu);
    }
    expect(job(full, "full-checks")).toContain("kind: full");
    expect(job(full, "full")).toContain("needs: [full-checks, codeql, dependencies]");
  });

  it("passes the full gate only when every full job passed", () => {
    const push = { event_name: "push", ref: "refs/heads/staging" };
    const ok = { "full-checks": { result: "success", outputs: { "coverage-result": "success" } },
      codeql: { result: "success" }, dependencies: { result: "success" } };
    const plan = selectUsingAdapter("full", "push", { head: "staging" }, {});
    expect(summary(full, "full", plan, { outcomes: ok, context: push })).toBe("success");
    for (const name of ["full-checks", "codeql", "dependencies"] as const) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(summary(full, "full", plan, { outcomes: { ...ok, [name]: { ...ok[name], result } }, context: push })).toBe("failure");
      }
    }
    for (const result of ["failure", "cancelled", "skipped", ""]) {
      const checks = { result: "success", outputs: { "coverage-result": result } };
      expect(summary(full, "full", plan, { outcomes: { ...ok, "full-checks": checks }, context: push })).toBe("failure");
    }
    expect(summary(full, "full", plan, { outcomes: { ...ok, "full-checks": { result: "success", outputs: {} } }, context: push })).toBe("failure");
    expect(selectUsingAdapter("full", "workflow_dispatch", { head: "staging" }, {})).toEqual(plan);
    for (const head of ["development", "main", "task/ci/demo"]) {
      expect(() => selectUsingAdapter("full", "push", { head }, {})).toThrow("staging push or dispatch");
    }
  });
});

describe("separate event and admitted proof workflows", () => {
  it("keeps the expected entry and reusable workflows", () => {
    expect(readdirSync(new URL("../../../.github/workflows/", import.meta.url)).filter(name => /\.ya?ml$/u.test(name)).sort()).toEqual([
      "checks.yml", "development.yml", "full.yml", "pr.yml", "production.yml", "release.yml", "staging.yml",
    ]);
    const stagingTrigger = staging.split("\npermissions:\n")[0];
    const productionTrigger = production.split("\npermissions:\n")[0];
    expect(stagingTrigger).toContain("run-name: ${{ github.event.pull_request.title || github.event.head_commit.message }}");
    expect(stagingTrigger).not.toMatch(/\n {2}push:|auto_merge_enabled/u);
    expect(stagingTrigger).toContain("pull_request:\n    branches: [staging]");
    const pullRequestTypes = stagingTrigger.match(/types:\s*\[([^\]]*)\]/u)?.[1] ?? "";
    expect(pullRequestTypes.split(",").map((item) => item.trim())).toEqual(["opened", "edited", "synchronize", "reopened", "ready_for_review", "converted_to_draft"]);
    expect(stagingTrigger).not.toContain("workflow_dispatch:");
    expect(productionTrigger).toContain("run-name: ${{ github.event.pull_request.title || inputs.title }}");
    expect(productionTrigger).toContain("pull_request:\n    branches: [main]");
    expect(productionTrigger).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}title:\n[^\n]*\n {8}required: true/u);
    expect(productionTrigger).toContain("push:\n    branches: [main]");
    expect(job(staging, "checks")).toContain("uses: ./.github/workflows/checks.yml");
    expect(job(staging, "checks")).toContain("kind: portable");
    expect(job(production, "checks")).toContain("uses: ./.github/workflows/checks.yml");
    expect(job(production, "checks")).toContain("kind: ${{ github.head_ref == 'staging' && 'portable' || 'release' }}");
    expect(checks).not.toMatch(/uses: \.\/\.github\/workflows\//u);
    expect(checks).not.toMatch(/windows/iu);
    expect(checks.split("\njobs:\n")[0]).toContain("value: ${{ toJSON(jobs) }}");
    expect(jobNames(staging)).toEqual(["names", "checks", "full-proof", "staging"]);
    expect(jobNames(production)).toEqual(["checks", "codeql", "dependencies", "full-proof", "production"]);
    expect(jobNames(checks)).toEqual(["changes", "lint", "static", "privacy", "red-on-base", "ubuntu", "macos", "coverage", "unit-proofs", "integration", "architecture", "perf", "smoke", "unit"]);
    expect(job(checks, "lint")).toContain("run: npm run lint");
    expect(job(checks, "lint")).toContain("working-directory: fast-duo");
    expect(job(checks, "lint")).toContain("if: ${{ fromJSON(needs.changes.outputs.plan).lint }}");
    expect(job(checks, "static")).toContain("run: npm run typecheck");
    expect(job(checks, "static")).not.toContain("npm run lint");
  });

  it("runs codeql on hotfix pull requests and main pushes, dependencies on main pull requests, and both in the full run", () => {
    const codeql = job(production, "codeql").match(/^ {4}if: \$\{\{ (.+) \}\}$/mu)?.[1];
    assert.ok(codeql);
    const runsCodeql = (event_name: string, head_ref: string) => expression(codeql, {}, { event_name, head_ref });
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

  const productionOk = { checks: { result: "success" }, codeql: { result: "success" }, dependencies: { result: "success" }, "full-proof": { result: "success" } };
  it.each([
    { event_name: "pull_request", head_ref: "staging", checks: "success", expected: "success" },
    { event_name: "pull_request", head_ref: "hotfix/x", checks: "success", expected: "success" },
    { event_name: "pull_request", head_ref: "fix/other", checks: "success", expected: "failure" },
    { event_name: "pull_request", head_ref: "hotfix", checks: "success", expected: "failure" },
    { event_name: "workflow_dispatch", head_ref: "", checks: "success", expected: "success" },
    { event_name: "workflow_dispatch", head_ref: "", checks: "failure", expected: "failure" },
    ...["failure", "cancelled", "skipped", ""].map(checks => ({ event_name: "pull_request", head_ref: "staging", checks, expected: "failure" })),
  ])("runs the production gate ($event_name/$head_ref/$checks)", ({ event_name, head_ref, checks: result, expected }) => {
    expect(summary(production, "production", planFor("release"), { outcomes: { ...productionOk, checks: { result } }, context: { event_name, head_ref } })).toBe(expected);
  });

  it.each([
    { head_ref: "staging", name: "full-proof", other: "codeql" },
    { head_ref: "hotfix/x", name: "codeql", other: "full-proof" },
    { head_ref: "staging", name: "dependencies", other: "codeql" },
    { head_ref: "hotfix/x", name: "dependencies", other: "full-proof" },
  ])("requires $name for a $head_ref pull request and ignores the skipped $other", ({ head_ref, name, other }) => {
    const context = { event_name: "pull_request", head_ref };
    const ok = { ...productionOk, [other]: { result: "skipped" } };
    expect(summary(production, "production", planFor("release"), { outcomes: ok, context })).toBe("success");
    for (const result of ["failure", "cancelled", "skipped"]) {
      expect(summary(production, "production", planFor("release"), { outcomes: { ...ok, [name]: { result } }, context })).toBe("failure");
    }
  });

  it("runs full-proof only for staging pull requests and staging releases", () => {
    const runs = (workflow: string, event_name: string, head_ref: string) => runInNewContext(
      job(workflow, "full-proof").match(/^ {4}if: \$\{\{ (.+) \}\}$/mu)?.[1] ?? "", { github: { event_name, head_ref } }) as boolean;
    expect(runs(staging, "pull_request", "development")).toBe(true);
    expect(runs(staging, "pull_request", "main")).toBe(true);
    expect(runs(production, "pull_request", "staging")).toBe(true);
    expect(runs(production, "pull_request", "hotfix/x")).toBe(false);
    expect(runs(production, "workflow_dispatch", "")).toBe(false);
    for (const workflow of [staging, production]) {
      expect(job(workflow, "full-proof")).toContain("checks: read");
      expect(job(workflow, "full-proof")).toContain("sparse-checkout: scripts/ci");
      expect(job(workflow, "full-proof")).toContain("await fullRunProof({ github, context })");
    }
  });

  it("skips the production gate on a push to main", () => {
    const skipped = { checks: { result: "skipped" }, codeql: { result: "success" }, dependencies: { result: "skipped" }, "full-proof": { result: "skipped" } };
    expect(summary(production, "production", planFor("release"), { outcomes: skipped, context: { event_name: "push", head_ref: "" } })).toBe("skipped");
  });

  it.each(["failure", "cancelled"])("fails the staging gate when a needed job is %s", result => {
    const pull = { event_name: "pull_request", event: { action: "synchronize" } };
    const plan = planFor("portable");
    const ok = { names: { result: "success" }, checks: { result: "success" }, "full-proof": { result: "success" } };
    expect(summary(staging, "staging", plan, { outcomes: ok, context: pull })).toBe("success");
    expect(summary(staging, "staging", plan, { outcomes: { ...ok, checks: { result } }, context: pull })).toBe("failure");
    expect(summary(staging, "staging", plan, { outcomes: { ...ok, names: { result }, checks: { result: "skipped" } }, context: pull })).toBe("failure");
    expect(summary(staging, "staging", plan, { outcomes: { ...ok, "full-proof": { result } }, context: pull })).toBe("failure");
  });
});

describe("per-PR cancellation with complete FIFO pipelines", () => {
  it.each([staging, production])("supersedes the same PR/manual branch while separating other keys", source => {
    const header = source.split("\njobs:\n")[0];
    const group = header.match(/^ {2}group: (.+)$/mu)?.[1];
    assert.ok(group);
    const name = source === staging ? "Staging" : "Production";
    const key = (number: number | undefined, ref: string, action = "synchronize") => group.replace(/\$\{\{(.*?)\}\}/gu, (_, code: string) => String(runInNewContext(code, {
      github: { workflow: name, event: { action, pull_request: { number } }, ref },
    })));
    expect(key(90, "refs/pull/90/merge")).toBe(key(90, "refs/heads/updated-source"));
    expect(key(undefined, "refs/heads/staging", "")).toBe(`ci-${name}-refs/heads/staging`);
    expect(key(90, "refs/pull/90/merge")).not.toBe(key(91, "refs/pull/91/merge"));
    expect(key(undefined, "refs/heads/staging", "")).not.toBe(key(undefined, "refs/heads/other", ""));
    const cancel = header.match(/^ {2}cancel-in-progress: (.+)$/mu)?.[1];
    assert.ok(cancel);
    const cancels = (event_name: string, action: string): unknown => runInNewContext(cancel.replace(/^\$\{\{\s*|\s*\}\}$/gu, ""), { github: { event_name, event: { action } } });
    expect(cancels("pull_request", "synchronize")).toBe(true);
    if (source === staging) {
      expect(cancels("push", "")).toBe(false);
    }
  });

  it.each([staging, production])("queues the transitive whole proof pipeline through the shared final proof", source => {
    const admitted = job(source, "checks");
    expect(admitted).toContain(source === staging ? "group: ci-runners" : "group: release-runners");
    if (source === production) expect(admitted).not.toContain("group: ci-runners");
    expect(admitted).toContain("queue: max");
    expect(admitted).toContain("cancel-in-progress: false");
    const calleeName = admitted.match(/uses: \.\/\.github\/workflows\/([\w-]+)\.yml/u)?.[1];
    assert.ok(calleeName);
    const callee = load(calleeName);
    const covered = jobNames(callee);
    for (const name of ["changes", "static", "privacy", "ubuntu", "integration", "architecture", "unit"]) expect(covered).toContain(name);
    expect(covered).not.toContain("timings");
    expect(covered).not.toContain("train");
    const closure = (name: string, ancestors: string[] = []): string[] => {
      expect(ancestors).not.toContain(name);
      const dependencies = job(callee, name).match(/^ {4}needs: \[(.+)\]$/mu)?.[1]?.split(", ") ?? [];
      return [name, ...dependencies.flatMap(dependency => closure(dependency, [...ancestors, name]))];
    };
    expect([...new Set(closure("unit"))].sort()).toEqual([...covered].sort());
    expect(callee).not.toContain("group: ci-runners");
    for (const name of ["macos", "unit-proofs", "perf", "smoke"]) expect(covered).toContain(name);
  });
});

describe("cancelled admitted source work", () => {
  it.each(["staging", "production"])("stops inner checkout work while the %s gate rejects cancellation", name => {
    const entry = name === "staging" ? staging : production;
    const inner = job(checks, "unit");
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
