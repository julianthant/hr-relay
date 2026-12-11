export const runnerFile = "red-on-base-runner.mjs";
export const phaseKey = "redOnBase";

export const runnerSource = `
import { TestRunner } from "vitest";

const phases = {
  "test.beforeEach": "setup",
  "test.callback": "callback",
  "test.afterEach": "teardown",
  "test.cleanup": "teardown",
};

export default class RedOnBaseRunner extends TestRunner {
  constructor(config) {
    super(config);
    const traced = this.trace;
    this.trace = (name, attributes, callback) => {
      const phase = phases[name];
      const test = this.workerState.current;
      if (!phase || test?.type !== "test") return traced(name, attributes, callback);
      const record = test.meta.${phaseKey} ??= { ran: [], failed: [], concurrent: Boolean(test.concurrent) };
      record.ran.push(phase);
      const fail = error => {
        record.failed.push(phase);
        throw error;
      };
      try {
        const result = traced(name, attributes, callback);
        return result instanceof Promise ? result.catch(fail) : result;
      } catch (error) {
        return fail(error);
      }
    };
  }

  onBeforeTryTask(test, options) {
    delete test.meta.${phaseKey};
    return super.onBeforeTryTask(test, options);
  }
}
`;
