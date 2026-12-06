import { default as assert } from "node:assert/strict";
import { afterAll, describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { type BrowserDeadlineScheduler } from "../../../../src/backend/runtime/browser/browser-session-factory.js";
import { WorkerSessionManager, WorkerSessionClosureUnprovedError } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createBrowserSessionFactoryFixtures } from "../../../support/helpers/browser/session-factory-fixtures.js";
import { fixtureDuoCeremonyGate, fixtureDuoCeremonyGates } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { protectedSecretSource } from "../../../support/helpers/protected-secret-source.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const CLOCK = manualClock(new Date("2026-08-03T09:00:00.000Z"));
const WORKER_ID = WorkerIdSchema.parse("person-lookup-worker-1");
const FINGERPRINT = FingerprintSchema.parse("ab".repeat(32));
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

const NEVER_SCHEDULER: BrowserDeadlineScheduler = {
  schedule: () => ({ cancel: () => undefined }),
};

const { fakeLauncher, recordingBindings, withTempRuntime, factoryFor } =
  createBrowserSessionFactoryFixtures(CLOCK, SESSION_ID, NEVER_SCHEDULER);

const WORKFLOW_ID = WorkflowIdSchema.parse("person-lookup");

describe("worker browser session factory", () => {

  it("retains custody after the real factory launcher rejects without a context", async () => {
    await withTempRuntime(async ({ config }) => {
      const cause = new Error("uncertain launch failure");
      let launches = 0;
      const factory = factoryFor(config, {
        ...fakeLauncher(),
        launcher: { launch: async () => { launches += 1; throw cause; } },
      }, recordingBindings());
      const manager = new WorkerSessionManager({
        workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry, factory,
        clock: CLOCK, scheduler: new ManualScheduler(CLOCK),
        acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS, duoCeremony: await fixtureDuoCeremonyGates(CLOCK, undefined, profileFixtures.create),
      });
      manager.bindRunConfigFingerprint(FINGERPRINT);
      const acquire = () => manager.withDriver(
        { system: "ucpath", access: "read", session: "reuse-worker" }, "prod",
        new AbortController().signal, async () => assert.fail("unlaunched context cannot run"),
      );
      await assert.rejects(acquire(), error => error instanceof AggregateError
        && error.cause === cause && error.errors.includes(cause) && /closure is unproved/.test(error.message));
      await assert.rejects(manager.closeAll("worker-stop"), WorkerSessionClosureUnprovedError);
      await assert.rejects(manager.closeAll("worker-stop"), WorkerSessionClosureUnprovedError);
      await assert.rejects(acquire());
      await assert.rejects(factory.open({
        workerId: WORKER_ID, workflowId: WORKFLOW_ID, system: "ucpath", instance: "prod",
        configFingerprint: FINGERPRINT, acceptDownloads: false, exclusive: false,
        signal: new AbortController().signal, duoCeremony: await fixtureDuoCeremonyGate("ucpath", WORKER_ID, CLOCK),
      }));
      assert.equal(launches, 1, "uncertain profile stays reserved");
    });
  });

  it("poisons the manager's ownership when a failed setup cannot prove closure", async () => {
    await withTempRuntime(async ({ config }) => {
      const harness = fakeLauncher({ emitCloseEvent: false });
      const factory = factoryFor(
        config,
        harness,
        recordingBindings(),
        NEVER_SCHEDULER,
        protectedSecretSource(),
      );
      const manager = new WorkerSessionManager({
        workerId: WORKER_ID,
        workflowId: WORKFLOW_ID,
        stores: taskStoreRegistry,
        // The store's provider rejects (no credential); cleanup then cannot be
        // proven because this context never announces its close.
        factory,
        clock: CLOCK,
        scheduler: new ManualScheduler(CLOCK),
        acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
        duoCeremony: await fixtureDuoCeremonyGates(CLOCK, undefined, profileFixtures.create),
      });
      manager.bindRunConfigFingerprint(FINGERPRINT);
      await assert.rejects(
        manager.withDriver(
          { system: "ucpath", access: "read", session: "reuse-worker" },
          "prod",
          new AbortController().signal,
          async () => "must not run",
        ),
        (error: unknown) => error instanceof AggregateError
          && error.errors.some((failure: unknown) => failure instanceof Error
            && /ucpathUserId is missing/.test(failure.message))
          && error.errors.some((failure: unknown) => failure instanceof BrowserSessionClosureUnprovedError
            && failure.errors.some(cause => cause instanceof Error
              && /never emitted its context close event/.test(cause.message))),
      );
      assert.deepEqual(manager.activeSystems(), ["ucpath"], "an unprovable cleanup stays owned");
      await assert.rejects(
        manager.withDriver(
          { system: "ucpath", access: "read", session: "reuse-worker" },
          "prod",
          new AbortController().signal,
          async () => "must not run",
        ),
        /unresolved failed-close proof/,
      );
    });
  });
});
