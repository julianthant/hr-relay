import assert from "node:assert/strict";
import { setImmediate } from "node:timers";
import { describe, it } from "vitest";
import { createPreflightAuthority, requiredPreflightChecks, type PreflightDeadlineScheduler } from "../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS, PreflightCheckIdSchema } from "../../../src/models/runtime/runtime-dependencies.js";
import { manualClock } from "../../../src/rules/time/clock.js";

const CLOCK = manualClock(new Date("2026-08-10T12:00:00-07:00"));
const CONFIG_FINGERPRINT = "a".repeat(64);
const DESCRIPTOR_FINGERPRINT = "b".repeat(64);
const NEVER_DEADLINE_SCHEDULER: PreflightDeadlineScheduler = Object.freeze({
  schedule: () => Object.freeze({ cancel: (): void => undefined }),
});

describe("preflight authority selection and settlement", () => {
  it("refuses missing selected runner membership before executing any detector", () => {
    assert.throws(() => createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      runners: [],
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    }), /no runner for selected checks: provider\.census/);
  });

  it("refuses a runner outside the selected dashboard registry", () => {
    const selected = requiredPreflightChecks(["dashboard.serve"]);

    assert.throws(() => createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      runners: [...selected, PreflightCheckIdSchema.parse("provider.census")].map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find((candidate) => candidate.id === check)?.runner ?? "pure",
        async run() {
          return { check, state: "healthy" as const, summary: `${check} healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    }), /extra runners: provider\.census/);
  });

  it("refuses duplicate detector ownership for one selected check", () => {
    const selected = requiredPreflightChecks(["dashboard.serve"]);
    const duplicated = [...selected, selected[0]].map((check) => {
      if (check === undefined) throw new Error("dashboard preflight selected no checks");
      return {
        check,
        kind: PREFLIGHT_CHECKS.find((candidate) => candidate.id === check)?.runner ?? "pure" as const,
        async run() {
          return { check, state: "healthy" as const, summary: `${check} healthy` };
        },
      };
    });

    assert.throws(() => createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      runners: duplicated,
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    }), /duplicate check runtime\.compatibility/);
  });

  it("serializes refreshes through one detector pass at a time", async () => {
    let release = (): void => undefined;
    let markStarted = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let executions = 0;
    let active = 0;
    let maximumActive = 0;
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["provider.census"],
      runners: [{
        check: PreflightCheckIdSchema.parse("provider.census"),
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === "provider.census")?.runner ?? "pure",
        async run() {
          executions += 1;
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          if (executions === 1) {
            markStarted();
            await gate;
          }
          active -= 1;
          return { check: "provider.census" as const, state: "healthy" as const, summary: "provider healthy" };
        },
      }],
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });

    const first = authority.refresh(new AbortController().signal);
    await started;
    const second = authority.refresh(new AbortController().signal);
    release();
    await Promise.all([first, second]);

    assert.equal(maximumActive, 1);
    assert.equal(executions, 2);
  });

  it("retains admission until every independently timed-out selected runner actually settles", async () => {
    const deadlines = new Set<() => void>();
    const configBegan = Promise.withResolvers<void>();
    const filesystemBegan = Promise.withResolvers<void>();
    const configRelease = Promise.withResolvers<void>();
    const filesystemRelease = Promise.withResolvers<void>();
    let executions = 0;
    const selected = requiredPreflightChecks(["dashboard.serve"]);
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      clock: CLOCK,
      scheduler: {
        schedule(_at, fire) {
          deadlines.add(fire);
          return { cancel: () => { deadlines.delete(fire); } };
        },
      },
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === check)?.runner ?? "pure",
        async run() {
          executions += 1;
          if (check === "config.valid") { configBegan.resolve(); await configRelease.promise; }
          if (check === "filesystem.health") { filesystemBegan.resolve(); await filesystemRelease.promise; }
          return { check, state: "healthy" as const, summary: "observed healthy" };
        },
      })),
    });
    const first = authority.refresh(new AbortController().signal);
    await Promise.all([configBegan.promise, filesystemBegan.promise]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(deadlines.size, 2);
    for (const deadline of deadlines) deadline();
    const second = authority.refresh(new AbortController().signal);
    let settled = false;
    void first.then(() => { settled = true; }, () => { settled = true; });
    configRelease.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(executions, selected.length, "the second pass cannot start while one sibling remains");
    filesystemRelease.resolve();
    await assert.rejects(first, (error: unknown) => error instanceof AggregateError
      && error.errors.length === 2
      && error.errors[0] instanceof Error && /config.valid/u.test(error.errors[0].message)
      && error.errors[1] instanceof Error && /filesystem.health/u.test(error.errors[1].message));
    assert.equal((await second).results.every(({ status }) => status === "pass"), true);
    assert.equal(executions, selected.length * 2);
  });

  it("settles the complete selected registry before propagating failures in registry order", async () => {
    const requestedCapabilities = ["dashboard.serve"] as const;
    const selected = requiredPreflightChecks(requestedCapabilities);
    const primaryBegan = Promise.withResolvers<void>();
    const heldBegan = Promise.withResolvers<void>();
    const releaseHeld = Promise.withResolvers<void>();
    const primaryFailure = new Error("runtime identity failed");
    const secondaryFailure = new Error("config failed after release");
    const authority = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      descriptorFingerprint: DESCRIPTOR_FINGERPRINT,
      requestedCapabilities,
      runners: selected.map((check) => ({
        check,
        kind: PREFLIGHT_CHECKS.find(({ id }) => id === check)?.runner ?? "pure",
        async run() {
          if (check === "runtime.compatibility") {
            primaryBegan.resolve();
            throw primaryFailure;
          }
          if (check === "config.valid") {
            heldBegan.resolve();
            await releaseHeld.promise;
            throw secondaryFailure;
          }
          return { check, state: "healthy" as const, summary: `${check} observed healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });

    const refresh = authority.refresh(new AbortController().signal);
    await Promise.all([primaryBegan.promise, heldBegan.promise]);
    let settled = false;
    void refresh.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "a failed detector must not detach an unsettled sibling");
    releaseHeld.resolve();

    await assert.rejects(refresh, (error: unknown) => error instanceof AggregateError
      && error.cause === primaryFailure
      && error.errors.length === 2
      && error.errors[0] === primaryFailure
      && error.errors[1] === secondaryFailure);
  });

  it("records a check that misses its deadline or rejects with a kebab token when incomplete failures are admitted", async () => {
    const selected = requiredPreflightChecks(["dashboard.serve"]);
    const check = PreflightCheckIdSchema.parse("config.valid");
    const clock = manualClock(new Date("2026-08-10T12:00:00-07:00"), 700);
    const hung = (incompleteAsFailure: true | undefined) => {
      const deadlines = new Set<() => void>();
      const began = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const authority = createPreflightAuthority({
        configFingerprint: CONFIG_FINGERPRINT,
        requestedCapabilities: ["dashboard.serve"],
        ...(incompleteAsFailure === undefined ? {} : { incompleteAsFailure }),
        runners: selected.map(id => ({
          check: id,
          kind: PREFLIGHT_CHECKS.find(({ id: candidate }) => candidate === id)?.runner ?? "pure",
          async run() {
            if (id !== check) return { check: id, state: "healthy" as const, summary: `${id} healthy` };
            began.resolve();
            await release.promise;
            return { check: id, state: "healthy" as const, summary: "late healthy answer" };
          },
        })),
        clock,
        scheduler: {
          schedule(_at, onDeadline) {
            deadlines.add(onDeadline);
            return { cancel: () => { deadlines.delete(onDeadline); } };
          },
        },
      });
      return { authority, began, release, fire: () => { for (const deadline of deadlines) deadline(); } };
    };
    const admitted = hung(true);
    const refresh = admitted.authority.refresh(new AbortController().signal);
    await admitted.began.promise;
    admitted.fire();
    admitted.release.resolve();
    const report = await refresh;
    const row = report.results.find(result => result.check === check);
    assert.equal(row?.status, "fail");
    if (row?.status === "fail") assert.equal(row.summary, "check did not complete (timeout)");

    const rejected = hung(undefined);
    const refusal = rejected.authority.refresh(new AbortController().signal);
    await rejected.began.promise;
    rejected.fire();
    rejected.release.resolve();
    await assert.rejects(refusal, (error: unknown) => {
      const errors = error instanceof AggregateError ? error.errors : [error];
      return errors.some(item => item instanceof Error && /preflight runner config\.valid exceeded its registered/u.test(item.message));
    });

    const thrown = createPreflightAuthority({
      configFingerprint: CONFIG_FINGERPRINT,
      requestedCapabilities: ["dashboard.serve"],
      incompleteAsFailure: true,
      runners: selected.map(id => ({
        check: id,
        kind: PREFLIGHT_CHECKS.find(({ id: candidate }) => candidate === id)?.runner ?? "pure",
        async run() {
          if (id === check) throw new Error("foo-bar: x");
          return { check: id, state: "healthy" as const, summary: `${id} healthy` };
        },
      })),
      clock: CLOCK,
      scheduler: NEVER_DEADLINE_SCHEDULER,
    });
    const failed = await thrown.refresh(new AbortController().signal);
    const token = failed.results.find(result => result.check === check);
    assert.equal(token?.status, "fail");
    if (token?.status === "fail") assert.equal(token.summary, "check did not complete (foo-bar)");
  });
});
