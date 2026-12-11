export const runnerFile = "red-on-base-runner.mjs";
export const configFile = "red-on-base.vitest.config.mjs";
export const phaseKey = "redOnBasePhase";

export const runnerSource = `
import { TestRunner } from "vitest";

const phases = {
  "test.beforeEach": "setup",
  "test.callback": "callback",
  "test.afterEach": "teardown",
  "test.cleanup": "teardown",
};

function tag(error, phase) {
  if (error !== null && typeof error === "object") {
    Object.defineProperty(error, "${phaseKey}", { value: phase, enumerable: true, configurable: true, writable: true });
  }
  throw error;
}

export default class RedOnBaseRunner extends TestRunner {
  constructor(config) {
    super(config);
    const traced = this.trace;
    this.trace = (name, attributes, callback) => {
      const phase = phases[name];
      if (!phase) return traced(name, attributes, callback);
      try {
        const result = traced(name, attributes, callback);
        return result instanceof Promise ? result.catch(error => tag(error, phase)) : result;
      } catch (error) {
        return tag(error, phase);
      }
    };
  }
}
`;

export function configSource(runnerPath: string): string {
  return `
import base from "./vitest.config.ts";

if (!Array.isArray(base.test?.projects)) throw new Error("The base Vitest config defines no projects");

export default {
  ...base,
  test: {
    ...base.test,
    projects: base.test.projects.map(project => ({
      ...project,
      test: { ...project.test, runner: ${JSON.stringify(runnerPath)} },
    })),
  },
};
`;
}
