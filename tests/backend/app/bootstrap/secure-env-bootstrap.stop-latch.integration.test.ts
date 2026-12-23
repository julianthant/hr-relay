import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { it, vi } from "vitest";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { runSecureEnvironmentBootstrap, SHUTDOWN_BACKUP_WAIT_MS } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it("ends only inherited live children on a hung stop and leaves the backup pending", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const lock = await RuntimeLifetimeLock.acquire(0);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const exit = vi.fn((_status: number): never => undefined as never);
  const child = Object.assign(new EventEmitter(), {
    connected: true, exitCode: null, signalCode: null, kill: vi.fn(() => true),
    send: (_message: unknown, _handle: unknown, sent: (error: null) => void) => sent(null),
  });
  const ready = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  const people = ["10000000-0000-4000-8000-000000000001"];
  lock.initializeWorkspace(realpathSync(profile.workspace), () => {});
  await lock.share(child as unknown as Parameters<typeof lock.share>[0]);
  writePendingShutdownBackup(profile.workspace, people, true);
  const running = runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    acquireLifetimeLock: async () => lock,
    installCrashHandlers: () => undefined,
    acquireAdmission: () => profile.machine,
    assertEnvironment: () => undefined,
    runCli: async () => {
      ready.resolve();
      await drain.promise;
    },
    exit,
  });
  try {
    await ready.promise;
    vi.useFakeTimers();
    const stop = process.listeners("SIGTERM").find(listener => !before.includes(listener));
    assert.ok(stop);
    stop("SIGTERM");
    const drainMs = WORKER_GRACEFUL_STOP_TIMEOUT_MS + WORKER_SIGTERM_TIMEOUT_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS + WORKER_EXIT_SETTLEMENT_TIMEOUT_MS;
    await vi.advanceTimersByTimeAsync(drainMs + SHUTDOWN_BACKUP_WAIT_MS - 1);
    stop("SIGTERM");
    assert.equal(exit.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(child.kill.mock.calls, [["SIGKILL"]]);
    assert.deepEqual(exit.mock.calls, [[124]]);
    assert.deepEqual(readPendingShutdownBackup(profile.workspace), new Set(people));
  } finally {
    vi.useRealTimers();
    child.emit("close");
    drain.resolve();
    await running;
    process.argv.splice(0, process.argv.length, ...argv);
    await profile.close();
  }
});

it("latches a stop signal across admitted dashboard boot and releases the latch afterwards", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const argv = [...process.argv];
  const baseline = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  let latched = false;
  try {
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(0),
      installCrashHandlers: () => undefined,
      acquireAdmission: () => profile.machine,
      assertEnvironment: () => undefined,
      runCli: async (_admission, _accept, lifetime) => {
        const added = process.listeners("SIGTERM").filter(listener => !baseline.SIGTERM.includes(listener));
        assert.ok(added.length > 0, "a stop signal must be owned while the dashboard boots");
        assert.equal(lifetime.parentSignal.aborted, false);
        for (const listener of added) (listener as (signal: NodeJS.Signals) => void)("SIGTERM");
        latched = lifetime.parentSignal.aborted;
      },
    });
    assert.equal(latched, true);
    assert.deepEqual(process.listeners("SIGINT"), baseline.SIGINT);
    assert.deepEqual(process.listeners("SIGTERM"), baseline.SIGTERM);
  } finally { process.argv.splice(0, process.argv.length, ...argv); await profile.close(); }
});
