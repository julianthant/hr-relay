import type { GateSourceRuntime } from "../../../../src/backend/runtime/gates/gate-source-runtime.js";
import { eligibilityRead, retryingRead, sourceBoundReadStores } from "../../fixtures/source-bound-read-fixtures.js";
import { defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import type { StepOmissions } from "../../../../src/models/workflow/step-omission.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { CONFIG_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { testRunContinuation, testRunLifecycle, testWorkerLifetime, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import assert from "node:assert/strict";
import { createBoundProfileFixture, boundProfileCredentials } from "../admission-fixture.js";
import { createCommandKernel, type CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { runWorkerLoop, type WorkerLoopReport } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { createWriteSequencer, type WriteSequencerHooks } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { LOCAL_OPERATOR_ACTOR_ID, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";

import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_KEY, WRITE_FIXTURE_NOW, WRITE_FIXTURE_WORKFLOW_ID,
} from "../../fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, createWriteFixtureWorld, writeFixtureSessions, type WriteFixtureWorld } from "../../fixtures/write-sequencer-fixtures.js";
import { writeFixtureDescriptor, writeFixtureQueuedRun } from "../../fixtures/write-sequencer-descriptors.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { ManualScheduler, recordingEmitter, recordingLogger, type RecordingEmitter } from "../phase1f-executor-harness.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { registerBoundFixtureWorker } from "../synthetic-database-admission.js";

interface RoundTrip {
  readonly stores: ReturnType<typeof defineTaskStoreRegistry>;
  readonly profile: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  readonly database: AuthorityDatabase;
  readonly clock: TestClock;
  readonly world: WriteFixtureWorld;
  readonly kernel: CommandKernel;
  readonly scheduler: ManualScheduler;
  readonly enqueue: (runId?: string, attempt?: number, stepOmissions?: StepOmissions, dryRun?: boolean) => void;
  readonly park: (failCommit?: boolean, sessionId?: string) => Promise<WorkerLoopReport>;
  readonly resume: (gateSources?: GateSourceRuntime, flushDiagnostics?: () => Promise<void>, beforeFence?: () => Promise<void>, stopSignal?: AbortSignal) => Promise<WorkerLoopReport>;
  readonly restart: (updated?: typeof writeFixtureDescriptor) => { database: AuthorityDatabase; resume: (gateSources?: GateSourceRuntime) => Promise<WorkerLoopReport> };
  readonly restoreBackup: () => Promise<{ database: AuthorityDatabase; resume: () => Promise<WorkerLoopReport> }>;
  readonly logs: ReturnType<typeof recordingLogger>["entries"];
  readonly spans: RecordingEmitter["events"];
}

function parkedIntent(database: AuthorityDatabase) {
  const intent = database.authority.writeIntents.findByPermanentKey("ucpath", WRITE_FIXTURE_KEY);
  assert.ok(intent, "the fence must have created a permanent-key intent");
  return intent;
}

function resolutionCommands(openDatabases: AuthorityDatabase[]) {
  let commandSequence = 0;

  function nextCommandId(): string {
    commandSequence += 1;
    const tail = String(commandSequence).padStart(4, "0");
    return `cccccccc-${tail}-4000-8000-${tail}00000000`;
  }

  function resolutionCommand(
    type: "recheck-write" | "resolve-write-absent" | "fail-read-back",
    target: Readonly<{
      runId: string;
      expectedVersion: number;
      writeIntentId: string;
      intentGeneration: number;
    }>,
    payload: Record<string, unknown>,
  ) {
    const database = openDatabases.at(-1); assert.ok(database);
    const intent = database.authority.writeIntents.get(target.writeIntentId); assert.ok(intent);
    assert.equal(intent.status, "parked"); if (intent.status !== "parked") throw new Error("fixture requires parked intent");
    return {
      commandId: nextCommandId(),
      requestedAt: WRITE_FIXTURE_NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type,
      target: { ...target, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
      payload: { ...(type === "recheck-write" ? { operatorConfirmedSaved: true } : {}), ...payload, occurrenceKeyDigest: intent.idempotencyKeyDigest },
    };
  }
  return { nextCommandId, resolutionCommand };
}

type BoundProfile = Awaited<ReturnType<typeof createBoundProfileFixture>>;

async function backUpAndRestore(profile: BoundProfile, database: AuthorityDatabase, clock: TestClock) {
  const { admission, path, stateRoot, workspace } = profile;
  const directory = join(stateRoot, "backups", "authority");
  const { manifests: [manifest] } = await new AuthorityBackupService(admission, database.backup, { directory }, clock)
    .request({ trigger: "graceful-drain", requiredGeneration: database.getMeta().authorityGeneration });
  assert.ok(manifest);
  database.close();
  await new OfflineAuthorityRestoreService(profileBrowserClosure, admission, { authorityPath: path, busyTimeoutMs: 250,
    suspectDirectory: join(stateRoot, "backups", "suspects"), processLockRoot: join(workspace, rebuildRuntimeIsolation.processLockRoot) },
  async () => undefined, clock, undefined, boundProfileCredentials(admission))
    .restore({ manifestPath: join(directory, `${manifest.backupFileName}.manifest.json`) }, admission.machine.acquireOfflineMaintenance());
  const { credentials } = profile.renewAfterRestore();
  return AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock, credentials });
}

type OpenFixtures = Readonly<{ profiles: Map<AuthorityDatabase, BoundProfile>; openDatabases: AuthorityDatabase[] }>;

function replaceDatabase({ profiles, openDatabases }: OpenFixtures, database: AuthorityDatabase, successor: AuthorityDatabase, profile: BoundProfile) {
  profiles.delete(database);
  profiles.set(successor, profile);
  openDatabases[openDatabases.indexOf(database)] = successor;
  return successor;
}

async function reopenFromBackup(fixtures: OpenFixtures, database: AuthorityDatabase, clock: TestClock) {
  const profile = fixtures.profiles.get(database);
  assert.ok(profile);
  const successor = replaceDatabase(fixtures, database, await backUpAndRestore(profile, database, clock), profile);
  for (const { workerId } of successor.authority.workerSlots.active(WRITE_FIXTURE_WORKFLOW_ID)) {
    registerBoundFixtureWorker({ database: successor, path: profile.path, workerId, clock });
  }
  return successor;
}

function fixtureResources() {
  const roots: string[] = [];
  const profiles = new Map<AuthorityDatabase, BoundProfile>();
  const openDatabases: AuthorityDatabase[] = [];

  async function open() {
    const profile = await createBoundProfileFixture();
    roots.push(profile.workspace);
    const clock = manualClock(new Date(WRITE_FIXTURE_NOW));
    let database: AuthorityDatabase;
    try {
      database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "unit-test" },
        { clock, credentials: boundProfileCredentials(profile.admission) });
    } catch (error) {
      const failures: unknown[] = [error];
      try { await profile.close(); } catch (cleanupError) { failures.push(cleanupError); }
      if (failures.length > 1) throw new AggregateError(failures, "parked fixture opening cleanup failed", { cause: error });
      throw error;
    }
    profiles.set(database, profile);
    openDatabases.push(database);
    const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, hostConfigFacts({}), clock,
      { stateRoot: profile.stateRoot, artifactRoot: profile.admission.artifactRoot });
    const active = database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, config: resolved.config,
      fingerprint: resolved.fingerprint, provenance: resolved.provenance });
    return { profile, database, clock, active };
  }
  async function cleanup(): Promise<void> {
    const failures: unknown[] = [];
    for (const database of openDatabases.splice(0)) {
      try { database.close(); await profiles.get(database)?.close(); profiles.delete(database); }
      catch (error) { failures.push(error); }
    }
    roots.splice(0);
    if (failures.length > 0) throw new AggregateError(failures, "parked write fixture cleanup failed");
  }
  function reopen(database: AuthorityDatabase, clock: TestClock) {
    const profile = profiles.get(database);
    assert.ok(profile);
    return replaceDatabase({ profiles, openDatabases }, database, profile.renewAfterSessionChange(database, clock), profile);
  }
  return { roots, openDatabases, cleanup, open, reopen,
    reopenFromBackup: (database: AuthorityDatabase, clock: TestClock) => reopenFromBackup({ profiles, openDatabases }, database, clock) };
}

