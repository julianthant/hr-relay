import { default as assert } from "node:assert/strict";
import { afterAll, describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { type WorkerBrowserSessionFactory, type WorkerSessionEvent } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { WorkerSessionManager, WorkerSessionClosureUnprovedError } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { DuoTerminalRefusalError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../../src/workflow-kit/session.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createWorkerSessionManagerTestWorld } from "../../../support/helpers/backend/worker-session-manager-world.js";
import { fixtureDuoCeremonyGates } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { WORKER_ID, WORKFLOW_ID, RUN_FINGERPRINT, sessionFactory } = createWorkerSessionManagerTestWorld(profileFixtures.create);

const SIGNAL = new AbortController().signal;

describe("bounded browser-session acquisition", () => {
  const UCPATH_NEED = { system: "ucpath", access: "read", session: "reuse-worker" } as const;

  it("poison-closes a session whose non-cooperative login lands after the bound expired", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = sessionFactory();

    const stubborn: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      async open(input) {
        const resource = await base.factory.open(input);
        return {
          ...resource,
          authentication: {
            async authenticate(system: typeof input.system) {
              await gate;
              return resource.authentication.authenticate(system, {});
            },
          },
        };
      },
    };
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const events: WorkerSessionEvent[] = [];
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: stubborn,
      clock,
      scheduler,
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
      onEvent: (event) => events.push(event),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);

    const lease = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => "must not run" });
    const rejection = assert.rejects(lease, /timeouts\.sessionAcquireMs bound/);
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.pending()[0].fire();
    await rejection;

    release?.();
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sessions.activeSystems(), []);
    assert.deepEqual(
      events.filter((event) => event.type === "browser-session:close").map((event) => event.reason),
      ["poisoned"],
    );
  });

  it("shares one stale recovery claim and acquisition deadline across the Duo profile retry", async () => {
    const base = sessionFactory();
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const claims: (() => boolean)[] = [];
    const budgets: number[] = [];
    let attempts = 0;
    const factory: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      discardProfile: async () => ({ profileDirectory: "/fixture/profile" }),
      open: async input => {
        assert.ok(input.claimStaleRequestRecovery);
        assert.ok(input.acquisitionRemainingMs);
        claims.push(input.claimStaleRequestRecovery);
        budgets.push(input.acquisitionRemainingMs());
        const resource = await base.factory.open(input);
        return { ...resource, authentication: { authenticate: async () => {
          if (attempts++ === 0) {
            assert.equal(input.claimStaleRequestRecovery?.(), true);
            clock.advanceMonotonic(100);
            throw new DuoTerminalRefusalError("ucpath", "fixture refusal", "https://duosecurity.com/");
          }
          assert.equal(input.claimStaleRequestRecovery?.(), false);
          return "logged-in";
        } } };
      },
    };
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry, factory, clock,
      scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: { openGate: () => ({
        withCeremony: async () => { throw new Error("unused fixture ceremony"); },
        retainedForRecovery: () => true, dispose: () => undefined,
      }) },
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined });
    assert.equal(claims.length, 2);
    assert.equal(claims[0], claims[1]);
    assert.deepEqual(budgets, [FIXTURE_SESSION_ACQUIRE_MS, FIXTURE_SESSION_ACQUIRE_MS - 100]);
    await sessions.closeAll("worker-stop");
  });

  it("propagates a login diagnostic aggregate without poisoning proved closure", async () => {
    const base = sessionFactory();
    const failure = new AggregateError([new Error("login failed"), new Error("diagnostic failed")], "operation failed");
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async input => ({ ...await base.factory.open(input),
        authentication: { authenticate: async () => { throw failure; } } }) },
      clock, scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("login failed") }), error => error === failure);
    assert.equal(base.closes(), 1);
    await sessions.closeAll("worker-stop");
    await sessions.closeAll("worker-stop");
    assert.deepEqual(sessions.activeSystems(), []);
  });

  it("allows shutdown while pending login settles with an aggregate and proved closure", async () => {
    const base = sessionFactory();
    const failure = new AggregateError([new Error("login failed"), new Error("diagnostic failed")], "operation failed");
    let rejectLogin: (error: unknown) => void = () => assert.fail("login has not started");
    let loginStarted: () => void = () => undefined;
    const started = new Promise<void>(resolve => { loginStarted = resolve; });
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async input => ({ ...await base.factory.open(input), authentication: {
        authenticate: () => new Promise<never>((_resolve, reject) => { rejectLogin = reject; loginStarted(); }),
      } }) }, clock, scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    const acquisition = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("login failed") });
    const rejected = assert.rejects(acquisition, error => error === failure);
    await started;
    const closing = sessions.closeAll("worker-stop");
    rejectLogin(failure);
    await rejected;
    await closing;
    assert.equal(base.closes(), 1);
    assert.deepEqual(sessions.activeSystems(), []);
  });

  it("closes a pending login's context on stop instead of waiting for it, with closure proved", async () => {
    const base = sessionFactory();
    let rejectLogin: (error: unknown) => void = () => assert.fail("login has not started");
    let loginStarted: () => void = () => undefined;
    const started = new Promise<void>(resolve => { loginStarted = resolve; });
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async input => {
        const resource = await base.factory.open(input);
        return { ...resource,
          authentication: { authenticate: () => new Promise<never>((_resolve, reject) => { rejectLogin = reject; loginStarted(); }) },
          close: async closeInput => { rejectLogin(new Error("browser context closed")); return resource.close(closeInput); } };
      } }, clock, scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    const acquisition = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("a stopped login must not run its work") });
    const rejected = assert.rejects(acquisition);
    await started;
    let closure: unknown = "pending";
    const closing = sessions.closeAll("worker-stop").then(() => { closure = "proved"; }, (error: unknown) => { closure = error; });
    for (let tick = 0; tick < 50 && closure === "pending"; tick += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(closure, "proved");
    await closing;
    await rejected;
    assert.equal(base.closes(), 1);
    assert.deepEqual(sessions.activeSystems(), []);
  });

  it("awaits failed acquisition cleanup before closeAll returns", async () => {
    const base = sessionFactory({ loginHangs: true });
    assert.equal(base.logins(), 0);
    let releaseCleanup: (() => void) | undefined;
    const cleanup = new Promise<void>(resolve => { releaseCleanup = resolve; });
    let closureProved = false;
    const factory: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      open: async input => {
        const resource = await base.factory.open(input);
        return { ...resource, close: async closeInput => {
          await cleanup;
          const proof = await resource.close(closeInput);
          closureProved = true;
          return proof;
        } };
      },
    };
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry, factory,
      clock, scheduler, acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    const lease = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined });
    const rejection = assert.rejects(lease, /timeouts\.sessionAcquireMs bound/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(base.logins(), 1);
    assert.equal(base.closes(), 0);
    scheduler.pending()[0].fire();
    await rejection;
    let shutdownCompleted = false;
    const shutdown = sessions.closeAll("worker-stop").then(() => { shutdownCompleted = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shutdownCompleted, false);
    assert.equal(closureProved, false);
    releaseCleanup?.();
    await shutdown;
    assert.equal(closureProved, true);
    assert.equal(base.closes(), 1);
    assert.deepEqual(sessions.activeSystems(), []);
  });

  it("bounds pending acquisition closure, retains its failure and still cleans a late resource", async () => {
    const base = sessionFactory();
    let releaseOpen: (() => void) | undefined;
    const opened = new Promise<void>(resolve => { releaseOpen = resolve; });
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async input => {
        const resource = await base.factory.open(input);
        await opened;
        return resource;
      } }, clock, scheduler, acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    const lease = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("expired acquisition must not run") });
    const rejection = assert.rejects(lease, /timeouts\.sessionAcquireMs bound/);
    await new Promise(resolve => setImmediate(resolve));
    scheduler.pending()[0].fire();
    await rejection;

    const shutdown = sessions.closeAll("worker-stop");
    const shutdownFailure = assert.rejects(shutdown, error => error instanceof AggregateError
      && error.errors.some(value => value instanceof Error && /closure is unproved/.test(value.message)));
    await new Promise(resolve => setImmediate(resolve));
    const pending = scheduler.pending();
    assert.equal(pending.length, 1, "pending acquisition closure must arm a bound");
    assert.equal(pending[0].deadlineMonotonicMs, clock.monotonicMs() + FIXTURE_SESSION_ACQUIRE_MS);
    pending[0].fire();
    await shutdownFailure;
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined }), /closure is unproved/);

    releaseOpen?.();
    for (let tick = 0; tick < 5; tick += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(base.opens(), 1);
    assert.equal(base.closes(), 1, "the late resource must still prove its own cleanup");
    assert.deepEqual(sessions.activeSystems(), []);
    await assert.rejects(sessions.closeAll("worker-stop"), error => error instanceof AggregateError
      && error.errors.some(value => value instanceof Error && /closure is unproved/.test(value.message)));
  });

  it("bounds a login still pending after its stop proved the browser closed", async () => {
    const base = sessionFactory();
    let rejectLogin: (error: unknown) => void = () => assert.fail("login has not started");
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async input => {
        const resource = await base.factory.open(input);
        return { ...resource, authentication: { authenticate: () => new Promise<never>((_resolve, reject) => { rejectLogin = reject; }) } };
      } }, clock, scheduler, acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    const lease = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("expired acquisition must not run") });
    const rejection = assert.rejects(lease, /timeouts\.sessionAcquireMs bound/);
    await new Promise(resolve => setImmediate(resolve));
    scheduler.pending()[0].fire();
    await rejection;

    let shutdown: unknown = "pending";
    const closing = sessions.closeAll("worker-stop").then(() => { shutdown = "resolved"; }, (error: unknown) => { shutdown = error; });
    for (let tick = 0; tick < 5; tick += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(base.closes(), 1, "the stop proves the browser closed while its login is still pending");
    const pending = scheduler.pending();
    assert.equal(pending.length, 1, "the still-pending acquisition arms its close bound");
    pending[0].fire();
    await closing;
    assert.ok(shutdown instanceof AggregateError
      && shutdown.errors.some(value => value instanceof Error && /closure is unproved/.test(value.message)));
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined }), /closure is unproved/);

    rejectLogin(new Error("stuck login released"));
    for (let tick = 0; tick < 5; tick += 1) await new Promise(resolve => setImmediate(resolve));
    assert.equal(base.closes(), 1);
    await assert.rejects(sessions.closeAll("worker-stop"), error => error instanceof AggregateError
      && error.errors.some(value => value instanceof Error && /closure is unproved/.test(value.message)));
  });

  it("keeps a reopen replacement untrusted when its start report fails", async () => {
    const base = sessionFactory();
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const health: string[] = [];
    const started: string[] = [];
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry, factory: base.factory,
      clock, scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
      onObservation: observation => { health.push(observation.health); },
      onEvent: event => {
        if (event.type !== "browser-session:start") return;
        started.push(event.sessionId);
        if (started.length === 2) throw new Error("injected start report failure");
      },
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined });
    sessions.releaseRunConfigFingerprint();

    await assert.rejects(sessions.controlBrowser("reopen-browser", started[0], SIGNAL), /injected start report failure/);
    assert.equal(health.at(-1), "failed");
    assert.throws(() => sessions.assertControlTarget(started[1]), /worker-browser-unproven-close/);

    await sessions.closeAll("worker-stop");
    assert.equal(base.closes(), 2);
    assert.equal(health.at(-1), "closed");
  });

  it("reports no authenticated session between an unproved close and its proven close", async () => {
    const base = sessionFactory({ closeFailureAt: 1 });
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const health: string[] = [];
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry, factory: base.factory,
      clock, scheduler: new ManualScheduler(clock), acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
      onObservation: observation => { health.push(observation.health); },
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => { throw new Error("injected task failure"); } }),
      /operation and poison-close both failed/);
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => assert.fail("an unproved close is never reused") }),
      /unresolved failed-close proof/);
    sessions.releaseRunConfigFingerprint();
    assert.throws(() => sessions.assertControlTarget("00000000-0000-4000-8000-000000000001"), /worker-browser-unproven-close/);
    assert.deepEqual(health, ["starting", "authenticated", "unknown", "failed"]);

    await sessions.closeAll("worker-stop");
    assert.equal(base.closes(), 2);
    assert.deepEqual(health, ["starting", "authenticated", "unknown", "failed", "closed"]);
  });

  it("retains failed factory cleanup after its acquisition promise has settled", async () => {
    const failure = new BrowserSessionClosureUnprovedError([new Error("launch failed"), new Error("closure unproved")], "setup cleanup failed");
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID, workflowId: WORKFLOW_ID, stores: taskStoreRegistry,
      factory: { probeProfile: async () => undefined, open: async () => { throw failure; } }, clock, scheduler: new ManualScheduler(clock),
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS, duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined }), error => error === failure);
    await new Promise(resolve => setImmediate(resolve));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(sessions.closeAll("worker-stop"), error => error instanceof WorkerSessionClosureUnprovedError
        && error.name === "WorkerSessionClosureUnprovedError" && error.errors.includes(failure));
    }
    await assert.rejects(sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => undefined }), error => error === failure);
  });

  it("lets an abandoned acquisition run its OWN proven cleanup when it is cooperative", async () => {
    const failures: unknown[] = [];
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = sessionFactory();
    const slowOpen: WorkerBrowserSessionFactory = { probeProfile: async () => undefined,
      async open(input) {
        const resource = await base.factory.open(input);
        await gate;
        return resource;
      },
    };
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const events: WorkerSessionEvent[] = [];
    const sessions = new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: slowOpen,
      onFailure: failure => { failures.push(failure); },
      clock,
      scheduler,
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock, undefined, profileFixtures.create),
      onEvent: (event) => events.push(event),
    });
    sessions.bindRunConfigFingerprint(RUN_FINGERPRINT);

    const lease = sessions.withDriver(UCPATH_NEED, "prod", SIGNAL, { operation: async () => "must not run" });
    const rejection = assert.rejects(lease, /timeouts\.sessionAcquireMs bound/);
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.pending()[0].fire();
    await rejection;

    release?.();
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(failures, [{ system: "ucpath", reason: "abandoned-acquisition-failed" }]);
    assert.deepEqual(sessions.activeSystems(), []);
    assert.deepEqual(
      events.filter((event) => event.type === "browser-session:close").map((event) => event.reason),
      ["login-failed"],
    );
  });

  it("refuses to be built without a positive acquisition bound", async () => {
    const harness = sessionFactory();
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    await assert.rejects(async () => new WorkerSessionManager({
      workerId: WORKER_ID,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory: harness.factory,
      clock,
      scheduler: new ManualScheduler(clock),
      acquireDeadlineMs: 0,
      duoCeremony: await fixtureDuoCeremonyGates(clock),
    }));
  });
});
