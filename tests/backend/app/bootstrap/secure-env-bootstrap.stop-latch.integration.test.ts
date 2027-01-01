import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, it, vi } from "vitest";
import { readPendingShutdownBackup, writePendingShutdownBackup } from "../../../../src/backend/storage/maintenance/shutdown-backup-launch.js";
import { WorkerPoolError, WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import * as display from "../../../../src/backend/app/host/primary-display.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../../../../src/models/config/host-display.js";
import * as workspaceStop from "../../../../src/backend/app/bootstrap/workspace-stop.js";
import * as shutdownMarkers from "../../../../src/backend/storage/maintenance/shutdown-markers.js";
import { BACKEND_STOP_MS, STOP_NOTICE_FAILURE, STOP_RECORD_FAILURE } from "../../../../src/backend/app/bootstrap/stop-limit.js";
import * as isolation from "../../../../src/backend/app/config/runtime-isolation.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery } from "../../../../src/backend/storage/source-closure.js";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { initializeDashboard, runSecureEnvironmentBootstrap, SHUTDOWN_BACKUP_WAIT_MS } from "../../../../src/backend/app/bootstrap/secure-env-bootstrap.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import * as privatePaths from "../../../../src/backend/storage/private-path.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

vi.mock("../../../../src/backend/app/config/runtime-isolation.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../src/backend/app/config/runtime-isolation.js")>(),
  runtimeProfile: "development",
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
});

function useWorkspace(workspace: string) {
  vi.spyOn(isolation, "applicationDataWorkspace").mockReturnValue(workspace);
  return join(workspace, ".tracker", "control", "stop-incomplete");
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
  let replay: (() => void) | undefined;
  const people = ["10000000-0000-4000-8000-000000000001"];
  writePendingShutdownBackup(profile.workspace, people);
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
        replay = () => { for (const listener of added) listener("SIGTERM"); };
        replay();
        latched = lifetime.parentSignal.aborted;
        assert.ok(existsSync(marker));
      },
    });
    assert.equal(latched, true);
    vi.useFakeTimers();
    replay?.();
    assert.equal(vi.getTimerCount(), 0);
    vi.useRealTimers();
    assert.deepEqual(readPendingShutdownBackup(profile.workspace), new Set(people));
    assert.ok(!existsSync(marker));
    assert.deepEqual(process.listeners("SIGINT"), baseline.SIGINT);
    assert.deepEqual(process.listeners("SIGTERM"), baseline.SIGTERM);
  } finally { process.argv.splice(0, process.argv.length, ...argv); await profile.close(); }
});

it.each(["custody", "source"] as const)("clears the marker while held before exiting on a refused %s close", async kind => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const exits: number[] = [];
  let replay: (() => void) | undefined;
  const people = ["10000000-0000-4000-8000-000000000001"];
  writePendingShutdownBackup(profile.workspace, people, true);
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
        replay = () => stop("SIGTERM");
        const causes = [new Error("fixture refusal")];
        throw kind === "custody" ? new RuntimeCustodyUncertainError(causes) : new AuthoritySourceClosureUnprovedError(causes);
      },
      exit: (code): never => {
        lock.assertHeld();
        assert.ok(!existsSync(marker));
        exits.push(code);
        return undefined as never;
      },
    });
    assert.deepEqual(exits, [1]);
    vi.useFakeTimers();
    replay?.();
    assert.equal(existsSync(marker), false);
    assert.equal(vi.getTimerCount(), 0);
    vi.useRealTimers();
    assert.deepEqual(readPendingShutdownBackup(profile.workspace), new Set(people));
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
    if (kind === "unreported") writeFileSync(marker, "", { mode: 0o600 });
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

