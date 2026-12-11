import { TestRunner } from "vitest";
import type { RunnerTestCase } from "vitest";

const phases = new Map([
  ["test.beforeEach", "setup"],
  ["test.callback", "callback"],
  ["test.afterEach", "teardown"],
  ["test.cleanup", "teardown"],
]);

export default class RedOnBaseRunner extends TestRunner {
  private record: { ran: string[]; failed: string[]; concurrent: boolean } | undefined;

  override onBeforeTryTask(test: RunnerTestCase, options: Parameters<TestRunner["onBeforeTryTask"]>[1]): void {
    this.record = { ran: [], failed: [], concurrent: Boolean(test.concurrent) };
    test.meta.redOnBase = this.record;
    super.onBeforeTryTask(test, options);
  }

  trace(name: string, attributes: unknown, callback?: () => unknown): unknown {
    const run = typeof attributes === "function" ? attributes as () => unknown : callback;
    if (!run) throw new Error(`Missing trace callback for ${name}`);
    const phase = phases.get(name);
    const record = this.record;
    if (!phase || !record) return run();
    record.ran.push(phase);
    const fail = (error: unknown): never => {
      record.failed.push(phase);
      throw error;
    };
    try {
      const result = run();
      return result instanceof Promise ? result.catch(fail) : result;
    } catch (error) {
      return fail(error);
    }
  }
}
