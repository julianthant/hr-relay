import { default as assert } from "node:assert/strict";
import { afterAll, describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { type WorkerBrowserSessionFactory, type WorkerSessionEvent } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { WorkerSessionManager, WorkerSessionClosureUnprovedError } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createWorkerSessionManagerTestWorld } from "../../../support/helpers/backend/worker-session-manager-world.js";
import { fixtureDuoCeremonyGates } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { WORKER_ID, WORKFLOW_ID, RUN_FINGERPRINT, sessionFactory, manager } = createWorkerSessionManagerTestWorld(profileFixtures.create);

const SIGNAL = new AbortController().signal;
const OTHER_FINGERPRINT = FingerprintSchema.parse("2".repeat(64));

const UCPATH_REUSE = {
  system: "ucpath" as const,
  access: "read" as const,
  session: "reuse-worker" as const,
};

describe("worker browser sessions", () => {
  it("keeps an exclusive session poisoned when the close proof omits identity-lease release", async () => {
    const harness = sessionFactory({ omitExclusiveRelease: true }), events: WorkerSessionEvent[] = [];
    const sessions = await manager(harness, events);
    const need = { system: "onbase", access: "read", session: "reuse-worker", exclusive: true } as const;
    await sessions.withDriver(need, "prod", SIGNAL, { operation: async () => undefined });
    await assert.rejects(sessions.closeAll("worker-stop"), error => error instanceof WorkerSessionClosureUnprovedError
      && error.errors.some(cause => cause instanceof Error && /exclusive identity-lease release/u.test(cause.message)));
    assert.equal(events.some(event => event.type === "browser-session:close"), false);
    await assert.rejects(sessions.withDriver(need, "prod", SIGNAL, { operation: async () => assert.fail("poisoned session cannot run") }));
    assert.equal(harness.opens(), 1);
  });

  it("proves an authored fresh boundary closes before starting the replacement", async () => {
    const harness = sessionFactory();
    const events: WorkerSessionEvent[] = [];
    const sessions = await manager(harness, events);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "first" });
    await sessions.withDriver(
      { ...UCPATH_REUSE, session: "fresh" },
      "prod",
      SIGNAL,
      { operation: async () => "second" },
    );
    assert.equal(harness.opens(), 2);
    const relevant = events.filter(({ type }) => type !== "browser-session:reset");
    assert.deepEqual(relevant.map(({ type }) => type), [
      "browser-session:start",
      "browser-session:close",
      "browser-session:start",
    ]);
    assert.equal(
      relevant[1]?.type === "browser-session:close" ? relevant[1].reason : undefined,
      "fresh-boundary",
    );
    assert.notEqual(relevant[0]?.sessionId, relevant[2]?.sessionId);
  });

  it("requires a bound run config fingerprint before any driver lease", async () => {
    const harness = sessionFactory();
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: harness.factory,
      clock: manualClock(new Date("2026-08-02T18:00:00.000Z")),
      scheduler: new ManualScheduler(manualClock(new Date("2026-08-02T18:00:00.000Z"))),
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(undefined, undefined, profileFixtures.create),
    });
    await assert.rejects(
      sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "must not run" }),
      /requires the claimed run's bound config fingerprint/,
    );
    assert.equal(harness.opens(), 0);
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    assert.throws(
      () => sessions.bindRunConfigFingerprint(OTHER_FINGERPRINT),
      /already has a bound run config fingerprint/,
    );
    sessions.releaseRunConfigFingerprint();
    assert.throws(
      () => sessions.releaseRunConfigFingerprint(),
      /no bound run config fingerprint to release/,
    );
  });

  it("reuses only on an exact fingerprint match and proves the boundary on drift", async () => {
    const harness = sessionFactory();
    const events: WorkerSessionEvent[] = [];
    const sessions = await manager(harness, events);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "first" });
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "same-run-reuse" });
    assert.equal(harness.opens(), 1);

    sessions.releaseRunConfigFingerprint();
    sessions.bindRunConfigFingerprint(OTHER_FINGERPRINT);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "next-run" });
    assert.equal(harness.opens(), 2);
    assert.equal(harness.logins(), 2);
    const relevant = events.filter(({ type }) => type !== "browser-session:reset");
    assert.deepEqual(relevant.map(({ type }) => type), [
      "browser-session:start",
      "browser-session:close",
      "browser-session:start",
    ]);
    assert.equal(
      relevant[1]?.type === "browser-session:close" ? relevant[1].reason : undefined,
      "fresh-boundary",
    );
    assert.notEqual(relevant[0]?.sessionId, relevant[2]?.sessionId);
  });

  it("treats a changed resolved instance as identity drift, not silent reuse", async () => {
    const harness = sessionFactory();
    const events: WorkerSessionEvent[] = [];
    const sessions = await manager(harness, events);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "prod-run" });
    sessions.releaseRunConfigFingerprint();
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await sessions.withDriver(UCPATH_REUSE, "test", SIGNAL, { operation: async () => "test-run" });
    assert.equal(harness.opens(), 2);
    const closes = events.filter((event) => event.type === "browser-session:close");
    assert.deepEqual(closes.map((event) => event.reason), ["fresh-boundary"]);
  });

  it("treats a changed browser presentation as identity drift, not silent reuse", async () => {
    const harness = sessionFactory();
    const events: WorkerSessionEvent[] = [];
    const sessions = await manager(harness, events);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "headless-run" });
    sessions.releaseRunConfigFingerprint();
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT, "headed");
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "headed-run" });
    assert.equal(harness.opens(), 2);
    assert.deepEqual(
      events.filter((event) => event.type === "browser-session:close").map((event) => event.reason),
      ["fresh-boundary"],
    );
  });

  it("admits a legacy headless resource only at the configured default, never for a headed run", async () => {
    const harness = sessionFactory();
    const legacy: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      async open(input) {
        const resource = await harness.factory.open(input);
        const { browserMode: _browserMode, ...withoutMode } = resource;
        return withoutMode;
      },
    };
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: legacy,
      clock: manualClock(new Date("2026-08-02T18:00:00.000Z")),
      scheduler: new ManualScheduler(manualClock(new Date("2026-08-02T18:00:00.000Z"))),
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(undefined, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "legacy-headless" });
    sessions.releaseRunConfigFingerprint();
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT, "headed");
    await assert.rejects(
      sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "must not run" }),
      /mismatched launch options/,
    );
    assert.equal(harness.opens(), 2, "headed identity drift must force a fresh acquisition before refusing its missing echo");
  });

  it("refuses a factory resource that echoes a different fingerprint", async () => {
    const harness = sessionFactory();
    const forging: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      async open(input) {
        const resource = await harness.factory.open(input);
        return { ...resource, configFingerprint: OTHER_FINGERPRINT };
      },
    };
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: forging,
      clock: manualClock(new Date("2026-08-02T18:00:00.000Z")),
      scheduler: new ManualScheduler(manualClock(new Date("2026-08-02T18:00:00.000Z"))),
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(undefined, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await assert.rejects(
      sessions.withDriver(UCPATH_REUSE, "prod", SIGNAL, { operation: async () => "must not run" }),
      /mismatched launch options/,
    );
  });
});
