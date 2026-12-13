import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Reporter, SerializedError, TestCase, TestModule, TestSuite, Vitest } from "vitest/node";
import { z } from "zod";

export type { TestCase, TestRunResult, TestSpecification } from "vitest/node";

const reportSchema = z.strictObject({
  testResults: z.array(z.discriminatedUnion("status", [
    z.strictObject({ name: z.string().min(1), status: z.literal("passed"), error: z.null() }),
    z.strictObject({ name: z.string().min(1), status: z.literal("failed"), error: z.string().min(1) }),
  ])),
  skipped: z.array(z.string().min(1)),
  caseErrors: z.array(z.strictObject({ name: z.string().min(1), error: z.string().min(1) })),
  runErrors: z.array(z.string().min(1)),
});
const skipListSchema = z.array(z.strictObject({
  file: z.string().startsWith("tests/"), title: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
}));
type SkipList = ReadonlyMap<string, ReadonlyMap<string, string>>;
const crashedFiles = /^Worker exited unexpectedly .* while running test files? (.+)$/u;
export type ReportRow = z.infer<typeof reportSchema>["testResults"][number];

const proofRunner = `import { TestRunner } from "vitest";
    import { AsyncLocalStorage } from "node:async_hooks";
    const active = new AsyncLocalStorage();
    globalThis[Symbol.for("relay.proof.handler")] = value => typeof value !== "function" ? value : new Proxy(value, {
      get(target, key, receiver) {
        return key === "toString" ? target.toString.bind(target) : Reflect.get(target, key, receiver);
      },
      async apply(target, receiver, args) {
        const observation = active.getStore();
        if (!observation) return Reflect.apply(target, receiver, args);
        observation.entries++;
        try {
          return await Reflect.apply(target, receiver, args);
        } catch (error) {
          observation.error = error;
          throw error;
        }
      },
    });
    export default class ProofRunner extends TestRunner {
      onBeforeRunTask(test) {
        test.retry = 0;
        test.repeats = 0;
        test.meta.relayCallbackFailed = false;
        return super.onBeforeRunTask(test);
      }
      async runTask(test) {
        const callback = TestRunner.getTestFn(test);
        if (!callback) throw new Error("Missing Vitest callback");
        const observation = { entries: 0 };
        try {
          await active.run(observation, callback);
        } catch (error) {
          test.meta.relayCallbackFailed = observation.entries === 1 && Object.hasOwn(observation, "error")
            && Object.is(observation.error, error) && !test.result.errors?.length;
          throw error;
        }
      }
    }`;

function installProofRunner(runner: Vitest, baseRoot: string): void {
  const path = join(baseRoot, ".red-on-base-runner.mjs");
  writeFileSync(path, proofRunner, { flag: "wx" });
  for (const project of runner.projects) {
    if (project.config.runner) throw new Error(`Cannot observe callbacks in custom runner ${project.config.runner}`);
    project.config.runner = path;
  }
}

export async function loadVitest(baseRoot: string) {
  const parentURL = pathToFileURL(join(baseRoot, "package.json")).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier, specifier === "vitest/node" ? { ...context, parentURL } : context);
    },
  });
  try {
    const { createVitest, experimental_getRunnerTask } = await import("vitest/node");
    return { createVitest, installProofRunner, stateOf: (test: TestCase) => observedState(test, experimental_getRunnerTask) };
  } finally {
    hooks.deregister();
  }
}

export function projectFor(runner: Vitest, path: string) {
  const matches = runner.projects.filter(project => project.matchesTestGlob(path));
  if (matches.length > 1) throw new Error(`Multiple Vitest projects collect ${path}`);
  return matches[0];
}

export function modulesOf(result: { testModules: readonly TestModule[] }) {
  const modules = new Set<string>();
  const ids = new Set<string>();
  return result.testModules.map(module => {
    const name = module.moduleId;
    if (modules.has(name)) throw new Error(`Vitest reported a duplicate file: ${name}`);
    modules.add(name);
    const tests = [...module.children.allTests()];
    for (const test of tests) {
      if (ids.has(test.id)) throw new Error(`Vitest reported a duplicate test in ${name}: ${test.id}`);
      ids.add(test.id);
    }
    return { module, tests, error: module.errors()[0]?.message };
  });
}

type RunnerTask = typeof import("vitest/node").experimental_getRunnerTask;

