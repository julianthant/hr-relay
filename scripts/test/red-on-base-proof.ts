import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestCase, TestModule, TestRunResult, TestSpecification } from "vitest/node";
import { z } from "zod";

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
  changed: string[];
};
const uncollectedReason = "not collected by any Vitest project";
type BaseOutcome = string;
const hookStates = z.object({ result: z.object({ hooks: z.record(z.string(), z.string()).optional() }).optional() });
const gradedHooks = ["beforeEach", "afterEach"] as const;

const reason = z.string().trim().min(1);
const exceptionSchema = z.union([
  z.strictObject({ file: z.string().min(1), case: z.string(), reason }),
  z.strictObject({ all: z.literal(true), reason }),
]);

function escapeCommand(value: string): string {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function annotation(file: string, title: string, message: string): string {
  const path = escapeCommand(file).replaceAll(":", "%3A").replaceAll(",", "%2C");
  return `::error file=${path}::${escapeCommand(title)}: ${escapeCommand(message)}\n`;
}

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
      if (selected.length === 0) {
        const message = `Exception in ${sha} matches no listed case: ${value}`;
        annotateException(message, exception);
        throw new Error(message);
      }
      for (const test of selected) exceptions.set(test, "all" in exception ? `all cases: ${exception.reason}` : exception.reason);
    }
  }
  return exceptions;
}

function annotateException(message: string, exception?: z.infer<typeof exceptionSchema>): void {
  process.stdout.write(exception && "file" in exception
    ? annotation(exception.file, exception.case, message)
    : annotation("scripts/test/red-on-base-proof.ts", "Red-On-Base-Exception", message));
}

function parseException(value: string, sha: string) {
  try {
    return exceptionSchema.parse(JSON.parse(value));
  } catch (cause) {
    const message = `Malformed Red-On-Base-Exception in ${sha}`;
    annotateException(message);
    throw new Error(message, { cause });
  }
}