function prepareWorker({ database, clock, profile, active }: Awaited<ReturnType<ReturnType<typeof fixtureResources>["open"]>>,
  resolutionDescriptor: AnyWorkflowDescriptor, resolutionHooks?: WriteSequencerHooks, commit?: Parameters<typeof buildWriteFixtureRegistry>[1]) {
  const world = createWriteFixtureWorld();
  const writes = buildWriteFixtureRegistry(world, commit);
  const contract = descriptorRuntimeNodes(resolutionDescriptor).some(node => node.kind === "task" && node.uses === retryingRead) ? retryingRead : eligibilityRead;
  const reads = sourceBoundReadStores(world, undefined, undefined, contract);
  const stores = descriptorRuntimeNodes(resolutionDescriptor).some(node => node.kind === "task" && node.uses === contract)
    ? defineTaskStoreRegistry([...reads.stores, ...writes.stores], {
      scenarioIds: [...reads.corpus.scenarioIds, ...writes.corpus.scenarioIds], tasks: [...reads.corpus.tasks, ...writes.corpus.tasks],
    }) : writes;
  const sessions = writeFixtureSessions(world);
  const scheduler = new ManualScheduler(clock);
  const ids = sequentialIdFactory("c");
  const { log, entries: logs } = recordingLogger();
  const recorded = recordingEmitter(), emitter = recorded.emitter;

  const resolve = (workflowId: string) => workflowId === resolutionDescriptor.id ? resolutionDescriptor : undefined;
  const kernel = createCommandKernel({
    applicationQuitAvailable: true,
    lifecycle: new RunRecordService({ database, clock, resolveDescriptor: resolve, ids: sequentialIdFactory("e"), publishQueued: () => {} }),
    appVersion: "0.1.0",
    configIdentity: { configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId },

    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    clock,
    ids: sequentialIdFactory("d"),
    descriptors: { resolve },
    writeResolution: createWriteResolutionExecutor({
      hooks: resolutionHooks,
      continuation: testRunContinuation(database, clock),
      descriptors: { resolve },
      ids
    }),
    workerRuntime: { pool: unusedWorkerPool() },
  });
  return { database, clock, profile, active, world, stores, sessions, scheduler, ids, log, logs, recorded, emitter, kernel };
}

