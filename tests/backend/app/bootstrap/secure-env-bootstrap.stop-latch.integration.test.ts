import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, it, vi } from "vitest";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import * as isolation from "../../../../src/backend/app/config/runtime-isolation.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { initializeDashboard, runSecureEnvironmentBootstrap, SHUTDOWN_BACKUP_WAIT_MS } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

afterEach(() => { vi.restoreAllMocks(); });

function useWorkspace(workspace: string) {
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  return join(workspace, isolation.rebuildRuntimeIsolation.stateRoot, "stop-incomplete");
}

it("ends only inherited live children on a hung stop and leaves the backup pending", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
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
    assert.ok(existsSync(marker));
    const drainMs = WORKER_GRACEFUL_STOP_TIMEOUT_MS + WORKER_SIGTERM_TIMEOUT_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS + WORKER_EXIT_SETTLEMENT_TIMEOUT_MS;
    await vi.advanceTimersByTimeAsync(drainMs + SHUTDOWN_BACKUP_WAIT_MS - 1);
    stop("SIGTERM");
    assert.equal(exit.mock.calls.length, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(child.kill.mock.calls, [["SIGKILL"]]);
    assert.deepEqual(exit.mock.calls, [[124]]);
    assert.deepEqual(readPendingShutdownBackup(profile.workspace), new Set(people));
    assert.ok(existsSync(marker));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const startup = () => initializeDashboard(profile.workspace, () => lock, async () => { throw new Error("fixture startup"); });
    await assert.rejects(startup(), /fixture startup/u);
    assert.ok(!existsSync(marker));
    await assert.rejects(startup(), /fixture startup/u);
    assert.deepEqual(stderr.mock.calls, [["The last stop did not finish.\n"]]);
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
  const marker = useWorkspace(profile.workspace);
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
        assert.ok(existsSync(marker));
      },
    });
    assert.equal(latched, true);
    assert.ok(!existsSync(marker));
    assert.deepEqual(process.listeners("SIGINT"), baseline.SIGINT);
    assert.deepEqual(process.listeners("SIGTERM"), baseline.SIGTERM);
  } finally { process.argv.splice(0, process.argv.length, ...argv); await profile.close(); }
});

it("clears the marker before exiting on a refused close", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const exits: number[] = [];
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => lock,
      installCrashHandlers: () => undefined,
      acquireAdmission: () => profile.machine,
      assertEnvironment: () => undefined,
      runCli: async () => {
        const stop = process.listeners("SIGTERM").find(listener => !before.includes(listener));
        assert.ok(stop);
        stop("SIGTERM");
        assert.ok(existsSync(marker));
        throw new RuntimeCustodyUncertainError([new Error("fixture refusal")]);
      },
      exit: (code): never => {
        assert.ok(!existsSync(marker));
        exits.push(code);
        return undefined as never;
      },
    });
    assert.deepEqual(exits, [1]);
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    await lock.close();
    await profile.close();
  }
});

it.each(["empty", "moving", "unreported"])("handles an app stop with an %s workspace before dashboard readiness", async kind => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const workspace = kind === "empty" ? realpathSync(mkdtempSync(join(tmpdir(), "relay-first-stop-"))) : profile.workspace;
  const marker = useWorkspace(workspace);
  const argv = [...process.argv];
  const before = process.listeners("message");
  try {
    if (kind === "unreported") writeFileSync(marker, "previous");
    if (kind === "moving") {
      writeFileSync(join(workspace, ".tracker", "fixed-layout.json"), JSON.stringify({
        schemaVersion: 1, operationId: "10000000-0000-4000-8000-000000000001", installationId: "10000000-0000-4000-8000-000000000002",
        sourceWorkspace: join(workspace, "source"), targetWorkspace: workspace, phase: "moving", data: [], control: [], profiles: [],
        bindings: ["state", "artifact", "installation", "locator"].map(role => ({ role, content: "" })),
      }), { mode: 0o600 });
    }
    await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: () => RuntimeLifetimeLock.acquire(0),
      installCrashHandlers: () => undefined,
      assertEnvironment: () => undefined,
      acquireAdmission: () => profile.machine,
      runCli: async (_admission, _accept, lifetime) => {
        const stop = process.listeners("message").find(listener => !before.includes(listener));
        assert.ok(stop);
        stop({ type: "relay-dashboard-stop" }, undefined);
        assert.ok(lifetime.parentSignal.aborted);
        assert.equal(existsSync(marker), kind === "unreported");
      },
    });
    assert.deepEqual(process.listeners("message"), before);
    assert.equal(existsSync(marker), kind === "unreported");
    if (kind === "empty") {
      assert.deepEqual(readdirSync(workspace), []);
      const next = await createBoundProfileFixture({ workspace });
      await next.close();
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    if (kind === "empty") rmSync(workspace, { recursive: true, force: true });
    await profile.close();
  }
});
