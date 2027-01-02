import { testProcessImport } from "../../compiled-process.js";
import { fork, type Serializable } from "node:child_process";
import { connectRaceWorker, closeRaceConnections, failureTerminalRequest } from "./run-record-race.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import type { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { randomUUID } from "node:crypto";
import { detachBoundFixtureWorkers } from "../synthetic-database-admission.js";
import { createBoundProfileFixture } from "../admission-fixture.js";
import { fenceWriteFixture } from "../write-fence-fixture.js";
import { releaseSeededWriteOwners } from "../timeline-write-fixture.js";
import { deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { protectedSubjectDisplay } from "../../../../src/backend/runs/start/protected-input.js";
import { retainedRunProtectedBindings } from "../../../../src/models/write-safety/protected-input.js";
import { RunRecordService, requireLifecycleApplied, type CreateRunRequest } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { RuntimeConfigClaimTokenSchema } from "../../../../src/models/config/runtime-generation.js";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { manualClock, type Clock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, NOW, UUID_1, WRITE_INTENT_ATTEMPTING, WRITE_ATTEMPT } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { testWorkerPorts, testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { AuthorityLifecycleHooks, AuthorityTerminalizationHooks } from "../../../../src/backend/storage/sqlite/authority-repositories.js";

export const CANONICAL_WORKER_ID = "person-lookup-worker-1";
const WORKER_ID = CANONICAL_WORKER_ID;

export function recoverInterruptedTestRun(database: AuthorityDatabase, clock: Clock, runId: string, lifetime: RuntimeLifetimeLock) {
  const run = database.authority.runs.get(runId);
  assert.ok(run);
  const claim = runClaim(run);
  assert.ok(claim);
  return requireLifecycleApplied(testRunService(database, clock).recoverCrash({ commandId: randomUUID(), runId,
    expectedVersion: run.version, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
    now: clock.now().toISOString() }, lifetime));
}

function created(service: RunRecordService, request: CreateRunRequest) {
  const outcome = service.create(request);
  assert.equal(outcome.state, "applied");
  if (outcome.state !== "applied") throw new Error("create did not apply");
  return outcome.run;
}

function parkedWriteIntent(database: AuthorityDatabase, run: RunRecord,
  input: Readonly<{ writeIntentId: string; code: "unknown" | "operator-required"; message: string }>) {
  const proof = { ...WRITE_INTENT_ATTEMPTING.bindingProof, runId: run.envelope.runId,
    attempt: run.envelope.attempt, afterPrepareSpanPath: `${run.envelope.traceId}/termination/prepare` };
  const bindingProofDigest = deriveWriteBindingProofDigest(proof);
  const intent = { ...WRITE_INTENT_ATTEMPTING, writeIntentId: input.writeIntentId,
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId, runId: run.envelope.runId,
    runAttempt: run.envelope.attempt, bindingProof: proof, bindingProofDigest };
  database.withAuthorityTransaction(repositories => {
    fenceWriteFixture(database, { intent, attempt: { ...WRITE_ATTEMPT, writeIntentId: intent.writeIntentId,
      runId: intent.runId, runAttempt: intent.runAttempt, bindingProof: proof, bindingProofDigest } });
    repositories.writeIntents.parkAttempt({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      expectedVersion: intent.version, code: input.code, message: input.message, now: NOW,
      authorityReason: deriveWriteAuthorityReason(input.code === "unknown" ? "post-click-verifier-unknown"
        : "manual-confirmation-required", "probe", input.message) });
  });
  const parked = database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(parked && parked.status === "parked");
  return parked;
}

function runService(database: AuthorityDatabase, clock: ReturnType<typeof manualClock>) {
  let next = 100;
  const published: RunRecord[] = [];
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const service = new RunRecordService({
    resolveDescriptor: id => [personLookupDescriptor, writeFixtureDescriptor].find(descriptor => descriptor.id === id),
    database, clock,
    ids: { uuid: () => `10000000-0000-4000-8000-${String(next++).padStart(12, "0")}` },
    publishQueued: (run) => {
      assert.equal(database.authority.runs.get(run.envelope.runId)?.version, 1);
      const display = protectedSubjectDisplay(retainedRunProtectedBindings(run), () => ({ title: "Synthetic run" }));
      emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, ...display }));
      database.afterAuthorityCommit(() => published.push(run));
    },
  });
  return { service, published };
}