function observedState(test: TestCase, task: RunnerTask): string {
  const result = test.result();
  const broken: string[] = [];
  let error: string | undefined;
  let current: TestCase | TestSuite | TestModule = test;
  for (;;) {
    const hooks = task(current).result?.hooks;
    for (const [name, state] of Object.entries(hooks ?? {})) {
      if (state !== "pass") broken.push(name);
    }
    if (current.type !== "test") {
      const first = current.errors()[0];
      if (first) error = `${current.type}-error: ${first.message.split("\n")[0].trim()}`;
    }
    if (current.type === "module") break;
    current = current.parent;
  }
  if (broken.length) return `ambiguous: hook-failed (${broken.join(", ")})`;
  if (error) return `ambiguous: ${error}`;
  if (result.state === "failed" && (result.errors.length !== 1 || Reflect.get(test.meta(), "relayCallbackFailed") !== true)) {
    return "ambiguous";
  }
  return result.state;
}

export function readReport(report: string, files: readonly string[], root: string): ReportRow[] {
  const { testResults, runErrors, caseErrors, skipped } = reportSchema.parse(JSON.parse(readFileSync(report, "utf8")));
  if (skipped.length) process.stdout.write(`Vitest: ${skipped.length} skipped (platform)\n${skipped.join("\n")}\n`);
  const pathOf = (name: string) => relative(root, resolve(root, name.replaceAll("\\", "/"))).replaceAll("\\", "/");
  const selected = new Set(files);
  const rows = new Map<string, ReportRow>();
  for (const row of testResults) {
    const path = pathOf(row.name);
    if (!selected.has(path)) throw new Error(`Vitest reported an unselected file: ${path}`);
    if (rows.has(path)) throw new Error(`Vitest reported a duplicate file: ${path}`);
    rows.set(path, row);
  }
  const red = new Map([...rows].flatMap(([path, row]) => row.status === "failed" ? [[path, row.error.split("\n")[0]]] : []));
  const errors = [...runErrors, ...caseErrors.map(({ name, error }) => `${pathOf(name)}: ${error}`)];
  if (runErrors.length || caseErrors.some(({ name }) => !red.has(pathOf(name)))) {
    const redRows = [...red].map(([path, error]) => `\n${path}: ${error}`).join("");
    throw new Error(`Vitest reported ${errors.length} run error(s):\n${errors.join("\n")}${redRows && `\nRed files:${redRows}`}`);
  }
  if (errors.length) process.stderr.write(`Vitest reported ${errors.length} error(s) in red files:\n${errors.join("\n")}\n`);
  return files.map(path => {
    const row = rows.get(path);
    if (!row) throw new Error(`Vitest reported no result for ${path}`);
    return row;
  });
}

function readSkipList(root: string): SkipList {
  const list = new Map<string, Map<string, string>>();
  const entries = skipListSchema.parse(JSON.parse(readFileSync(join(root, "scripts/test/platform-skips.json"), "utf8")));
  for (const { file, title, platform } of entries) {
    let titles = list.get(file);
    if (!titles) list.set(file, titles = new Map<typeof title, typeof platform>());
    if (titles.has(title)) throw new Error(`Duplicate platform skip: ${file}: ${title}`);
    titles.set(title, platform);
  }
  return list;
}

function firstError(errors: readonly SerializedError[]): string | undefined {
  const error = errors.find(candidate => candidate.stack || candidate.message);
  return error?.stack || error?.message;
}

function taskError(task: TestModule | TestSuite | TestCase): string | undefined {
  if (task.type === "test") {
    const result = task.result();
    return result.state === "failed" ? firstError(result.errors) : undefined;
  }
  const ownError = firstError(task.errors());
  if (ownError) return ownError;
  for (const child of task.children) {
    const error = taskError(child);
    if (error) return error;
  }
  return undefined;
}

function causeChain(error: SerializedError): SerializedError[] {
  return error.cause ? [error, ...causeChain(error.cause)] : [error];
}

function erroredFiles(error: SerializedError): string[] {
  const path = error["VITEST_TEST_PATH"];
  if (typeof path === "string") return [path];
  const crash = causeChain(error).map(link => crashedFiles.exec(link.message)?.[1]).find(files => files !== undefined);
  return crash === undefined ? [] : crash.split(", ");
}

function unhandledText(error: SerializedError): string {
  return causeChain(error).map(link => `${link.name ?? "Error"}: ${link.message}`).join("\nCaused by: ");
}

