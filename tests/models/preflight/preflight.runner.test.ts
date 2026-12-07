import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { describe, it } from "vitest";
import { executePreflightRunner, PreflightRunnerTimeoutError, type PreflightDeadlineScheduler } from "../../../src/models/preflight/preflight.js";
import { PreflightCheckIdSchema } from "../../../src/models/runtime/runtime-dependencies.js";
import { manualClock } from "../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-08-10T12:00:00-07:00"));
const CONFIG_VALID_CHECK = PreflightCheckIdSchema.parse("config.valid");
const NEVER_DEADLINE_SCHEDULER: PreflightDeadlineScheduler = Object.freeze({
  schedule: () => Object.freeze({ cancel: (): void => undefined }),
});

class ManualPreflightScheduler implements PreflightDeadlineScheduler {
  deadlineMonotonicMs: number | undefined;
  cancelled = false;
  #onDeadline: (() => void) | undefined;

  schedule(deadlineMonotonicMs: number, onDeadline: () => void) {
    this.deadlineMonotonicMs = deadlineMonotonicMs;
    this.#onDeadline = onDeadline;
    return {
      cancel: (): void => {
        this.cancelled = true;
      },
    };
  }

  fire(): void {
    const onDeadline = this.#onDeadline;
    if (onDeadline === undefined) throw new Error("no preflight deadline is scheduled");
    onDeadline();
  }
}

describe("preflight runner contract", () => {
  it("retains caller cancellation until actual detector settlement and rejects late health", async () => {
    const scheduler = new ManualPreflightScheduler();
    const controller = new AbortController();
    const began = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const cancelled = new Error("caller cancelled preflight");
    const execution = executePreflightRunner({
      check: CONFIG_VALID_CHECK,
      kind: "pure",
      async run({ signal }) {
        began.resolve(signal);
        await release.promise;
        return { check: "config.valid", state: "healthy", summary: "late health" };
      },
    }, controller.signal, CLOCK, scheduler);
    const signal = await began.promise;
    let settled = false;
    void execution.then(() => { settled = true; }, () => { settled = true; });
    controller.abort(cancelled);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(signal.aborted, true);
    assert.equal(settled, false);
    assert.equal(scheduler.cancelled, false, "the owned detector still has an active deadline");
    release.resolve();
    await assert.rejects(execution, (error) => error === cancelled);
    assert.equal(scheduler.cancelled, true, "actual settlement disarms the detector deadline");
  });

  it("refuses a schema-valid observation for a different registered check", async () => {
    await assert.rejects(executePreflightRunner({
      check: CONFIG_VALID_CHECK,
      kind: "pure",
      async run() {
        return { check: "runtime.compatibility", state: "healthy", summary: "wrong registered check" };
      },
    }, new AbortController().signal, CLOCK, NEVER_DEADLINE_SCHEDULER),
    /preflight runner config\.valid returned observation for runtime\.compatibility/);
  });

  it("executes an injected detector through the registered runner contract before report projection", async () => {
    const controller = new AbortController();
    const observation = await executePreflightRunner({
      check: CONFIG_VALID_CHECK,
      kind: "pure",
      async run(context) {
        assert.equal(context.timeoutMs, 1_000);
        assert.equal(context.redaction, "safe-summary");
        assert.equal(context.deadlineMonotonicMs, CLOCK.monotonicMs() + 1_000);
        return { check: "config.valid", state: "healthy", summary: "config parsed" };
      },
    }, controller.signal, CLOCK, NEVER_DEADLINE_SCHEDULER);
    assert.equal(observation.state, "healthy");
    await assert.rejects(executePreflightRunner({
      check: CONFIG_VALID_CHECK,
      kind: "io",
      async run() {
        return { check: "config.valid", state: "healthy", summary: "wrong runner kind" };
      },
    }, controller.signal, CLOCK, NEVER_DEADLINE_SCHEDULER), /kind io does not match pure/);
  });

  it("aborts at the registered monotonic timeout, awaits runner settlement, and rejects a later healthy return", async () => {
    const clock = manualClock(new Date("2026-08-10T12:00:00-07:00"), 700);
    const scheduler = new ManualPreflightScheduler();
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let runnerSignal: AbortSignal | undefined;
    const execution = executePreflightRunner({
      check: CONFIG_VALID_CHECK,
      kind: "pure",
      async run(context) {
        runnerSignal = context.signal;
        began.resolve();
        await release.promise;
        return { check: "config.valid", state: "healthy", summary: "late healthy answer" };
      },
    }, new AbortController().signal, clock, scheduler);
    await began.promise;
    assert.equal(scheduler.deadlineMonotonicMs, 1_700);

    let settled = false;
    void execution.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    scheduler.fire();
    await Promise.resolve();
    assert.equal(runnerSignal?.aborted, true);
    assert.equal(settled, false, "timeout cancellation must not detach a still-running detector");

    release.resolve();
    await assert.rejects(execution, (error: unknown) => error instanceof PreflightRunnerTimeoutError
      && error.message === "preflight runner config.valid exceeded its registered 1000ms timeout"
      && error.check === CONFIG_VALID_CHECK && error.timeoutMs === 1_000);
    assert.equal(scheduler.cancelled, true);
  });
});
