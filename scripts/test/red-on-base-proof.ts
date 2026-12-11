import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestCase, TestModule, TestRunResult, TestSpecification } from "vitest/node";
import { z } from "zod";
import { phaseKey, runnerFile, runnerSource } from "./red-on-base-runner-source.js";

export type ProofCase = { title: string; start: number; end: number };
export type ProofFile = { file: string; lines: readonly number[]; cases: ProofCase[] };
type ProofPlan = {
  root: string;
  summaryPath: string;
  git: (...args: string[]) => string;
  before: string;
  after: string;
  run: ProofFile[];
  excluded: { file: string; reason: string }[];
};
type BaseStatus = ReturnType<TestCase["result"]>["state"];
const phaseRecord = z.object({ ran: z.array(z.string()), failed: z.array(z.string()), concurrent: z.boolean() });

const reason = z.string().trim().min(1);
const exceptionSchema = z.union([
  z.strictObject({ file: z.string().min(1), case: z.string(), reason }),
  z.strictObject({ all: z.literal(true), reason }),
]);

function readExceptions({ before, after, git, run }: ProofPlan): Map<ProofCase, string> {
  const exceptions = new Map<ProofCase, string>();
  const entries = git("log", "--no-merges", "--format=%H%x00%(trailers:key=Red-On-Base-Exception,only,unfold)%x00",
    `${before}..${after}`).trim().split("\0");
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const sha = entries[index].trim();
    for (const value of entries[index + 1].trim().split("\n").filter(Boolean)) {
      const exception = parseException(value.slice(value.indexOf(":") + 1).trim(), sha);
      const selected = "all" in exception ? run.flatMap(file => file.cases) : run
        .filter(file => file.file === exception.file)
        .flatMap(file => file.cases.filter(test => test.title === exception.case));
      if (selected.length === 0) throw new Error(`Exception in ${sha} matches no listed case: ${value}`);
      for (const test of selected) exceptions.set(test, "all" in exception ? `all cases: ${exception.reason}` : exception.reason);
    }
  }
  return exceptions;
}

function parseException(value: string, sha: string) {
  try {
    return exceptionSchema.parse(JSON.parse(value));
  } catch (cause) {
    throw new Error(`Malformed Red-On-Base-Exception in ${sha}`, { cause });
  }
}

function prepareBase(plan: ProofPlan, baseRoot: string): void {
  const paths = plan.run.map(file => file.file);
  plan.git("-C", baseRoot, "--literal-pathspecs", "restore", `--source=${plan.after}`, "--worktree", "--", ...paths);
  const npm = (...args: string[]) => execFileSync("npm", args, { cwd: baseRoot, stdio: "inherit" });
  const changedPackages = plan.git("diff", "--name-only", plan.before, plan.after, "--", "package.json", "package-lock.json", ".npmrc");
  if (changedPackages) npm("ci");
  else symlinkSync(join(plan.root, "node_modules"), join(baseRoot, "node_modules"), "dir");
  if (paths.some(file => file.endsWith(".integration.test.ts") || file.endsWith(".integration.test.tsx"))) {
    npm("exec", "--", "playwright", "install", "chromium");
    npm("run", "web:build");
  }
}

function findDeclaration(file: ProofFile, test: TestCase): ProofCase | undefined {
  if (!test.location) return undefined;
  const { line, column } = test.location;
  const offset = file.lines[line - 1] + column - 1;
  return file.cases.find(testCase => offset >= testCase.start && offset <= testCase.end);
}

function selectedSpecs(modules: TestModule[], files: Map<string, ProofFile>) {
  const byId = new Map<string, ProofCase>();
  const specs: TestSpecification[] = [];
  for (const module of modules) {
    const file = files.get(module.moduleId);
    if (!file) continue;
    const selected: TestCase[] = [];
    for (const test of module.children.allTests()) {
      const declaration = findDeclaration(file, test);
      if (!declaration) continue;
      byId.set(test.id, declaration);
      selected.push(test);
    }
    if (selected.length > 0) specs.push(module.toTestSpecification(selected));
  }
  return { specs, byId };
}

function unprovenReason(test: TestCase): string | undefined {
  const parsed = phaseRecord.safeParse(Reflect.get(test.meta(), phaseKey));
  if (!parsed.success) return "no phase record";
  const phases = parsed.data;
  if (phases.concurrent) return "concurrent case";
  if (!phases.ran.includes("callback")) return "callback did not run";
  if (phases.failed.includes("setup")) return "setup failed";
  if (!phases.failed.includes("callback") && phases.failed.includes("teardown")) return "teardown failed after a passing callback";
  return undefined;
}

function observedState(test: TestCase): BaseStatus {
  const { state } = test.result();
  if (state !== "failed") {
    if (state !== "passed") process.stderr.write(`${JSON.stringify({ case: test.fullName, state, result: test.result() })}\n`);
    return state;
  }
  const reason = unprovenReason(test);
  if (!reason) return state;
  process.stderr.write(`${JSON.stringify({ case: test.fullName, reason, meta: test.meta(), errors: test.result().errors?.map(error => error.message) })}\n`);
  return "pending";
}