it.each([
  { stopped: true, early: false },
  { stopped: true, early: true },
  { stopped: false, early: true },
])("retires old marker access before same-port handoff, stopped=$stopped early=$early", async ({ stopped, early }) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "relay-stop-successor-")));
  const marker = useWorkspace(workspace);
  const argv = [...process.argv];
  const baseline = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  const old = await RuntimeLifetimeLock.acquire(0);
  const closed = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const successorStopped = Promise.withResolvers<void>();
  const successorDrain = Promise.withResolvers<void>();
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.stubEnv(HOST_PRIMARY_DISPLAY_ENV, undefined);
  vi.spyOn(display, "probePrimaryDisplayAsync").mockResolvedValue({
    state: "detected", screenWidth: 1512, screenHeight: 982, source: "system_profiler",
  });
  const close = old.close.bind(old);
  vi.spyOn(old, "close").mockImplementation(async () => {
    await close();
    closed.resolve();
    await cleanup.promise;
  });
  const signal = (before: readonly ((signal: "SIGTERM") => void)[]) => {
    const stop = process.listeners("SIGTERM").find(listener => !before.includes(listener));
    assert.ok(stop);
    stop("SIGTERM");
  };
  const dependencies = { assertEnvironment: () => undefined, installCrashHandlers: () => undefined };
  const running = runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    ...dependencies,
    acquireLifetimeLock: async () => old,
    runCli: async admission => {
      admission.assertLive();
      if (stopped) {
        signal(baseline.SIGTERM);
        assert.equal(readFileSync(marker, "utf8"), "");
      }
      if (early) {
        admission.release();
        await old.close();
      }
    },
  });
  let successor: RuntimeLifetimeLock | undefined;
  let next: Promise<void> | undefined;
  try {
    await Promise.race([closed.promise, running.then(() => { throw new Error("old listener did not close"); })]);
    assert.throws(() => old.assertHeld());
    assert.equal(existsSync(marker), false);
    successor = await RuntimeLifetimeLock.acquire(old.port);
    assert.equal(successor.port, old.port);
    const before = process.listeners("SIGTERM");
    next = runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      ...dependencies,
      acquireLifetimeLock: async () => {
        assert.ok(successor);
        return successor;
      },
      runCli: async admission => {
        admission.assertLive();
        assert.equal(existsSync(marker), false);
        assert.deepEqual(stderr.mock.calls, []);
        signal(before);
        assert.equal(readFileSync(marker, "utf8"), "");
        successorStopped.resolve();
        await successorDrain.promise;
      },
    });
    await Promise.race([successorStopped.promise, next.then(() => { throw new Error("successor did not stop"); })]);
    const identity = () => {
      const { dev, ino, ctimeNs, mtimeNs, birthtimeNs } = lstatSync(marker, { bigint: true });
      return { dev, ino, ctimeNs, mtimeNs, birthtimeNs };
    };
    const published = identity();
    const reads = vi.spyOn(shutdownMarkers, "openShutdownMarkers");
    const publications = vi.spyOn(workspaceStop, "noteWorkspaceStop");
    const filesystemReads = vi.spyOn(fs, "lstatSync");
    syncBuiltinESMExports();
    const stale = before.filter(listener => !baseline.SIGTERM.includes(listener));
    assert.equal(stale.length, 1);
    for (const listener of stale) listener("SIGTERM");
    cleanup.resolve();
    await running;
    assert.deepEqual(filesystemReads.mock.calls, []);
    filesystemReads.mockRestore();
    syncBuiltinESMExports();
    assert.equal(readFileSync(marker, "utf8"), "");
    assert.deepEqual(identity(), published);
    assert.deepEqual(reads.mock.calls, []);
    assert.deepEqual(publications.mock.calls, []);
    assert.deepEqual(stderr.mock.calls, []);
    successor.assertHeld();
    successorDrain.resolve();
    await next;
    assert.equal(existsSync(marker), false);
    assert.deepEqual(process.listeners("SIGINT"), baseline.SIGINT);
    assert.deepEqual(process.listeners("SIGTERM"), baseline.SIGTERM);
  } finally {
    cleanup.resolve();
    successorDrain.resolve();
    await Promise.allSettled([running, next]);
    await successor?.close();
    process.argv.splice(0, process.argv.length, ...argv);
    rmSync(workspace, { recursive: true, force: true });
  }
});

