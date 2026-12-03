import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { hasTimingArtifact, registeredTimingWorkflows, timingRunIds } from "../../../scripts/test/ci-plan.js";

const checks = readFileSync(new URL("../../../.github/workflows/checks.yml", import.meta.url), "utf8");

function timingScript(workflow: string): string {
  const source = workflow.split("\n  changes:\n")[1]?.split(/\n {2}[\w-]+:\n/u)[0]?.match(/ {8}id: timings[\s\S]*? {10}script: \|\n((?: {12}[^\n]*\n|\n)+)/u)?.[1];
  assert.ok(source);
  return source.replace(/^ {12}/gmu, "");
}

async function discoverTimings(workflows: { id: number; path: string }[], emptyHistory = false, failAt = "",
  fullArtifact: "retained" | "expired" | "skipped" = "retained") {
  const queried: number[] = [];
  const artifacts: number[] = [];
  const output: Record<string, string> = {};
  const policies: Record<string, (input: unknown) => unknown> = {
    workflows: registeredTimingWorkflows, history: timingRunIds, artifact: hasTimingArtifact,
  };
  await runInNewContext(`(async () => {${timingScript(checks)}\n})()`, {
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
        if (args.run_id === 40 && fullArtifact === "skipped") return [];
        return [{ name: "ci-timings", expired: args.run_id === 30 || (args.run_id === 40 && fullArtifact === "expired") }];
      },
      rest: { actions: { listRepoWorkflows: "workflows", listWorkflowRunArtifacts: "artifacts",
        listWorkflowRuns: async ({ workflow_id }: { workflow_id: number }) => {
          if (failAt === "runs") throw new Error("API runs failed");
          queried.push(workflow_id);
          assert.ok(workflows.some(row => row.id === workflow_id), "Must not query an unregistered workflow");
          const runs: Record<number, { id: number; created_at: string; conclusion: string }[]> = {
            1: [{ id: 10, created_at: "2026-11-01T00:00:00Z", conclusion: "success" }],
            2: [{ id: 30, created_at: "2026-11-03T00:00:00Z", conclusion: "success" },
              { id: 20, created_at: "2026-11-02T00:00:00Z", conclusion: "success" },
              { id: 99, created_at: "2026-11-04T00:00:00Z", conclusion: "success" }],
            4: [{ id: 40, created_at: "2026-11-05T00:00:00Z", conclusion: "success" }],
          };
          return { data: { workflow_runs: emptyHistory ? [] : runs[workflow_id] } };
        } } },
    },
    core: { info: () => undefined, setOutput: (key: string, value: string) => { output[key] = value; } },
  });
  return { queried, artifacts, output };
}

describe("shared timing discovery adapters", () => {
  it("uses one policy and handles an unregistered new release workflow without a 404 query", async () => {
    expect(await discoverTimings([{ id: 1, path: ".github/workflows/staging.yml" }])).toEqual({ queried: [1], artifacts: [10], output: { run: "10" } });
    expect(await discoverTimings([{ id: 1, path: ".github/workflows/staging.yml" }, { id: 2, path: ".github/workflows/production.yml" }]))
      .toEqual({ queried: [1, 2], artifacts: [30, 20], output: { run: "20" } });
  });

  it.each([
    { fullArtifact: "retained", artifacts: [40], run: "40" },
    { fullArtifact: "expired", artifacts: [40, 30, 20], run: "20" },
    { fullArtifact: "skipped", artifacts: [40, 30, 20], run: "20" },
  ] as const)("selects timing history with a $fullArtifact Full artifact", async ({ fullArtifact, artifacts, run }) => {
    const workflows = [{ id: 1, path: ".github/workflows/staging.yml" }, { id: 2, path: ".github/workflows/production.yml" },
      { id: 4, path: ".github/workflows/full.yml" }];
    expect(await discoverTimings(workflows, false, "", fullArtifact)).toEqual({ queried: [1, 2, 4], artifacts, output: { run } });
  });

  it("uses the seed only for valid no-history/no-retained-report cases", async () => {
    expect(await discoverTimings([])).toEqual({ queried: [], artifacts: [], output: {} });
    expect(await discoverTimings([{ id: 1, path: ".github/workflows/staging.yml" }], true)).toEqual({ queried: [1], artifacts: [], output: {} });
  });

  it.each(["workflows", "runs", "artifacts"])("does not swallow unexpected API failures at %s", async failAt => {
    await expect(discoverTimings([{ id: 1, path: ".github/workflows/staging.yml" }], false, failAt)).rejects.toThrow(/API/u);
  });
});
