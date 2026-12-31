import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { it } from "vitest";
import { StorageHealthConcernSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { walkFinishSteps, type HoldDependency } from "../interleaving-harness.js";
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

it.each(Object.entries(phases))("finishes the served assistant fixture at every %s await", async (phase, steps) => {
  const originalFetch = globalThis.fetch;
  let fixture: ServedAssistantFixture | undefined;
  await walkFinishSteps(steps, hold => startServedAssistant({
    hold,
    beforeDashboard: phase === "readiness" ? undefined : seedFreshHealth,
    body: async opened => { fixture = opened; },
  }));
  assert.ok(fixture, "fixture body must settle before finish");
  assert.equal(existsSync(fixture.profile.workspace), false, "profile workspace still held");
  assert.equal(globalThis.fetch, originalFetch, "fetch probe still held");
  await withServedAssistant(async () => {});
}, 75_000);

it("completes health on the first pass and releases a failed assistant fixture for its successor", async () => {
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
}, 75_000);
