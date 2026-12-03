import assert from "node:assert/strict";
import { it } from "vitest";
import { SessionAcquisitionTimeoutError } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createWorkerSessionManagerTestWorld } from "../../../support/helpers/backend/worker-session-manager-world.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";

it("proves closure of an expired login before opening a browser for the next lease", async () => {
  const world = createWorkerSessionManagerTestWorld();
  const harness = world.sessionFactory();
  const loginStarted = Promise.withResolvers<void>();
  const finishLogin = Promise.withResolvers<void>();
  const clock = manualClock(new Date("2026-08-02T18:00:00.000Z"));
  const scheduler = new ManualScheduler(clock);
  const events: string[] = [];
  const manager = await world.manager({ ...harness, factory: {
    ...harness.factory,
    async open(input) {
      events.push(input.acceptDownloads ? `open with downloads after ${harness.closes()} close proofs` : "open without downloads");
      const resource = await harness.factory.open(input);
      if (input.acceptDownloads) return resource;
      return { ...resource, authentication: {
        async authenticate(system) {
          loginStarted.resolve();
          await finishLogin.promise;
          return resource.authentication.authenticate(system, {});
        },
      } };
    },
  } }, [], { clock, scheduler });
  const need = { system: "ucpath", access: "read", session: "reuse-worker" } as const;
  const signal = new AbortController().signal;
  const expired = assert.rejects(
    manager.withDriver(need, "prod", signal, async () => assert.fail("expired login reached its lease")),
    SessionAcquisitionTimeoutError,
  );

  try {
    await loginStarted.promise;
    const [deadline] = scheduler.pending();
    assert.ok(deadline);
    deadline.fire();
    await expired;

    const next = manager.withDriver({ ...need, acceptDownloads: true }, "prod", signal, async () => {
      events.push(`next lease after ${harness.closes()} close proofs`);
    });
    setImmediate(() => finishLogin.resolve());
    await next;

    assert.deepEqual(events, [
      "open without downloads", "open with downloads after 1 close proofs", "next lease after 1 close proofs",
    ]);
  } finally {
    finishLogin.resolve();
    await manager.closeAll("worker-stop");
  }
});
