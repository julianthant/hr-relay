import { describe, expect, it } from "vitest";
import { job, jobNames, load } from "../../support/helpers/scripts/workflow-steps.js";

describe("branch prefix push workflows", () => {
  it.each([
    { file: "dependency-audit", prefix: "deps", jobs: ["dependencies"], command: "run: npm audit --omit=dev --audit-level=high" },
    { file: "perf", prefix: "perf", jobs: ["perf"], command: "run: npm run test:perf" },
    { file: "spike", prefix: "spike", jobs: ["checks"], command: "run: npm run typecheck" },
  ])("starts $file only on $prefix pushes and lists only its own jobs", ({ file, prefix, jobs, command }) => {
    const source = load(file);
    const trigger = source.split("\npermissions:\n")[0];
    expect(trigger).toContain(`\non:\n  push:\n    branches: ['${prefix}/**']\n`);
    expect(trigger).not.toMatch(/pull_request|workflow_dispatch|workflow_call|schedule:|tags:/u);
    expect(trigger).toContain("group: ci-${{ github.workflow }}-${{ github.ref }}");
    expect(jobNames(source)).toEqual(jobs);
    expect(source).not.toContain("uses: ./.github/workflows/");
    expect(job(source, jobs[0])).toContain(command);
  });

  it("runs the perf suite in the browser environment after the test settings load", () => {
    const perf = job(load("perf"), "perf", false);
    expect(perf).toContain("SUITE: integration");
    expect(perf.indexOf("scripts/test/test-settings.ts")).toBeGreaterThan(perf.indexOf("uses: ./.github/actions/setup-node"));
    expect(perf.indexOf("uses: ./.github/actions/browser-environment")).toBeGreaterThan(perf.indexOf("scripts/test/test-settings.ts"));
  });

  it("runs the spike checks with no development job and no gate", () => {
    const spike = load("spike");
    expect(jobNames(spike)).not.toContain("development");
    expect(spike).not.toMatch(/^ {4}(?:needs|if):/mu);
    const checks = job(spike, "checks");
    for (const command of ["npm run lint", "npm run typecheck", "npm run privacy:check"]) expect(checks).toContain(`run: ${command}`);
  });
});