function workerResume({ database, clock, profile, stores, sessions, scheduler, ids, log, emitter }: ReturnType<typeof prepareWorker>,
  executionDescriptor: typeof writeFixtureDescriptor) {
  return (gateSources?: GateSourceRuntime, flushDiagnostics?: () => Promise<void>, beforeFence?: () => Promise<void>, stopSignal = new AbortController().signal) => runWorkerLoop({
      ...(gateSources && { gateSources }),
      ...(flushDiagnostics === undefined ? {} : { flushDiagnostics }),
      ...testWorkerPorts(database, clock, { path: profile.path, descriptor: executionDescriptor, poolIndex: 1 }),
      workflowId: WorkflowIdSchema.parse(executionDescriptor.id),
      workerId: WorkerIdSchema.parse(testWorkerLifetime(database, executionDescriptor.id, 1).workerId),
      descriptor: executionDescriptor,
      stores,
      authority: database,
      sessionFactory: sessions.factory,
      emitter,
      clock,
      ids,
      scheduler,
      taskDeadlineMs: 60_000,
      sessionAcquireMs: 20_000,
      duoCeremony: duoCeremonyGatesOver(database, clock, scheduler),
      heartbeatIntervalMs: 600_000,
      idleRepollMs: 1_000,
      log,
      stopSignal,
      exitWhenIdle: true,
      writeSequencerFor: (manager) => createWriteSequencer({
        ...(beforeFence === undefined ? {} : { flushDiagnostics: beforeFence }),
        lifecycle: testRunLifecycle(database, clock),
        stores,
        authority: database,
        sessions: manager,
        emitter,
        clock,
        ids,
        scheduler,
        taskDeadlineMs: 60_000,
        operator: "local-operator",
        log
      }),
    });
}

export function createParkedWriteRoundTripTestWorld(queuedRun = writeFixtureQueuedRun) {
  const { roots, openDatabases, cleanup, open, reopen, reopenFromBackup } = fixtureResources();
  async function roundTrip(resolutionDescriptor: AnyWorkflowDescriptor = writeFixtureDescriptor, resolutionHooks?: WriteSequencerHooks, executionDescriptor = writeFixtureDescriptor,
    commit?: Parameters<typeof buildWriteFixtureRegistry>[1]): Promise<RoundTrip> {
    const prepared = prepareWorker(await open(), resolutionDescriptor, resolutionHooks, commit);
    const { profile, database, clock, active, world, kernel, scheduler, recorded } = prepared;
    let sessionId: string | undefined;
    const enqueue = (runId?: string, attempt = 1, stepOmissions?: StepOmissions, dryRun = false) => {
      const queued = RunRecordSchema.parse(queuedRun({ runId, dryRun }));
      const run = RunRecordSchema.parse({ ...queued, ...(sessionId === undefined ? {} : { sessionId }), envelope: { ...queued.envelope, attempt,
        ...(stepOmissions === undefined ? {} : { stepOmissions }),
        ...(attempt === 1 ? {} : { traceId: "wf-090000-3333" }), contractFingerprint: executionDescriptor.contractFingerprint,
        configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint } });
      assert.equal(database.authority.runs.enqueue(run).state, "inserted");
      createTimelineEmitter({ repository: database.authority.timelineEvents, clock }).emit(
        runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Synthetic write-resolution rehearsal" }));
    };
    const park = async (failCommit = true, batchId?: string) => {
      sessionId = batchId;
      enqueue();

      world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      if (failCommit) world.commitThrows = new Error("browser crashed mid-click");
      return resume();
    };
    const resume = workerResume(prepared, executionDescriptor);
    let current = database;
    const restart = (updated = executionDescriptor) => {
      current = reopen(current, clock);
      return { database: current, resume: workerResume({ ...prepared, database: current }, updated) };
    };
    const restoreBackup = async () => {
      const successor = await reopenFromBackup(database, clock);
      return { database: successor, resume: workerResume({ ...prepared, database: successor }, executionDescriptor) };
    };
    return { profile, database, clock, world, kernel, scheduler, enqueue, park, resume, restart, restoreBackup, stores: prepared.stores, logs: prepared.logs, spans: recorded.events };
  }

  return { roots, openDatabases, cleanup, roundTrip, parkedIntent, ...resolutionCommands(openDatabases) };
}
