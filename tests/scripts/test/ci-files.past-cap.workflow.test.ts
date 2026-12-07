import { describe, expect, it } from "vitest";
import { job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { checks, development } = workflowSources;

describe("development push past-cap run", () => {
  it("plans every eligible test of the merge delta for development and of its own diff for the scratch branch", () => {
    const plan = job(development, "past-cap-plan");
    expect(plan).toContain("if: github.ref_name == 'development' || github.ref_name == 'feasibility/past-cap-demo'");
    expect(plan).toContain('scripts/test/affected-tests.ts "$base" HEAD --merge-delta');
    expect(plan).toContain("base=HEAD^1");
    expect(plan).toContain("base=$(git merge-base origin/development HEAD)");
    expect(development).not.toMatch(/workflow_dispatch|past-cap-files|download-artifact@v8\n {8}if/u);
    expect(job(checks, "changes")).not.toContain("past-cap");
  });

  it("runs every planned shard and files one run Bug only when one is red", () => {
    expect(job(development, "past-cap")).toContain("needs: past-cap-plan");
    expect(job(development, "past-cap")).toContain("fail-fast: false");
    expect(job(development, "past-cap")).toContain('npm run test:integration -- "${files[@]}"');
    const bugs = job(development, "past-cap-bugs");
    expect(bugs).toContain("needs.past-cap.result == 'failure'");
    expect(bugs).toContain("issues: write");
    expect(bugs).toContain("actions: read");
    expect(bugs).toContain("scripts/test/ci-plan.ts file-run-bug");
    expect(bugs).toContain("GH_TOKEN: ${{ github.token }}");
    expect(bugs).toContain("JOB_DEADLINE_MS=$(( ($(date +%s) + 570) * 1000 ))");
    expect(bugs).toContain("deadlineMs: $deadlineMs");
    expect(bugs).not.toMatch(/search\.issues|listForRepo|file-bugs/u);
  });

  it("keeps a development push run from being cancelled by the next merge", () => {
    expect(development.split("\njobs:\n")[0]).toContain("${{ github.ref_name == 'development' && format('-{0}', github.sha) || '' }}");
  });
});
