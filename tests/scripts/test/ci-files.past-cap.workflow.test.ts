import { describe, expect, it } from "vitest";
import { job, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { development } = workflowSources;

describe("development push past-cap run", () => {
  it("plans the past-cap shards for the merge commit and for a dispatched scratch branch", () => {
    const plan = job(development, "past-cap-plan");
    expect(plan).toContain("if: github.ref_name == 'development' || github.event_name == 'workflow_dispatch'");
    expect(plan).toContain("base=HEAD^1");
    expect(plan).toContain("base=$(git merge-base origin/development HEAD)");
    expect(plan).toContain('scripts/test/affected-tests.ts "$base" HEAD --past-cap');
  });

  it("runs every planned shard and files Bugs only when one is red", () => {
    expect(job(development, "past-cap")).toContain("needs: past-cap-plan");
    expect(job(development, "past-cap")).toContain("fail-fast: false");
    expect(job(development, "past-cap")).toContain('npm run test:integration -- "${files[@]}"');
    const bugs = job(development, "past-cap-bugs");
    expect(bugs).toContain("needs.past-cap.result == 'failure'");
    expect(bugs).toContain("issues: write");
    expect(bugs).toContain("past-cap-failures");
    expect(bugs).toContain("type: 'Bug'");
  });

  it("keeps a development push run from being cancelled by the next merge", () => {
    expect(development.split("\njobs:\n")[0]).toContain("${{ github.ref_name == 'development' && format('-{0}', github.sha) || '' }}");
  });
});
