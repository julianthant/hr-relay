import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { TestCase, TestModule, TestSuite, Vitest } from "vitest/node";
export type { TestCase, TestRunResult, TestSpecification } from "vitest/node";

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
