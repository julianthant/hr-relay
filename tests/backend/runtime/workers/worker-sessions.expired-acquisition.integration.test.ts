import assert from "node:assert/strict";
import { it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { SessionAcquisitionTimeoutError, WorkerSessionManager, type WorkerSessionEvent } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createWorkerSessionManagerTestWorld } from "../../../support/helpers/backend/worker-session-manager-world.js";
import { fixtureDuoCeremonyGates } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

it.each(["successful start report", "failed start report"] as const)(
  "proves closure of an expired login before opening a browser for the next lease (%s)",
  async (report) => {
    const failStartReport = report === "failed start report";
    const world = createWorkerSessionManagerTestWorld();
    const harness = world.sessionFactory();
    const loginStarted = Promise.withResolvers<void>();
    const finishLogin = Promise.withResolvers<void>();
    const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
    const scheduler = new ManualScheduler(clock);
    const events: WorkerSessionEvent[] = [];
    const trace: string[] = [];
    const receivers = new Set<unknown>();
    const closeProofs = () => events.filter(event => event.type === "browser-session:close" && event.reason === "poisoned").length;
    const manager = new WorkerSessionManager({
      workerId: world.WORKER_ID,
      workflowId: world.WORKFLOW_ID,
      stores: taskStoreRegistry,
      clock,
      scheduler,
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony: await fixtureDuoCeremonyGates(clock),
      factory: {
        ...harness.factory,
        async open(input) {
          trace.push(`open ${input.acceptDownloads ? "with" : "without"} downloads (close proofs: ${closeProofs()})`);
          const resource = await harness.factory.open(input);
          if (harness.opens() !== 1) return resource;
          return { ...resource, authentication: {
            async authenticate(system) {
              loginStarted.resolve();
              await finishLogin.promise;
              return resource.authentication.authenticate(system, {});
            },
          } };
        },
      },
      onObservation() { receivers.add(this); },
      onFailure() { receivers.add(this); },
      onParking() { receivers.add(this); },
      onActivity() {
        receivers.add(this);
        return () => undefined;
      },
      onEvent(event) {
        receivers.add(this);
        events.push(event);
        if (failStartReport && event.type === "browser-session:start" && harness.opens() === 1) {
          throw new Error("injected start report failure");
        }
      },
    });
    manager.bindRunConfigFingerprint(world.RUN_FINGERPRINT);
    const need = { system: "ucpath", access: "read", session: "reuse-worker" } as const;
    const signal = new AbortController().signal;
    const expired = assert.rejects(
      manager.withDriver(need, "prod", signal, { operation: async () => assert.fail("expired login reached its lease") }),
      SessionAcquisitionTimeoutError,
    );

    try {
      await loginStarted.promise;
      const [deadline] = scheduler.pending();
      assert.ok(deadline);
      deadline.fire();
      await expired;

      const nextNeed = failStartReport ? need : { ...need, acceptDownloads: true as const };
      const next = manager.withDriver(nextNeed, "prod", signal, { operation: async () => {
        trace.push(`next lease (close proofs: ${closeProofs()})`);
      } });
      setImmediate(() => finishLogin.resolve());
      await next;

      assert.deepEqual(trace, [
        "open without downloads (close proofs: 0)",
        `open ${failStartReport ? "without" : "with"} downloads (close proofs: 1)`,
        "next lease (close proofs: 1)",
      ]);
      await manager.closeAll("parked");
      assert.equal(receivers.size, 1);
      assert.ok(receivers.has(manager));
    } finally {
      finishLogin.resolve();
      await manager.closeAll("worker-stop");
    }
  },
);
