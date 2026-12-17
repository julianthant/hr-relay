import assert from "node:assert/strict";
import { it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { WorkerSessionManager, type WorkerSessionEvent } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { DuoTerminalRefusalError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createWorkerSessionManagerTestWorld } from "../../../support/helpers/backend/worker-session-manager-world.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

const NEED = { system: "ucpath", access: "read", session: "reuse-worker" } as const;

it("propagates a run abort and proves a late login closed before leasing again", async () => {
  const world = createWorkerSessionManagerTestWorld();
  const harness = world.sessionFactory();
  const loginStarted = Promise.withResolvers<AbortSignal | undefined>();
  const finishLogin = Promise.withResolvers<void>();
  const events: WorkerSessionEvent[] = [];
  const sessions = await world.manager({
    ...harness,
    factory: {
      ...harness.factory,
      async open(input) {
        const resource = await harness.factory.open(input);
        if (harness.opens() !== 1) {
          assert.ok(events.some(event => event.type === "browser-session:close" && event.reason === "poisoned"));
          return resource;
        }
        return {
          ...resource,
          authentication: {
            async authenticate(system, options) {
              loginStarted.resolve(options.signal);
              await finishLogin.promise;
              return resource.authentication.authenticate(system, {});
            },
          },
        };
      },
    },
  }, events);
  const run = new AbortController();
  const cause = new Error("run cancelled");
  const refused = assert.rejects(
    sessions.withDriver(NEED, "prod", run.signal, { operation: async () => assert.fail("cancelled login reached its lease") }),
    error => error === cause,
  );
  try {
    const loginSignal = await loginStarted.promise;
    run.abort(cause);
    await refused;
    assert.equal(loginSignal?.reason, cause);
    assert.equal(harness.closes(), 0);

    const next = sessions.withDriver(NEED, "prod", new AbortController().signal, { operation: async driver => driver.system });
    finishLogin.resolve();
    assert.equal(await next, "ucpath");
    assert.equal(harness.opens(), 2);
    assert.equal(harness.closes(), 1);
  } finally {
    finishLogin.resolve();
    await sessions.closeAll("worker-stop");
  }
});

it("refuses profile preparation and a later driver lease after native close fails", async () => {
  const world = createWorkerSessionManagerTestWorld();
  const harness = world.sessionFactory({ closeFailureAt: 1 });
  const events: WorkerSessionEvent[] = [];
  const sessions = await world.manager(harness, events);
  const signal = new AbortController().signal;
  try {
    await sessions.withDriver(NEED, "prod", signal, { operation: async () => undefined });
    await assert.rejects(sessions.prepareProfile(NEED, "different", signal), /injected close failure/u);
    await assert.rejects(
      sessions.withDriver(NEED, "prod", signal, { operation: async () => assert.fail("unproved closure reached its lease") }),
      /unresolved failed-close proof/u,
    );
    assert.equal(harness.probes(), 0);
    assert.equal(harness.opens(), 1);
    assert.equal(events.some(event => event.type === "browser-session:close"), false);
  } finally {
    await sessions.closeAll("worker-stop");
  }
  assert.deepEqual(events.flatMap(event => event.type === "browser-session:close" ? [event.reason] : []), ["worker-stop"]);
});

it("releases Duo before yielding the parent login lock and opens a new gate for the fresh-profile retry", async () => {
  const world = createWorkerSessionManagerTestWorld();
  const harness = world.sessionFactory();
  const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
  const trace: string[] = [];
  const refusal = new DuoTerminalRefusalError("ucpath", "fixture refusal", "https://duosecurity.com/");
  let openedGates = 0;
  const gates = [1, 2].map(attempt => ({
    withCeremony: async () => assert.fail("fixture authentication owns the refusal"),
    retainedForRecovery: () => true,
    dispose: (error?: unknown) => {
      if (attempt === 1) assert.equal(error, refusal);
      else assert.ok(error instanceof Error && error.cause === refusal);
      assert.equal(harness.closes(), attempt);
      trace.push("release ceremony");
    },
  }));
  const sessions = new WorkerSessionManager({
    workerId: world.WORKER_ID,
    workflowId: world.WORKFLOW_ID,
    stores: taskStoreRegistry,
    clock,
    scheduler: new ManualScheduler(clock),
    acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony: { openGate: () => {
      trace.push("open ceremony");
      const gate = gates[openedGates++];
      assert.ok(gate);
      return gate;
    } },
    factory: {
      ...harness.factory,
      async open(input) {
        assert.equal(input.duoCeremony, gates[harness.opens()]);
        trace.push("open browser");
        const resource = await harness.factory.open(input);
        return { ...resource, authentication: {
          async acquireLogin() {
            trace.push("take parent login lock");
            return async () => { trace.push("release parent login lock"); };
          },
          authenticate: async () => { trace.push("attempt login"); throw refusal; },
        } };
      },
      async discardProfile() {
        assert.equal(harness.closes(), 1);
        trace.push("discard profile");
        return { profileDirectory: "fixture-profile" };
      },
    },
  });
  sessions.bindRunConfigFingerprint(world.RUN_FINGERPRINT);
  try {
    await assert.rejects(
      sessions.withDriver(NEED, "prod", new AbortController().signal, { operation: async () => assert.fail("Duo refused both logins") }),
      error => error instanceof Error && error.cause === refusal && /refused .* AGAIN/u.test(error.message),
    );
    assert.deepEqual(trace, ["open ceremony", "open browser", "take parent login lock", "attempt login",
      "discard profile", "release ceremony", "release parent login lock", "open ceremony", "open browser",
      "take parent login lock", "attempt login", "release ceremony", "release parent login lock"]);
  } finally {
    await sessions.closeAll("worker-stop");
  }
});
