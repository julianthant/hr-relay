import { describe, expect, it } from "vitest";
import { job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { checks, development } = workflowSources;

describe("development push past-cap run", () => {
  it("takes the skipped file list of the merged head's fast run, and plans a scratch branch from its own diff", () => {
    const plan = job(development, "past-cap-plan");
    expect(plan).toContain("if: github.ref_name == 'development' || github.ref_name == 'feasibility/past-cap-demo'");
    expect(plan).toContain("rev-parse', '--verify', 'HEAD^2'");
    expect(plan).toContain("name === 'past-cap-files'");
    expect(plan).toContain('scripts/test/affected-tests.ts "$base" HEAD --uncovered "${recorded[@]}"');
    expect(plan).toContain("base=HEAD^1");
    expect(plan).toContain("base=$(git merge-base origin/development HEAD)");
    expect(plan).toContain("running every test the merge affects");
    expect(plan).not.toContain("setFailed");
    expect(development).not.toContain("workflow_dispatch");
  });

  it("publishes the fast run's past-cap list", () => {
    const changes = job(checks, "changes");
    expect(changes).toContain("PAST_CAP_FILE: ${{ runner.temp }}/past-cap/past-cap.json");
    expect(changes).toMatch(/uses: actions\/upload-artifact@v7\n {8}if: inputs\.kind == 'fast'\n {8}with:\n {10}name: past-cap-files/u);
  });

  it("runs every planned shard and files Bugs only when one is red", () => {
    expect(job(development, "past-cap")).toContain("needs: past-cap-plan");
    expect(job(development, "past-cap")).toContain("fail-fast: false");
    expect(job(development, "past-cap")).toContain('npm run test:integration -- "${files[@]}"');
    const bugs = job(development, "past-cap-bugs");
    expect(bugs).toContain("needs.past-cap.result == 'failure'");
    expect(bugs).toContain("issues: write");
    expect(bugs).toContain("reportsDir: 'reports', openTitles");
    expect(bugs).toContain("github.rest.issues.listForRepo");
    expect(bugs).not.toContain("search.issues");
    expect(bugs).toContain("scripts/test/ci-plan.ts file-bugs");
    expect(bugs).toContain("GH_TOKEN: ${{ github.token }}");
  });

  it("keeps a development push run from being cancelled by the next merge", () => {
    expect(development.split("\njobs:\n")[0]).toContain("${{ github.ref_name == 'development' && format('-{0}', github.sha) || '' }}");
  });
});
