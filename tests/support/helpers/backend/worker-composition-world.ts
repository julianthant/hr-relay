import { workerCompositionChildUrl } from "../process-urls/worker-composition-child.js";
import { fileURLToPath } from "node:url";
import { PREFERENCES_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { testProcessImport } from "../../compiled-process.js";
import { vi } from "vitest";
import * as workerLoops from "../../../../src/backend/runtime/workers/worker-loop.js";
import type { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { WorkerPreflightRefusalSchema } from "../../../../src/models/preflight/preflight-contract.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { z } from "zod";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { ActorIdSchema, type PositiveInt, PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { healthyRuntimePreflightRunners } from "../../fixtures/preflight-seams.js";
import { createBoundProfileFixture, boundProfileCredentials } from "../admission-fixture.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityDatabase as FixtureDatabase } from "../synthetic-database-admission.js";
import { bindFixtureLogQueue } from "../storage/captured-logs.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createWorkerLogReceiver } from "../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { WorkerLogMessageSchema } from "../../../../src/backend/runtime/workers/worker-messages.js";
import type { SlowOperationHook } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { type Clock, type TestClock } from "../../../../src/rules/time/clock.js";
import { WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { admitFixtureSlot } from "../../fixtures/run-lifecycle-fixtures.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { ManualScheduler, type SessionFactoryHarness } from "../phase1f-executor-harness.js";


export function createWorkerCompositionTestWorld() {
  const profiles = new Map<string, Awaited<ReturnType<typeof createBoundProfileFixture>>>();

  const openDatabases: AuthorityDatabase[] = [];

  const NOW = "2026-08-03T09:00:00.000Z";

  const POOL_INDEX_1 = PositiveIntSchema.parse(1);

  function owner(root: string) {
    const fixture = profiles.get(root) ?? [...profiles.values()].find(value => value.stateRoot === root);
    if (fixture === undefined) throw new Error("worker fixture owner not issued");
    return fixture;
  }
  async function repoRootWithState() {
    const fixture = await createBoundProfileFixture({ sharedMachine: true });
    const repoRoot = fixture.workspace, stateRoot = fixture.stateRoot;
    profiles.set(repoRoot, fixture);
    writeFileSync(join(repoRoot, "package.json"), JSON.stringify({ name: "worker-composition-fixture", version: "0.1.0", type: "module" }));
    return { repoRoot, stateRoot, fixture };
  }
  function open(root: string, clock: TestClock) {
    const fixture = owner(root);
    return FixtureDatabase.open({ path: fixture.path, busyTimeoutMs: 250, migrationOwner: "worker-composition-fixture" },
      clock, undefined, undefined, undefined, boundProfileCredentials(fixture.admission));
  }
  function resolvedSettings(stateRoot: string, clock: TestClock) {
    const database = open(stateRoot, clock), fixture = owner(stateRoot);
    try { return resolveConfigWithProvenance(readSettings(database.authority).settings, hostConfigFacts({}), clock,
      { stateRoot, artifactRoot: fixture.admission.artifactRoot }); }
    finally { database.close(); }
  }
  function stateRootFor(repoRoot: string) { return owner(repoRoot).stateRoot; }
  function profileAdmission(repoRoot: string) { return owner(repoRoot).admission; }
  function databaseDescriptors(stateRoot: string) {
    const path = owner(stateRoot).path;
    const result = spawnSync("lsof", ["-nP", "-a", "-p", String(process.pid), "-Fn"], { encoding: "utf8" });
    assert.equal(result.status, 0, "actual fixture process file observation must succeed");
    assert.equal(result.stderr, "");
    return result.stdout.split("\n").filter(line => [path, path + "-wal", path + "-shm"].some(file => line === "n" + file));
  }
  function closeDatabases() { for (const database of openDatabases.splice(0)) database.close(); }

  function seedQueuedRun(
    stateRoot: string,
    clock: TestClock,
    run: Record<string, unknown>,
    resolved = resolvedSettings(stateRoot, clock),
  ): void {
    const database = open(stateRoot, clock);
    try {
      const parsedRun = RunRecordSchema.parse(run);
      database.withAuthorityTransaction((repositories) => {
        const retained = repositories.configSnapshots.get(parsedRun.envelope.configSnapshotId);
        const configSnapshotId = retained === undefined ? parsedRun.envelope.configSnapshotId : randomUUID();
        const snapshot = { ...PREFERENCES_SNAPSHOT,
          configSnapshotId,
          revision: readSettings(repositories).revision,
          fingerprint: resolved.fingerprint,
          capturedAt: clock.now().toISOString(),
          capturedBy: "local-operator",
          config: resolved.config,
          provenance: resolved.provenance,
        };
        if (repositories.runtimeConfig.get() === undefined) {
          repositories.runtimeConfig.initialize(snapshot);
        } else assert.equal(repositories.configSnapshots.insert(snapshot).state, "inserted");
        if (retained !== undefined) assert.deepEqual(repositories.configSnapshots.get(parsedRun.envelope.configSnapshotId), retained);
        assert.equal(repositories.runs.enqueue({
          ...parsedRun,
          envelope: { ...parsedRun.envelope, configSnapshotId, configFingerprint: resolved.fingerprint },
        }).state, "inserted");
      });
      const queued = database.authority.runs.get(parsedRun.envelope.runId); assert.ok(queued);
      createTimelineEmitter({ repository: database.authority.timelineEvents, clock }).emit(runQueuedSpanEvent({
        run: queued, actorId: ActorIdSchema.parse("local-operator"), title: "Synthetic queued worker fixture",
      }));
    } finally {
      database.close();
    }
  }

  function reopen(stateRoot: string, clock: TestClock): AuthorityDatabase {
    const database = open(stateRoot, clock);
    openDatabases.push(database);
    return database;
  }

  function ensureBaselineRuntimeConfig(repoRoot: string, clock: TestClock): void {
    const fixture = owner(repoRoot);
    const database = open(repoRoot, clock);
    try {
      database.withAuthorityTransaction((repositories) => {
        if (repositories.runtimeConfig.get() !== undefined) return;
        const resolved = resolveConfigWithProvenance(readSettings(repositories).settings, hostConfigFacts({}), clock, { stateRoot: fixture.stateRoot, artifactRoot: fixture.admission.artifactRoot });
        const configSnapshotId = "66666666-6666-4666-8666-666666666666";
        repositories.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT,
          configSnapshotId,
          revision: readSettings(repositories).revision,
          fingerprint: resolved.fingerprint,
          capturedAt: clock.now().toISOString(),
          capturedBy: "local-operator",
          config: resolved.config,
          provenance: resolved.provenance,
        });
      });
    } finally {
      database.close();
    }
  }

  function composeInput(options: Readonly<{
    repoRoot: string;
    clock: TestClock;
    sessions: SessionFactoryHarness;
    poolIndex: PositiveInt;
    args?: readonly string[];
    stopSignal?: AbortSignal;
    lines?: string[];
  }>) {
    ensureBaselineRuntimeConfig(options.repoRoot, options.clock);
    const slots = open(options.repoRoot, options.clock);
    try { slots.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, WORKFLOW_ID, options.poolIndex, options.clock.now().toISOString())); }
    finally { slots.close(); }
    const lifetimeLock = owner(options.repoRoot).lifetime;
    return {
      lifetimeLock,
      preflightRunnerFactory: healthyRuntimePreflightRunners,
      isolation: rebuildRuntimeIsolation,
      args: options.args ?? [WORKFLOW_ID, "--pool-index", String(options.poolIndex), "--drain"],
      env: {},
      clock: options.clock,
      ids: { uuid: randomUUID },
      admission: owner(options.repoRoot).machine,
      openDatabase: (input: unknown, clock: Clock, slowOperation?: SlowOperationHook) => FixtureDatabase.open(input, clock,
        undefined, undefined, undefined, undefined, slowOperation),
      repoRoot: options.repoRoot,
      sessionFactory: options.sessions.factory,
      duoCeremony: duoCeremonyGatesOver(reopen(owner(options.repoRoot).stateRoot, options.clock), options.clock, new ManualScheduler(options.clock)),
      stopSignal: options.stopSignal ?? new AbortController().signal,
      heartbeatIntervalMs: 600_000,
      write: (line: string): void => {
        options.lines?.push(line);
      },
    } as const;
  }
  function captureSyntheticClosure(repoRoot: string, clock: TestClock, createStore: typeof createCredentialStore) {
    const fixture = owner(repoRoot);
    const lifetimeLock = fixture.lifetime;
    let issued: RuntimeAdmission | undefined, store: ReturnType<typeof createCredentialStore> | undefined;
    let database: AuthorityDatabase | undefined;
    let report: workerLoops.WorkerLoopReport | undefined;
    let descriptorsObserved = false;
    const loop = workerLoops.runWorkerLoop;
    const loopSpy = vi.spyOn(workerLoops, "runWorkerLoop").mockImplementation(async (...args) => {
      report = await loop(...args); return report;
    });
    return {
      createStore(options: Parameters<typeof createCredentialStore>[0]) {
        assert.equal(options.stateRoot, fixture.stateRoot);
        issued = options.admission; store = createStore(options); return store;
      },
      openDatabase(options: unknown, openClock: Clock) {
        assert.ok(issued); assert.ok(store);
        database = AuthorityDatabase.open(issued, options, openClock, undefined, undefined, undefined, store);
        bindFixtureLogQueue(database);
        descriptorsObserved = databaseDescriptors(fixture.stateRoot).length > 0;
        assert.equal(descriptorsObserved, true);
        return database;
      },
      get report() { return report; },
      assertHeld() {
        assert.ok(issued); issued.assertLive(); lifetimeLock.assertHeld(); assert.ok(database);
        assert.equal(descriptorsObserved, true);
        fixture.machine.assertLive();
      },
      async closeAfterSyntheticFailure(resourceCloses: readonly (() => Promise<unknown>)[]) {
        this.assertHeld();
        const results = await Promise.allSettled(resourceCloses.map(async close => close()));
        const failures = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
        if (failures.length > 0) throw new AggregateError(failures, "fixture resource closure remained unproved");
        assert.ok(database); database.close(); closeDatabases();
        assert.equal(databaseDescriptors(fixture.stateRoot).length, 0);
        assert.ok(issued); issued.release();
        assert.throws(() => issued?.assertLive());
        lifetimeLock.assertHeld();
      },
      restore() { loopSpy.mockRestore(); },
    };
  }
  async function concurrentWorkers(repoRoot: string, clock: TestClock) {
    const children: ChildProcess[] = [], exits: Promise<unknown[]>[] = [], closes: Promise<unknown[]>[] = [];
    const replies: Promise<{ state: "ready" | "report" | "failed"; detail: string }>[] = [];
    const diagnosticCodes: Set<string>[] = [];
    const message = z.strictObject({ state: z.enum(["ready", "report", "failed"]), detail: z.string() });
    const fixture = owner(repoRoot), expected = statSync(fixture.path), database = open(repoRoot, clock);
    using _controllerDatabase = { [Symbol.dispose]: () => database.close() };
    const active = database.authority.runtimeConfig.get(); assert.ok(active);
    const settingsRevision = readSettings(database.authority).revision;
    database.withAuthorityTransaction(repositories => { for (const index of [1, 2, 3]) admitFixtureSlot(repositories, WORKFLOW_ID, index, clock.now().toISOString()); });
    assert.ok(statSync(fixture.path + "-wal").size > 32);
    const report = z.strictObject({ pid: z.number().int().positive(), profileId: z.uuid(), databaseIdentity: z.string(),
      device: z.number(), inode: z.number(), configFingerprint: z.string(), settingsRevision: z.number().int().positive(),
      workerId: z.string(), outcomes: z.array(z.string()), closure: z.literal("proved"), stopped: z.string(),
      loadedParsers: z.array(z.string()), preflightFailure: WorkerPreflightRefusalSchema.pick({ code: true, reason: true }).extend({ phase: z.enum(["boot", "claim"]) }).optional() });
    let failure: unknown;
    let reports: z.infer<typeof report>[] = [];
    const logWriter = startLogWriter({ statePath: fixture.path, root: fixture.stateRoot, onFault: error => { failure ??= error; } });
    try {
      await logWriter.ready;
      const lifetimeLock = fixture.lifetime;
      for (const index of [1, 2, 3]) {
        const child = spawn(process.execPath, ["--import", testProcessImport(), fileURLToPath(workerCompositionChildUrl),
          repoRoot, String(index), clock.now().toISOString(), String(lifetimeLock.port)], { cwd: process.cwd(), stdio: ["ignore", "ignore", "ignore", "ipc"] });
        children.push(child);
        const codes = new Set<string>();
        diagnosticCodes.push(codes);
        closes.push(once(child, "close"));
        const exited = once(child, "exit"); exits.push(exited);
        const awaitingReady = Promise.race([once(child, "message"), exited.then(() => { throw new Error("worker fixture exited before ready"); })]);
        await lifetimeLock.share(child);
        const ready = message.parse((await awaitingReady)[0]);
        assert.equal(ready.state, "ready");
        assert.equal(z.strictObject({ pid: z.number().int().positive() }).parse(JSON.parse(ready.detail)).pid, child.pid);
        const result = Promise.withResolvers<z.infer<typeof message>>();
        const receiver = createWorkerLogReceiver(logWriter, reply => { if (child.connected) child.send(reply); }, result.reject);
        child.on("message", (raw: unknown) => {
          if (typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "worker-ready") child.send({ kind: "worker-log-enabled" });
          const log = WorkerLogMessageSchema.safeParse(raw);
          if (log.success) {
            if (log.data.kind === "worker-log-append" && log.data.record.payload.kind === "debug") {
              const { code } = log.data.record.payload.event;
              if (code !== undefined) codes.add(code);
            }
            receiver.receive(log.data);
          }
          const terminal = message.safeParse(raw);
          if (terminal.success) result.resolve(terminal.data);
        });
        replies.push(Promise.race([result.promise, exited.then(() => { throw new Error("worker fixture exited before report"); })]));
      }
      for (const child of children) child.send("run");
      reports = await Promise.all(replies.map(async (reply, index) => {
        const result = await reply; assert.equal(result.state, "report", result.detail);
        const value = report.parse(JSON.parse(result.detail));
        const codes = [...diagnosticCodes[index] ?? []].join(", ");
        assert.equal(value.stopped, "idle", `Worker ${index + 1} stopped as ${value.stopped} with diagnostics ${codes}: ${JSON.stringify(value.preflightFailure)}`);
        assert.equal(value.pid, children[index]?.pid); assert.equal(value.profileId, fixture.admission.profileBinding.profileId);
        assert.equal(value.databaseIdentity, AuthorityDatabase.stopped.sourceDatabaseIdentity(fixture.admission.upgrade.authorityBackupExpectedSource()));
        assert.equal(value.device, expected.dev); assert.equal(value.inode, expected.ino);
        assert.equal(value.configFingerprint, active.configFingerprint); assert.equal(value.settingsRevision, settingsRevision);
        return value;
      }));
      assert.equal(new Set(reports.map(value => value.pid)).size, 3);
      for (const exit of exits) assert.deepEqual(await exit, [0, null]);
      for (const close of closes) assert.deepEqual(await close, [0, null]);
    } catch (error) { failure = error; }
    const cleanupFailures: unknown[] = [];
    for (const [index, child] of children.entries()) {
      try {
        if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await exits[index]; }
        await closes[index];
      } catch (error) { cleanupFailures.push(error); }
    }
    try { await logWriter.close(); } catch (error) { cleanupFailures.push(error); }
    if (failure !== undefined || cleanupFailures.length > 0) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...cleanupFailures], "worker fixture children failed");
    return reports;
  }
  const cleanup = async () => {
    closeDatabases();
    for (const [root, fixture] of profiles) { await fixture.close(); profiles.delete(root); }
  };
  return { openDatabases, NOW, POOL_INDEX_1, repoRootWithState, seedQueuedRun, reopen, ensureBaselineRuntimeConfig,
    resolvedSettings, profileAdmission, stateRootFor, captureSyntheticClosure, concurrentWorkers, databaseDescriptors, closeDatabases, composeInput, cleanup };
}