it("warns about a changed stop marker while the listener is still held", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => {
    lock.assertHeld();
    return true;
  });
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
        renameSync(marker, join(profile.workspace, "held-stop"));
        writeFileSync(marker, "", { mode: 0o600, flag: "wx" });
      },
    });
    assert.equal(readFileSync(marker, "utf8"), "");
    assert.deepEqual(stderr.mock.calls, [[STOP_NOTICE_FAILURE + "\n"]]);
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
    await lock.close();
    await profile.close();
  }
});

it("starts one deadline for a first stale signal after early release without touching successor evidence", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const events = ["SIGINT", "SIGTERM", "message", "disconnect", ...(process.platform === "win32" ? [] : ["SIGHUP"])] as const;
  const baseline = events.map(event => process.listeners(event));
  const lock = await RuntimeLifetimeLock.acquire(0);
  const ready = Promise.withResolvers<void>();
  const drain = Promise.withResolvers<void>();
  const exit = vi.fn((_status: number): never => undefined as never);
  let signal: AbortSignal | undefined;
  let successor: RuntimeLifetimeLock | undefined;
  const running = runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    acquireLifetimeLock: async () => lock,
    installCrashHandlers: () => undefined,
    acquireAdmission: () => profile.machine,
    assertEnvironment: () => undefined,
    runCli: async (_admission, _accept, lifetime) => {
      signal = lifetime.parentSignal;
      await lock.close();
      ready.resolve();
      await drain.promise;
    },
    exit,
  });
  try {
    await Promise.race([ready.promise, running.then(() => assert.fail("early close was not reached"))]);
    successor = await RuntimeLifetimeLock.acquire(lock.port);
    assert.equal(existsSync(marker), false);
    const markers = shutdownMarkers.openShutdownMarkers(profile.workspace);
    assert.equal(markers.noteStop(), true);
    const publication = lstatSync(marker, { bigint: true });
    const reads = vi.spyOn(shutdownMarkers, "openShutdownMarkers");
    const publications = vi.spyOn(workspaceStop, "noteWorkspaceStop");
    const filesystemReads = vi.spyOn(fs, "lstatSync");
    syncBuiltinESMExports();
    const callbacks = events.map((event, index) => process.listeners(event).filter(listener => !baseline[index]?.includes(listener)));
    const deliver = () => {
      for (const [index, listeners] of callbacks.entries()) {
        assert.equal(listeners.length, 1);
        for (const listener of listeners) listener(events[index] === "message" ? { type: "relay-dashboard-stop" } : events[index]);
      }
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    deliver();
    assert.equal(signal?.aborted, true);
    await vi.advanceTimersByTimeAsync(BACKEND_STOP_MS - 1);
    deliver();
    assert.deepEqual(exit.mock.calls, []);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(exit.mock.calls, [[124]]);
    drain.resolve();
    await running;
    assert.deepEqual(filesystemReads.mock.calls, []);
    filesystemReads.mockRestore();
    syncBuiltinESMExports();
    assert.deepEqual(reads.mock.calls, []);
    assert.deepEqual(publications.mock.calls, []);
    assert.deepEqual(lstatSync(marker, { bigint: true }), publication);
    assert.equal(readFileSync(marker, "utf8"), "");
    for (const [index, event] of events.entries()) assert.deepEqual(process.listeners(event), baseline[index]);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(markers.consumeStop(), true);
  } finally {
    vi.useRealTimers();
    drain.resolve();
    await running;
    await successor?.close();
    process.argv.splice(0, process.argv.length, ...argv);
    await profile.close();
  }
});