function recordResults(result: TestRunResult, byId: Map<string, ProofCase>, states: Map<ProofCase, BaseStatus[]>): void {
  const observed = new Map<string, BaseStatus>();
  for (const module of result.testModules) {
    for (const test of module.children.allTests()) {
      if (module.errors().length > 0) {
        process.stderr.write(`${JSON.stringify({ module: module.moduleId, errors: module.errors().map(error => error.message) })}\n`);
      }
      observed.set(test.id, module.errors().length > 0 ? "pending" : observedState(test));
    }
  }
  for (const [id, declaration] of byId) {
    const statuses = states.get(declaration) ?? [];
    statuses.push(observed.get(id) ?? "pending");
    states.set(declaration, statuses);
  }
  requireNoUnhandledErrors(result);
}

function requireNoUnhandledErrors(result: TestRunResult): void {
  for (const error of result.unhandledErrors) process.stderr.write(`${JSON.stringify(error)}\n`);
  if (result.unhandledErrors.length > 0) throw new Error("Vitest reported unhandled errors during red-on-base");
}

async function loadBaseVitest(baseRoot: string) {
  const parentURL = pathToFileURL(join(baseRoot, "package.json")).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier, specifier === "vitest/node" ? { ...context, parentURL } : context);
    },
  });
  try {
    return await import("vitest/node");
  } finally {
    hooks.deregister();
  }
}

async function runCases(baseRoot: string, run: ProofFile[], states: Map<ProofCase, BaseStatus[]>): Promise<void> {
  const { createVitest } = await loadBaseVitest(baseRoot);
  const runner = await createVitest({ root: baseRoot, run: true, watch: false, includeTaskLocation: true,
    maxWorkers: 3, reporters: [], update: false, runner: join(baseRoot, runnerFile) });
  try {
    const files = new Map(run.map(file => [join(baseRoot, file.file), file]));
    const collected = await runner.collect([...files.keys()], { staticParse: false });
    const { specs, byId } = selectedSpecs(collected.testModules, files);
    requireNoUnhandledErrors(collected);
    for (const module of collected.testModules) {
      for (const error of module.errors()) process.stderr.write(`${relative(baseRoot, module.moduleId)}: ${error.message}\n`);
    }
    if (specs.length > 0) recordResults(await runner.runTestSpecifications(specs), byId, states);
  } finally {
    await runner.close();
  }
}

function report(plan: ProofPlan, exceptions: Map<ProofCase, string>, results: Map<ProofCase, BaseStatus[]>): number {
  let failures = 0;
  const lines = [`## Red-on-base proof\n\nBase: ${plan.before}\n\n~~~text`];
  for (const { file, cases } of plan.run) {
    for (const test of cases) {
      const statuses = results.get(test) ?? [];
      const exception = exceptions.get(test);
      const label = `${JSON.stringify(file)} · ${JSON.stringify(test.title)}`;
      const outcome = statuses.join(", ") || "not run";
      lines.push(`${label}: ${outcome}${exception ? `; exception: ${JSON.stringify(exception)}` : ""}`);
      if (!exception && (statuses.length === 0 || statuses.some(status => status !== "failed"))) {
        failures++;
        process.stderr.write(`Red-on-base requires a failing base result for ${label}, got ${outcome}.\n`);
      }
    }
  }
  if (plan.run.length === 0) lines.push("No runnable cases");
  for (const { file, reason: exclusion } of plan.excluded) lines.push(`${JSON.stringify(file)}: excluded (${exclusion})`);
  lines.push("~~~", "");
  appendFileSync(plan.summaryPath, lines.join("\n"));
  return failures > 0 ? 1 : 0;
}

async function runOnBase(plan: ProofPlan, states: Map<ProofCase, BaseStatus[]>): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "red-on-base-")));
  const baseRoot = join(directory, "tree");
  let added = false;
  try {
    plan.git("worktree", "add", "--detach", baseRoot, plan.before);
    added = true;
    prepareBase(plan, baseRoot);
    writeFileSync(join(baseRoot, runnerFile), runnerSource);
    process.chdir(baseRoot);
    await runCases(baseRoot, plan.run, states);
  } finally {
    process.chdir(plan.root);
    if (added) plan.git("worktree", "remove", "--force", baseRoot);
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function proveRedOnBase(plan: ProofPlan): Promise<number> {
  const states = new Map<ProofCase, BaseStatus[]>();
  let exceptions = new Map<ProofCase, string>();
  let exitCode: number;
  try {
    exceptions = readExceptions(plan);
    if (plan.run.length > 0) await runOnBase(plan, states);
  } finally {
    exitCode = report(plan, exceptions, states);
  }
  return exitCode;
}
