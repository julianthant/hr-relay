import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { createCiPlan } from "../../../scripts/test/ci-plan.js";

const context = {
  workflow: "feasibility", event: "push", base: "development",
  head: "feasibility/ci-smoke", draft: false, filters: {},
};

describe("feasibility CI", () => {
  it("selects the complete architecture matrix without filters or affected test lists", () => {
    expect(createCiPlan(context)).toEqual({
      workflow: "feasibility", fullRelease: false, lint: false, perf: false, smoke: false,
      unit: false, integration: false, architecture: true, testJobs: 2,
      ubuntu: { include: [
        { suite: "architecture", shard: 1, shards: 2 },
        { suite: "architecture", shard: 2, shards: 2 },
      ] },
      macos: { include: [] },
    });
    for (const invalid of [
      { event: "pull_request" }, { head: "task/ci/demo" },
      { affected: { core: false, shardCount: 0, shards: [] } },
    ]) {
      expect(() => createCiPlan({ ...context, ...invalid })).toThrow("Feasibility CI");
    }
  });

  it("starts only shared planning, static typecheck and the architecture matrix", () => {
    const plan = JSON.stringify(createCiPlan(context));
    const workflow = readFileSync(new URL("../../../.github/workflows/checks.yml", import.meta.url), "utf8");
    const jobs = [...(workflow.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([\w-]+):\n([\s\S]*?)(?=\n {2}[\w-]+:\n|(?![\s\S]))/gmu)];
    const enabled = (condition: string | undefined): boolean => !condition || Boolean(runInNewContext(
      condition.replace(/^\$\{\{(.*)\}\}$/u, "$1"), {
        inputs: { kind: context.workflow }, github: { event_name: context.event },
        needs: { changes: { result: "success", outputs: { plan } } },
        fromJSON: JSON.parse, cancelled: () => false,
      },
    ));
    expect(jobs.filter(([, , body]) => enabled(body.match(/^ {4}if: (.+)$/mu)?.[1])).map(([, job]) => job))
      .toEqual(["changes", "static", "ubuntu"]);
    const staticJob = jobs.find(([, job]) => job === "static")?.[2] ?? "";
    const commands = staticJob.split(/\n {6}- /u).flatMap(step => {
      const command = step.match(/^(?: {8})?run: (.+)$/mu)?.[1];
      const condition = step.match(/^ {8}if: (.+)$/mu)?.[1];
      return command && enabled(condition) ? [command] : [];
    });
    expect(commands).toEqual(["npm ci", "npm run typecheck -- --version", "npm run typecheck"]);
  });
});
