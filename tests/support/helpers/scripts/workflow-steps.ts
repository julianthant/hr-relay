import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect } from "vitest";
import { ciPlanSchema, createCiPlan, hasTimingArtifact, registeredTimingWorkflows, timingRunIds } from "../../../../scripts/test/ci-plan.js";
import type { CiPlan } from "../../../../scripts/test/ci-plan.js";

export const load = (name: string) => readFileSync(new URL(`../../../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
export const workflowSources = {
  development: load("development"),
  pr: load("pr"),
  staging: load("staging"),
  production: load("production"),
};
export const filters = { shared: "true", unit: "false", integration: "false", architecture: "false", smoke: "false" };
const none = { core: false, shardCount: 0, shards: [] as string[][] };
export const planFor = (workflow: "fast" | "portable" | "release", extra: Record<string, unknown> = {}) => createCiPlan({
  workflow, event: workflow === "fast" ? "push" : "pull_request", base: workflow === "fast" ? "development" : workflow === "portable" ? "staging" : "main",
  head: workflow === "fast" ? "task/ci/test" : workflow === "portable" ? "development" : "hotfix/x", draft: false, filters,
  ...(workflow === "fast" ? { affected: none } : {}), ...extra,
});
export const portableResults = { changes: { result: "success" }, lint: { result: "success" }, static: { result: "success" }, privacy: { result: "success" },
  ubuntu: { result: "success" }, integration: { result: "success" }, architecture: { result: "success" },
  perf: { result: "success" }, smoke: { result: "success" } };
export const releaseResults = { ...portableResults, macos: { result: "success" },
  "unit-proofs": { result: "success" } };

export function expandActions(source: string): string {
  return source.replace(/^ {6}- uses: \.\/\.github\/actions\/([\w-]+)((?:\n {8}[^\n]+)*)$/gmu, (call: string, name: string, options: string) => {
    const action = readFileSync(new URL(`../../../../.github/actions/${name}/action.yml`, import.meta.url), "utf8");
    const steps = action.split("\n  steps:\n")[1];
    assert.ok(steps, `Missing composite steps for ${name}`);
    return (options ? `${call}\n` : "") + steps.trimEnd().replace(/^/gmu, "  ");
  });
}

export function job(workflow: string, name: string, expand = true): string {
  const body = workflow.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[\w-]+:\n/u)[0];
  assert.ok(body, `Missing workflow job ${name}`);
  return expand ? expandActions(body) : body;
}
export const jobNames = (workflow: string) => [...(workflow.split("\njobs:\n")[1] ?? "").matchAll(/^ {2}([\w-]+):$/gmu)].map(match => match[1]);

export function expression(value: string, needs: unknown, context: Record<string, unknown>, kind = "portable"): unknown {
  return runInNewContext(value.replace(/\$\{\{(.*?)\}\}/gu, "$1").replaceAll("needs.*.result", "Object.values(needs).map(need => need.result)").replace(/\.([\w]+-[\w-]+)/gu, '["$1"]'), {
    needs, github: context, inputs: { kind }, fromJSON: JSON.parse, toJSON: JSON.stringify, always: () => true, cancelled: () => false,
    contains: (items: unknown[], item: string) => items.includes(item),
    startsWith: (value: string, prefix: string) => value.startsWith(prefix),
  });
}

type SummaryInputs = {
  outcomes: Record<string, { result: string; outputs?: Record<string, string> }>;
  context?: Record<string, unknown>;
};

export function summary(workflow: string, name: string, plan: CiPlan, inputs: SummaryInputs): string {
  const { outcomes, context = { event_name: "pull_request", head_ref: "staging" } } = inputs;
  const skipped = { result: "skipped" };
  const needs = { macos: skipped, "unit-proofs": skipped, ...outcomes, changes: { ...outcomes.changes, outputs: { ...outcomes.changes?.outputs, plan: JSON.stringify(plan) } } };
  const body = job(workflow, name);
  const condition = body.match(/^ {4}if: (.+)$/mu)?.[1];
  assert.ok(condition);
  if (!expression(condition, needs, context, plan.workflow)) return "skipped";
  const proof = body.split("\n      - name: Require every fast proof\n")[1] ?? body;
  const env = Object.fromEntries([...proof.matchAll(/^ {10}([A-Z_]+): (.+)$/gmu)].map(([, key, value]) => [key,
    value.replace(/\$\{\{(.*?)\}\}/gu, (_, code: string) => String(expression(code, needs, context, plan.workflow))) ]));
  const verify = [...proof.matchAll(/^ {8}run: (.+)$/gmu)].map((match) => match[1]).find((line) => line.includes("ci-plan.ts verify"));
  const script = verify
    ?? proof.match(/^ {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/mu)?.[1]
    ?? body.match(/^ {8}run: (.+)$/mu)?.[1] ?? body.match(/^ {6}- run: (.+)$/mu)?.[1];
  assert.ok(script);
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    env: { ...process.env, ...env }, encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  return result.status === 0 ? "success" : "failure";
}

type AdapterRefs = { base?: string; head?: string; draft?: boolean; affected?: typeof none };

export function selectUsingAdapter(kind: "fast" | "portable" | "release", event: string, refs: AdapterRefs, selectedFilters: Record<string, string>): CiPlan {
  const { base = "", head = "", draft = false, affected = none } = refs;
  const outputs: Record<string, string> = {};
  const source = { fast: workflowSources.development, portable: workflowSources.staging, release: workflowSources.production }[kind];
  runInNewContext(githubScript("select", source), {
    require: () => ({ execFileSync: (_node: string, args: string[]) => JSON.stringify(createCiPlan(JSON.parse(args[4] ?? ""))) }),
    context: { eventName: event, ref: `refs/heads/${head || "main"}`, payload: event === "pull_request" ? { pull_request: { base: { ref: base }, head: { ref: head }, draft } } : {} },
    process: { env: { FILTERS: JSON.stringify(selectedFilters), KIND: kind, ...(kind === "fast" ? { AFFECTED: JSON.stringify(affected) } : {}) } },
    core: { setOutput: (key: string, value: string) => { outputs[key] = value; } },
  });
  expect(Object.keys(outputs)).toEqual(["plan"]);
  return ciPlanSchema.parse(JSON.parse(outputs.plan));
}

export function publication(workflow: string, plan: CiPlan, outcomes: Record<string, { result: string }>): string {
  const source = job(workflow, "unit").match(/ {8}id: publish[\s\S]*? {8}run: \|\n((?: {10}[^\n]*\n|\n)+)/u)?.[1];
  assert.ok(source, "unit must run the shipped publication decision");
  const directory = mkdtempSync(join(tmpdir(), "relay-ci-publish-"));
  const output = join(directory, "github-output");
  try {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", source.replace(/^ {10}/gmu, "")], {
      env: { ...process.env, PLAN: JSON.stringify(plan), RESULTS: JSON.stringify(outcomes), GITHUB_OUTPUT: output },
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    return readFileSync(output, "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function uploadGate(workflow: string, upload: string, succeeded: boolean): boolean {
  const step = job(workflow, "unit").split("\n      - uses: actions/upload-artifact@v7\n").find((part) => part.includes("name: ci-timings"));
  assert.ok(step, "unit must upload ci-timings");
  const condition = step.match(/^ {8}if: (.+)$/mu)?.[1];
  assert.ok(condition);
  const code = condition.replace(/^\$\{\{\s*/u, "").replace(/\s*\}\}$/u, "");
  return Boolean(runInNewContext(code, { success: () => succeeded, steps: { publish: { outputs: { upload } } } }));
}

export function githubScript(id: "select" | "timings", workflow = workflowSources.development): string {
  const source = job(workflow, "changes").match(new RegExp(` {8}id: ${id}[\\s\\S]*? {10}script: \\|\\n((?: {12}[^\\n]*\\n|\\n)+)`, "u"))?.[1];
  assert.ok(source);
  return source.replace(/^ {12}/gmu, "");
}

type TimingProbes = {
  listArtifactsForRepo?: () => Promise<unknown>;
  listWorkflows?: () => void;
  info?: (message: string) => void;
  warning?: (message: string) => void;
};

export async function discoverTimings(workflows: { id: number; path: string }[], emptyHistory = false, failAt = "", options: TimingProbes | ((message: string) => void) = {}) {
  const probes: TimingProbes = typeof options === "function" ? { warning: options } : options;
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
        if (operation === "workflows") {
          probes.listWorkflows?.();
          return workflows;
        }
        assert.equal(operation, "artifacts");
        assert.ok(args.run_id);
        artifacts.push(args.run_id);
        return [{ name: "ci-timings", expired: args.run_id === 30 }];
      },
      rest: { actions: { listRepoWorkflows: "workflows", listWorkflowRunArtifacts: "artifacts",
        listArtifactsForRepo: probes.listArtifactsForRepo ?? (async () => ({
          data: { total_count: 1, artifacts: [{ name: "ci-timings" }] },
        })),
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
    core: { info: probes.info ?? (() => undefined), warning: probes.warning, setOutput: (key: string, value: string) => { output[key] = value; } },
  });
  return { queried, artifacts, output };
}