function prepareBase(plan: ProofPlan, baseRoot: string): void {
  const paths = plan.run.map(file => file.file);
  if (paths.length > 0) plan.git("-C", baseRoot, "--literal-pathspecs", "restore", `--source=${plan.after}`, "--worktree", "--", ...paths);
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

function observedState(test: TestCase): BaseOutcome {
  const { state } = test.result();
  if (state !== "failed") return state;
  const hooks = hookStates.parse(Reflect.get(test, "task")).result?.hooks ?? {};
  const broken = gradedHooks.filter(hook => hooks[hook] !== undefined && hooks[hook] !== "pass");
  return broken.length > 0 ? `hook-failed (${broken.join(", ")})` : state;
}

function firstLine(message: string): string {
  return message.split("\n")[0].trim();
}

function recordResults(result: TestRunResult, byId: Map<string, ProofCase>, { results: states, missing }: ProofOutcome): void {
  const observed = new Map<string, BaseOutcome>();
  for (const module of result.testModules) {
    for (const test of module.children.allTests()) {
      observed.set(test.id, module.errors().length > 0 ? `module-error: ${firstLine(module.errors()[0].message)}` : observedState(test));
    }
  }
  for (const [id, declaration] of byId) {
    const statuses = states.get(declaration) ?? [];
    if (!observed.has(id)) {
      process.stderr.write(`Missing base result for ${id} (${declaration.title})\n`);
      missing.set(declaration, [...(missing.get(declaration) ?? []), id]);
    }
    statuses.push(observed.get(id) ?? "pending");
    states.set(declaration, statuses);
  }
  requireNoUnhandledErrors(result);
}

function requireNoUnhandledErrors(result: TestRunResult): void {
  for (const error of result.unhandledErrors) {
    const path = error !== null && typeof error === "object" && "VITEST_TEST_PATH" in error ? error.VITEST_TEST_PATH : undefined;
    const location = typeof path === "string" ? ` in ${relative(process.cwd(), path).replaceAll("\\", "/")}` : "";
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const detail = cause instanceof Error ? firstLine(cause.message) + " " : "";
    process.stderr.write(`Error: unhandled during red-on-base${location}: ${detail}${JSON.stringify(error)}\n`);
  }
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

async function runCases(baseRoot: string, plan: ProofPlan, proof: ProofOutcome): Promise<void> {
  const { createVitest } = await loadBaseVitest(baseRoot);
  const runner = await createVitest({ root: baseRoot, run: true, watch: false, includeTaskLocation: true,
    maxWorkers: 3, reporters: [], update: false });
  try {
    const projectOf = (file: string) => runner.projects.find(project => project.matchesTestGlob(join(baseRoot, file)));
    for (const file of plan.changed) {
      if (!projectOf(file)) proof.uncollected.push(file);
    }
    const files = new Map<string, ProofFile>();
    const planned: TestSpecification[] = [];
    for (const file of plan.run) {
      const project = projectOf(file.file);
      if (!project) continue;
      files.set(join(baseRoot, file.file), file);
      planned.push(project.createSpecification(join(baseRoot, file.file)));
    }
    if (planned.length === 0) return;
    const collected = await runner.collectTests(planned);
    const { specs, byId } = selectedSpecs(collected.testModules.filter(module => module.errors().length === 0), files);
    requireNoUnhandledErrors(collected);
    for (const module of collected.testModules) {
      const file = files.get(module.moduleId);
      if (!file || module.errors().length === 0) continue;
      const outcome = `collect-failed: ${firstLine(module.errors()[0].message)}`;
      for (const test of file.cases) proof.results.set(test, [...(proof.results.get(test) ?? []), outcome]);
    }
    if (specs.length > 0) recordResults(await runner.runTestSpecifications(specs), byId, proof);
  } finally {
    await runner.close();
  }
}

function isRed(outcome: BaseOutcome): boolean {
  return outcome === "failed" || outcome.startsWith("collect-failed");
}

type ProofOutcome = { results: Map<ProofCase, BaseOutcome[]>; missing: Map<ProofCase, string[]>; uncollected: string[] };

function requiresFailure(statuses: BaseOutcome[]): boolean {
  return statuses.length === 0 || statuses.some(status => !isRed(status));
}

function report(plan: ProofPlan, exceptions: Map<ProofCase, string>, { results, missing, uncollected }: ProofOutcome) {
  const annotations: string[] = [];
  let failures = 0;
  const lines = [`## Red-on-base proof\n\nBase: ${plan.before}\n\n~~~text`];
  for (const { file, cases } of plan.run.filter(({ file }) => !uncollected.includes(file))) {
    for (const test of cases) {
      const statuses = results.get(test) ?? [];
      const exception = exceptions.get(test);
      const label = `${JSON.stringify(file)} · ${JSON.stringify(test.title)}`;
      const outcome = statuses.join(", ") || "not run";
      lines.push(`${label}: ${outcome}${exception ? `; exception: ${JSON.stringify(exception)}` : ""}`);
      for (const id of missing.get(test) ?? []) {
        annotations.push(annotation(file, test.title, `Missing base result for ${id}`));
      }
      if (!exception && requiresFailure(statuses)) {
        failures++;
        annotations.push(annotation(file, test.title, `requires a failing base result, got ${outcome}`));
        process.stderr.write(`Red-on-base requires a failing base result for ${label}, got ${outcome}.\n`);
      }
    }
  }
  if (plan.run.length === 0) lines.push("No runnable cases");
  for (const file of uncollected) {
    failures++;
    lines.push(`${JSON.stringify(file)}: ${uncollectedReason}`);
    process.stderr.write(`Red-on-base cannot grade ${JSON.stringify(file)}: ${uncollectedReason}.\n`);
  }
  for (const { file, reason: exclusion } of plan.excluded) lines.push(`${JSON.stringify(file)}: excluded (${exclusion})`);
  lines.push("~~~", "");
  return { annotations, summary: lines.join("\n"), exitCode: failures > 0 ? 1 : 0 };
}

async function runOnBase(plan: ProofPlan, proof: ProofOutcome): Promise<void> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "red-on-base-")));
  const baseRoot = join(directory, "tree");
  let added = false;
  try {
    plan.git("worktree", "add", "--detach", baseRoot, plan.before);
    added = true;
    prepareBase(plan, baseRoot);
    process.chdir(baseRoot);
    await runCases(baseRoot, plan, proof);
  } finally {
    process.chdir(plan.root);
    if (added) plan.git("worktree", "remove", "--force", baseRoot);
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function proveRedOnBase(plan: ProofPlan): Promise<number> {
  const outcome: ProofOutcome = { results: new Map(), missing: new Map(), uncollected: [] };
  let exceptions = new Map<ProofCase, string>();
  let completed = false;
  let exitCode: number;
  try {
    exceptions = readExceptions(plan);
    if (plan.changed.length > 0) await runOnBase(plan, outcome);
    completed = true;
  } finally {
    const result = report(plan, exceptions, completed ? outcome : { ...outcome, uncollected: [] });
    for (const file of outcome.uncollected) {
      result.annotations.push(annotation(file, "cannot grade", uncollectedReason));
    }
    exitCode = result.exitCode;
    if (!completed || exitCode !== 0) process.stdout.write(result.annotations.join(""));
    appendFileSync(plan.summaryPath, result.summary);
  }
  return exitCode;
}
