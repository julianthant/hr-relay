import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { job, jobNames, load, portableResults, workflowSources } from "../../support/helpers/scripts/workflow-steps.js";

const { staging, production } = workflowSources;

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