async function raceConnection(data: Serializable, lifetime: RuntimeLifetimeLock) {
  const worker = fork(new URL("../../../support/processes/run-record-race-worker.ts", import.meta.url), [String(lifetime.port)], {
    execArgv: ["--import", testProcessImport()], stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  worker.stdout?.resume(); worker.stderr?.resume();
  return connectRaceWorker(worker, data, lifetime);
}

function databaseCloser(database: AuthorityDatabase, clock: Clock, options?: { interrupted: boolean }) {
  let databaseClosed = false, databaseCloseFailure: { error: unknown } | undefined;
  const closeDatabase = () => {
    if (databaseCloseFailure !== undefined) throw databaseCloseFailure.error;
    if (databaseClosed) return;
    try {
      if (options?.interrupted === true) detachBoundFixtureWorkers(database);
      else releaseSeededWriteOwners(database, clock.now().toISOString());
      database.close(); databaseClosed = true;
    } catch (error) { databaseCloseFailure = { error }; throw error; }
  };
  return closeDatabase;
}

function fixtureFactory(cleanups: (() => void | Promise<void>)[], serviceDatabases: WeakMap<RunRecordService, AuthorityDatabase>) {
  async function fixture(
    terminalizationHooks?: AuthorityTerminalizationHooks,
    lifecycleHooks?: AuthorityLifecycleHooks,
    options?: { interrupted: boolean; windowsSeed?: true; nativePaths?: boolean },
  ) {
    const profile = await createBoundProfileFixture({ sharedMachine: true, windowsSeed: options?.windowsSeed === true });
    const root = profile.stateRoot;
    cleanups.push(async () => await profile.close());
    const clock = manualClock(new Date(NOW));
    const database = AuthorityDatabase.open(
      { path: join(root, "state.db"), migrationOwner: "unit-test", busyTimeoutMs: 250 },
      { clock, terminalizationHooks, lifecycleHooks },
    );
    const closeDatabase = databaseCloser(database, clock, options);
    cleanups.push(closeDatabase);
    const snapshot = options?.nativePaths === true ? { ...CONFIG_SNAPSHOT, ...resolveConfigWithProvenance({}, { primaryDisplay: null }, clock,
      { stateRoot: root, artifactRoot: profile.admission.artifactRoot }) } : CONFIG_SNAPSHOT;
    const active = database.authority.runtimeConfig.initialize(snapshot);
    testWorkerPorts(database,clock,{path:join(root,"state.db"),descriptor:personLookupDescriptor,poolIndex:1});
    const runtimeConfig = RuntimeConfigClaimTokenSchema.parse({
      generation: active.generation, settingsRevision: active.settingsRevision,
      settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint,
    });
    const { service, published } = runService(database, clock);
    serviceDatabases.set(service, database);
    const request: CreateRunRequest = {
      commandId: UUID_1, code: "pl", matchKey: "synthetic-item", workflow: WORKFLOW_ID,
      descriptorVersion: QUEUED_RUN.envelope.descriptorVersion,
      contractFingerprint: QUEUED_RUN.envelope.contractFingerprint,
      configFingerprint: snapshot.fingerprint,
      configSnapshotId: snapshot.configSnapshotId,
      resolvedInstance: RunRecordSchema.parse(QUEUED_RUN).envelope.resolvedInstance,
      priority: "bulk", shape: "single", dryRun: QUEUED_RUN.envelope.dryRun,
      input: QUEUED_RUN.input, runtimeConfig,
    };
    return { database, service, clock, request, runtimeConfig, published, root, lifetime: profile.lifetime, admission: profile.admission, machine: profile.machine,
      async closeController() { closeDatabase(); await profile.closeController(); } };
  }
  return fixture;
}

function runningFixture(serviceDatabases: WeakMap<RunRecordService, AuthorityDatabase>) {
  function runningRun(service: RunRecordService, request: CreateRunRequest, runtimeConfig: unknown) {
    const database = serviceDatabases.get(service);
    if (database === undefined) throw new Error("run-service-fixture-owner-missing");
    const run = created(service, {
      ...request,
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
    });
    const claim = service.claimNext({
      commandId: "82000000-0000-4000-8000-000000000001",
      workflow: WORKFLOW_ID,
      workerId: WORKER_ID,
      runtimeConfig,
    });
    if (claim.state !== "applied") throw new Error("claim refused");
    const validating = service.workerTransition({
      commandId: "82000000-0000-4000-8000-000000000002",
      runId: run.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      lifecycle: { state: "validating", workerId: WORKER_ID, claimedAt: NOW, heartbeatAt: NOW },
    });
    if (validating.state !== "applied") throw new Error("validating transition refused");
    const running = service.workerTransition({
      commandId: "82000000-0000-4000-8000-000000000003",
      runId: run.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      lifecycle: {
        state: "running",
        workerId: WORKER_ID,
        claimedAt: NOW,
        heartbeatAt: NOW,
        currentNodeId: "crm-dates",
      },
    });
    if (running.state !== "applied") throw new Error("running transition refused");
    return running.run;
  }
  return runningRun;
}

export function createRunRecordServiceTestWorld() {
  const cleanups: (() => void | Promise<void>)[] = [];
  const serviceDatabases = new WeakMap<RunRecordService, AuthorityDatabase>();
  const fixture = fixtureFactory(cleanups, serviceDatabases);
  const runningRun = runningFixture(serviceDatabases);
  async function interruptedFixture({ dryRun, ...options }: { windowsSeed?: true; nativePaths?: boolean; dryRun?: boolean } = {}) {
    const f = await fixture(undefined, undefined, { interrupted: true, ...options });
    const lock = f.lifetime;
    const run = runningRun(f.service, dryRun === undefined ? f.request : { ...f.request, dryRun }, f.runtimeConfig);
    return { ...f, lock, run, recoveryRequest: { commandId: randomUUID(), runId: run.envelope.runId,
      expectedVersion: run.version, claim: { workerId: WORKER_ID, claimGeneration: run.claimGeneration },
      now: f.clock.now().toISOString() } };
  }
  const cleanup = async () => {
    const failures: unknown[] = [];
    for (const dispose of [...cleanups].reverse()) {
      try { await dispose(); cleanups.splice(cleanups.indexOf(dispose), 1); }
      catch (error) { failures.push(error); }
    }
    if (failures.length !== 0) throw new AggregateError(failures, "run-service-fixture-closure-unproved");
  };
  return { cleanups, fixture, interruptedFixture, created, runningRun, parkedWriteIntent, raceConnection, closeRaceConnections, failureTerminalRequest, cleanup };
}