it("clears the owned notice while held when listener close fails", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const failure = new Error("synthetic close failure");
  let replay: (() => void) | undefined;
  const close = vi.spyOn(lock, "close").mockRejectedValue(failure);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => lock,
      installCrashHandlers: () => undefined,
      acquireAdmission: () => profile.machine,
      assertEnvironment: () => undefined,
      runCli: async () => {
        const stop = process.listeners("SIGTERM").find(listener => !before.includes(listener));
        assert.ok(stop);
        stop("SIGTERM");
        replay = () => stop("SIGTERM");
        assert.ok(existsSync(marker));
      },
    }), error => error === failure);
    lock.assertHeld();
    vi.useFakeTimers();
    replay?.();
    assert.equal(existsSync(marker), false);
    assert.equal(vi.getTimerCount(), 0);
    vi.useRealTimers();
    assert.deepEqual(process.listeners("SIGTERM"), before);
  } finally {
    close.mockRestore();
    await lock.close();
    process.argv.splice(0, process.argv.length, ...argv);
    await profile.close();
  }
});

it("retires the stop notice before abandoning a surviving child and preserves pending backup", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv];
  const before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, connected: true, exitCode: null, signalCode: null,
    send: (_message: unknown, _handle: unknown, sent: (error: null) => void) => sent(null),
  });
  lock.initializeWorkspace(realpathSync(profile.workspace), () => {});
  await lock.share(child as unknown as Parameters<typeof lock.share>[0]);
  const people = ["10000000-0000-4000-8000-000000000001"];
  writePendingShutdownBackup(profile.workspace, people, true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const exit = vi.fn((_status: number): never => {
    assert.throws(() => lock.assertHeld());
    assert.equal(existsSync(marker), false);
    return undefined as never;
  });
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
        throw new RuntimeCustodyUncertainError([new WorkerPoolError("WORKER_EXIT_UNOBSERVED")]);
      },
      exit,
    });
    assert.deepEqual(exit.mock.calls, [[1]]);
    assert.deepEqual(stderr.mock.calls, [[JSON.stringify({ code: "WORKER_EXIT_UNOBSERVED", survivors: [4242] }) + "\n"]]);
    assert.deepEqual(readPendingShutdownBackup(profile.workspace), new Set(people));
    assert.deepEqual(process.listeners("SIGTERM"), before);
  } finally {
    child.emit("close");
    process.argv.splice(0, process.argv.length, ...argv);
    await profile.close();
  }
});

it("keeps the lifetime listener after unproved closure publishing the stop notice", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const marker = useWorkspace(profile.workspace);
  const argv = [...process.argv], before = process.listeners("SIGTERM");
  const lock = await RuntimeLifetimeLock.acquire(0);
  const failure = new AuthoritySourceClosureUnprovedError([new Error("synthetic stop notice descriptor close")]);
  const recovery = createBrowserSourceRecovery();
  recovery.retain(failure);
  const sync = privatePaths.fsyncPath;
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    await assert.rejects(runSecureEnvironmentBootstrap(["cli", "dashboard"], {
      acquireLifetimeLock: async () => lock,
      installCrashHandlers: () => undefined,
      acquireAdmission: () => profile.machine,
      assertEnvironment: () => undefined,
      runCli: async (_admission, _accept, lifetime) => {
        const stop = process.listeners("SIGTERM").find(listener => !before.includes(listener));
        assert.ok(stop);
        using flush = vi.spyOn(privatePaths, "fsyncPath").mockImplementation((path, mode) => {
          if (path === dirname(marker)) throw failure;
          sync(path, mode);
        });
        stop("SIGTERM");
        assert.equal(flush.mock.calls.filter(([path]) => path === dirname(marker)).length, 1);
        assert.equal(lifetime.parentSignal.aborted, true);
        assert.equal(readFileSync(marker, "utf8"), "");
      },
    }), error => error === failure);
    assert.deepEqual(stderr.mock.calls, [[STOP_RECORD_FAILURE + "\n"]]);
    await assert.rejects(lock.close(), error => error === failure);
    await assert.rejects(async () => {
      const contender = await RuntimeLifetimeLock.acquire(lock.port);
      await contender.close();
    }, RuntimeAlreadyRunningError);
    assert.equal(readFileSync(marker, "utf8"), "");
    assert.deepEqual(process.listeners("SIGTERM"), before);
  } finally {
    await recovery.prove(() => lock.close());
    process.argv.splice(0, process.argv.length, ...argv);
    await profile.close();
  }
});