function hookBlocked(task: RunnerTask, current: TestSuite | TestModule): boolean {
  const hooks = task(current).result?.hooks;
  if ((["beforeAll", "aroundAll"] as const).some(name => ![undefined, "pass"].includes(hooks?.[name]))) return true;
  return current.type !== "module" && hookBlocked(task, current.parent);
}

function caseError(test: TestCase, task: RunnerTask, platform: string | undefined): string | undefined {
  const { state } = test.result();
  const idle = state === "skipped" || state === "pending";
  if (platform !== undefined && platform !== process.platform) {
    return idle ? undefined : `${state} on ${process.platform}, listed for ${platform}`;
  }
  if (idle) return hookBlocked(task, test.parent) ? undefined : state;
  const outcome = observedState(test, task);
  return outcome === "passed" || test.module.state() === "failed" ? undefined : outcome;
}

type Grades = { skipped: string[]; caseErrors: { name: string; error: string }[] };

function checkTests(module: TestModule, tests: TestCase[], context: { task: RunnerTask; skips: SkipList }, grades: Grades): void {
  const file = relative(process.cwd(), module.moduleId).replaceAll("\\", "/");
  const listed = context.skips.get(file);
  const collected = new Set<string>();
  for (const test of tests) {
    collected.add(test.fullName);
    const platform = listed?.get(test.fullName);
    const error = caseError(test, context.task, platform);
    if (error !== undefined) grades.caseErrors.push({ name: module.moduleId, error: `${test.fullName}: ${error}` });
    else if (platform !== undefined && platform !== process.platform) grades.skipped.push(`${file}: ${test.fullName}`);
  }
  if (listed) for (const [title, platform] of listed) {
    if (!collected.has(title)) grades.caseErrors.push({ name: module.moduleId, error: `${title}: listed for ${platform}, not collected` });
  }
}

function runReport(testModules: readonly TestModule[], unhandledErrors: readonly SerializedError[], context: { task: RunnerTask; skips: SkipList }) {
  const rows = new Map<string, ReportRow>();
  const unfinished = new Map<string, string>();
  const runErrors: string[] = [];
  const grades: Grades = { skipped: [], caseErrors: [] };
  for (const { module, tests } of modulesOf({ testModules })) {
    const name = module.moduleId;
    const state = module.state();
    if (["failed", "passed", "skipped"].includes(state)) checkTests(module, tests, context, grades);
    if (state === "failed") {
      const error = taskError(module);
      if (!error) runErrors.push(`Vitest reported ${name} failed without an error`);
      else rows.set(name, { name, status: "failed", error });
    } else if ((state === "passed" || state === "skipped") && tests.length) {
      rows.set(name, { name, status: "passed", error: null });
    } else unfinished.set(name, state === "passed" ? "no collected tests" : state);
  }
  for (const error of unhandledErrors) {
    const files = erroredFiles(error);
    if (!files.length) runErrors.push(unhandledText(error));
    for (const name of files) {
      unfinished.delete(name);
      if (rows.get(name)?.status !== "failed") rows.set(name, { name, status: "failed", error: unhandledText(error) });
    }
  }
  for (const [name, state] of unfinished) runErrors.push(`Vitest did not finish ${name}: ${state}`);
  return { testResults: [...rows.values()], runErrors, ...grades };
}

export async function writeVitestReport(args: readonly string[], projects: string[]) {
  const [report, ...files] = args;
  if (!report || files.length === 0) throw new Error("Vitest needs a report path and selected files");
  const skips = readSkipList(process.cwd());
  const { createVitest, experimental_getRunnerTask } = await import("vitest/node");
  const reporter: Reporter = {
    onTestRunEnd(testModules, unhandledErrors, reason) {
      if (reason === "interrupted") return;
      writeFileSync(report, JSON.stringify(runReport(testModules, unhandledErrors, { task: experimental_getRunnerTask, skips })));
    },
  };
  const runner = await createVitest({ run: true, watch: false, allowOnly: false,
    project: projects, maxWorkers: 3, passWithNoTests: false, reporters: ["verbose", reporter] });
  try {
    await runner.standalone();
    const specs = files.map(file => {
      const path = resolve(file);
      const project = projectFor(runner, path);
      if (!project) throw new Error(`No Vitest project collects ${file}`);
      return project.createSpecification(path);
    });
    await runner.runTestSpecifications(specs);
  } finally {
    await runner.close();
  }
}
