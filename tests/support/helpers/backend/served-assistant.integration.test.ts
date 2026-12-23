import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it, onTestFinished } from "vitest";
import { StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { closeAtStep, discoverSteps, type HoldDependency } from "../interleaving-harness.js";
import { notificationFirstPasses } from "../dashboard/notification-first-passes.js";
import { startServedAssistant, withServedAssistant, type ServedAssistantFixture } from "./served-assistant.js";

const phases = {
  setup: ["create profile", "create account transport", "sign in", "account callback", "authorization completion", "compose dashboard"],
  readiness: ["storage health readiness"],
  release: ["close dashboard runtime", "close account transport", "close profile"],
};

function seedFreshHealth({ database }: ServedAssistantFixture["context"], clock: ServedAssistantFixture["clock"]) {
  const at = clock.now().toISOString();
  database.withAuthorityTransaction(repos => {
    for (const concern of StorageHealthConcernSchema.options) {
      if (concern === "outbox-stalled") continue;
      repos.notificationHealth.put({ concern, observedAt: at, createdAt: at, occurrence: 0, active: false, samples: [] });
    }
  });
}

function settledBeforeNext(run: () => Promise<void>) {
  const running = run();
  onTestFinished(async () => { await Promise.allSettled([running]); });
  return running;
}

function assistantScenario(phase: string, steps: readonly string[], wrap: HoldDependency) {
  const originalFetch = globalThis.fetch;
  const observed: string[] = [];
  const hold: HoldDependency = (name, dependency) => {
    if (!steps.includes(name)) return dependency;
    observed.push(name);
    return wrap(name, dependency);
  };
  let fixture: ServedAssistantFixture | undefined;
  let finish: (() => Promise<void>) | undefined;
  const heldAtFinish: string[] = [];
  return {
    async open() {
      finish = startServedAssistant({ hold, beforeDashboard: phase === "readiness" ? undefined : seedFreshHealth,
        body: async opened => { fixture = opened; } });
      await finish();
      assert.deepEqual(observed, steps);
    },
    async close() {
      assert.ok(finish);
      await finish();
      assert.ok(fixture, "fixture body must settle before finish");
      if (existsSync(fixture.profile.workspace)) heldAtFinish.push("profile workspace");
      if (globalThis.fetch !== originalFetch) heldAtFinish.push("fetch probe");
    },
    stillHeld: () => heldAtFinish,
    dispose: () => finish?.(),
  };
}

describe.each(Object.entries(phases))("served assistant fixture %s", (phase, steps) => {
  const create = (wrap: HoldDependency) => assistantScenario(phase, steps, wrap);

  it.each(steps.map((name, index) => ({ name, step: index + 1 })))("finishes at the $name await", ({ name, step }) =>
    settledBeforeNext(() => closeAtStep(create, step, name)), 75_000);

  it("reaches every await in order and then starts a successor", () => settledBeforeNext(async () => {
    assert.deepEqual(await discoverSteps(create), steps);
    await withServedAssistant(async () => {});
  }), 75_000);
});

it("completes health on the first pass and releases a failed assistant fixture for its successor", () => settledBeforeNext(async () => {
  const firstPass = notificationFirstPasses()();
  const hold: HoldDependency = (name, dependency) => async (...args) => {
    if (name === "storage health readiness") assert.equal(await firstPass, "completed");
    return dependency(...args);
  };
  const failure = new Error("assistant body failed");
  const finish = startServedAssistant({ hold, body: async () => { throw failure; } });
  await assert.rejects(finish(), (error: unknown) => error instanceof AggregateError
    && error.cause === failure && error.errors.length === 1);
  await withServedAssistant(async () => {});
}), 75_000);
