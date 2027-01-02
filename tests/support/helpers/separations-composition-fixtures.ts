import assert from "node:assert/strict";
import { FINALIZATION_JOB_SUMMARY_READ } from "./kuali-finalization-data.js";
import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { admitProtectedInput } from "../../../src/backend/runs/start/protected-input.js";
import { protectedSecretSource } from "./protected-secret-source.js";
import { testRunLifecycle, testWorkerPorts } from "../fixtures/run-lifecycle-fixtures.js";
import { fixtureDuoCeremonyGates } from "./duo-ceremony-fixtures.js";
import { openBoundDatabaseFixture } from "./admission-fixture.js";
import { releaseSeededWriteOwners } from "./timeline-write-fixture.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { manualClock, type TestClock } from "../../../src/rules/time/clock.js";
import type { WriteSequencerContext } from "../../../src/backend/runtime/execution/run-execution-write.js";
import { createWriteSequencer, type ProductionWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { withBoundRunConfigFingerprint, WorkerSessionManager } from "../../../src/backend/runtime/workers/worker-sessions.js";
import { WorkerIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { type KualiObservedFinalizationFields } from "../../../src/models/ui/kuali-separation-finalization.js";
import { UcpathPendingSweepSettlementProofSchema, type UcpathTerminationEmploymentRecordObservation, type UcpathTransactionRow } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import type { RuntimeFlowNode } from "../../../src/models/workflow/graph.js";
import { AuthorityDatabase } from "./synthetic-storage-admission.js";
import { createDeterministicKualiDriver, createKualiFakeWorld, type KualiFakeWorld } from "../../../src/backend/systems/kuali/driver/fake.js";
import { createDeterministicUcpathSmartHrWorldDriver, createUcpathSmartHrFakeWorld, type UcpathSmartHrFakeWorld } from "../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { SeparationsCanonicalInput, SeparationsInput } from "../../../src/workflows/separations/workflow.js";
import { CONFIG_SNAPSHOT } from "../fixtures/phase1c-contract-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler, recordingEmitter, recordingLogger, sessionFactoryHarness } from "./phase1f-executor-harness.js";
import { sequentialIdFactory } from "../fixtures/phase1f-run-fixtures.js";
import { separationsDescriptor } from "./registered-workflows.js";
import {
  COMPOSITION_WORKFLOW_ID, COMPOSITION_ACTION_ID, COMPOSITION_DOCUMENT, COMPOSITION_EID,
  COMPOSITION_UCPATH_NAME, COMPOSITION_TIMEKEEPER, COMPOSITION_TIMEKEEPER_INITIALS, COMPOSITION_RECEIPT,
  COMPOSITION_WORKER_ID, COMPOSITION_RUN_ID, COMPOSITION_ITEM_ID, COMPOSITION_NOW,
  COMPOSITION_CONFIG_FINGERPRINT, SWEEP_NODE, COMPOSITION_RUN_INPUT, compositionPendingSet,
  COMPOSITION_SCOPE_OUTPUTS,
} from "./separations-composition-data.js";

export {
  COMPOSITION_ACTION_ID,
  COMPOSITION_DOCUMENT,
  COMPOSITION_EID,
  COMPOSITION_OTHER_EID,
  COMPOSITION_UCPATH_NAME,
  COMPOSITION_DOCUMENT_NAME,
  COMPOSITION_TIMEKEEPER,
  COMPOSITION_RECEIPT,
  COMPOSITION_WORKER_ID,
  COMPOSITION_NOW,
  SWEEP_NODE,
  TERMINATION_NODE,
  FINALIZE_NODE,
  COMPOSITION_KUALI_LDW,
  COMPOSITION_LAST_DAY_WORKED,
  COMPOSITION_SEPARATION_DATE,
  COMPOSITION_EFFECTIVE_DATE,
  COMPOSITION_DEPARTMENT_OPTION,
  COMPOSITION_FINALIZATION_FIELDS,
  COMPOSITION_RUN_INPUT,
  compositionPendingSet,
  TERMINATION_IDEMPOTENCY_KEY,
  FINALIZATION_IDEMPOTENCY_KEY,
  COMPOSITION_SCOPE_OUTPUTS
} from "./separations-composition-data.js";

export function assertCommittedPendingSweep(database: AuthorityDatabase, run: RunRecord, selectedId: string) {
  const { writeIntents } = database.authority;
  const sweep = writeIntents.listByRun(run.envelope.runId).find(intent => intent.taskId === "ucpath/delete-pending-terminations");
  assert.ok(sweep?.status === "committed");
  const proof = UcpathPendingSweepSettlementProofSchema.parse(writeIntents.getPublication(sweep.writeIntentId)?.ledger.proof.value);
  assert.equal(proof.selectedTransactionIds, selectedId);
}

export function compositionNode(id: string): Extract<RuntimeFlowNode, { kind: "transaction" }> {
  const node = descriptorRuntimeNodes(separationsDescriptor)
    .find((candidate): candidate is Extract<RuntimeFlowNode, { kind: "transaction" }> =>
      candidate.kind === "transaction" && String(candidate.id) === id);
  if (node === undefined) throw new Error(`the separations descriptor lost its "${id}" node`);
  return node;
}

export function compositionQueuedRun(
  options: Readonly<{ dryRun?: boolean }> = {},
): Record<string, unknown> {
  const admitted = admitProtectedInput(separationsDescriptor,
    [{ documentNumber: COMPOSITION_DOCUMENT, searchTimeoutMs: 15_000 }],
    protectedSecretSource({ profileName: COMPOSITION_TIMEKEEPER, profileInitials: COMPOSITION_TIMEKEEPER_INITIALS }))[0];
  if (admitted === undefined) throw new Error("fixture protected input admission missing");
  return {
    envelope: {
      runId: COMPOSITION_RUN_ID,
      workflow: COMPOSITION_WORKFLOW_ID,
      itemId: COMPOSITION_ITEM_ID,
      traceId: "sp-100000-2222",
      descriptorVersion: 1,
      contractFingerprint: separationsDescriptor.contractFingerprint, buildId: currentBuildId(),
      resolvedInstance: { kuali: "prod", ucpath: "prod", "new-kronos": "prod" },
      configFingerprint: COMPOSITION_CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
      shape: "single",
      priority: "bulk",
      dryRun: options.dryRun ?? false,
      attempt: 1,
      enqueuedAt: COMPOSITION_NOW,
    },
    input: {
      raw: admitted.raw,
      parsed: {
        schemaHash: deriveSchemaHash(SeparationsCanonicalInput, "output"),
        value: admitted.admitted,
        protectedBindings: admitted.bindings,
      },
      ingressSchemaHash: deriveSchemaHash(SeparationsInput, "input"),
    },
    lifecycle: { state: "queued" },
    claimGeneration: 0,
    version: 1,
    createdAt: COMPOSITION_NOW,
    updatedAt: COMPOSITION_NOW,
  };
}

export interface CompositionHarness {
  readonly profile: Awaited<ReturnType<typeof openBoundDatabaseFixture>>["profile"];
  readonly path: string;
  readonly closeController: () => Promise<void>;
  readonly ucpath: UcpathSmartHrFakeWorld;
  readonly kuali: KualiFakeWorld;
  readonly database: AuthorityDatabase;
  readonly clock: TestClock;
  readonly emitter: ReturnType<typeof recordingEmitter>;
  readonly ids: ReturnType<typeof sequentialIdFactory>;
  readonly sequencer: ProductionWriteSequencer;
  readonly bound: <Result>(work: () => Promise<Result>) => Promise<Result>;
  readonly dispose: () => void | Promise<void>;
}

function compositionWorlds(options: NonNullable<Parameters<typeof compositionHarness>[0]>) {
  const ucpath = createUcpathSmartHrFakeWorld({
    emplId: COMPOSITION_EID,
    displayedName: COMPOSITION_UCPATH_NAME,
    ...(options.rows === undefined ? {} : { rows: options.rows }),
    ...(options.employmentRecords === undefined ? {} : { employmentRecords: options.employmentRecords }),
    nextTransactionId: COMPOSITION_RECEIPT,
  });
  if (options.ucpathNameAfterStage !== undefined) {
    ucpath.displayedNameAfterStage = options.ucpathNameAfterStage;
  }
  const kuali = createKualiFakeWorld({
    actionId: COMPOSITION_ACTION_ID,
    documentNumber: COMPOSITION_DOCUMENT,
    displayedEid: COMPOSITION_EID,
  });
  if (options.persistedFinalization !== undefined) {
    kuali.persistedFinalization = { ...options.persistedFinalization };
  }
  if (options.kualiEidAfterStage !== undefined) {
    kuali.displayedEidAfterStage = options.kualiEidAfterStage;
  }
  if (options.kualiCommitDoesNotPersist === true) kuali.commitFinalizationDoesNotPersist = true;
  return { ucpath, kuali };
}

async function compositionSessions(database: AuthorityDatabase, clock: TestClock, { ucpath, kuali }: ReturnType<typeof compositionWorlds>) {
  const sessions = sessionFactoryHarness({
    ucpath: () => ({
      ...createDeterministicUcpathSmartHrWorldDriver(ucpath, () => clock.now()),
      readJobSummary: async () => structuredClone(FINALIZATION_JOB_SUMMARY_READ),
    }),
    kuali: () => createDeterministicKualiDriver(kuali, clock),
  });
  return new WorkerSessionManager({
    workerId: WorkerIdSchema.parse(COMPOSITION_WORKER_ID),
    workflowId: WorkflowIdSchema.parse(COMPOSITION_WORKFLOW_ID),
    stores: taskStoreRegistry,
    factory: sessions.factory,
    browserScreenshotCapture: { capture: async () => undefined },
    clock,
    scheduler: new ManualScheduler(clock),
    acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony: await fixtureDuoCeremonyGates(clock),
  });
}

function compositionSequencer(database: AuthorityDatabase, clock: TestClock, manager: WorkerSessionManager, stores = taskStoreRegistry) {
  const emitter = recordingEmitter();
  const ids = sequentialIdFactory("d");
  const sequencer = createWriteSequencer({
    lifecycle: testRunLifecycle(database, clock),
    stores,
    authority: database,
    sessions: manager,
    emitter: emitter.emitter,
    clock,
    ids,
    scheduler: new ManualScheduler(clock),
    taskDeadlineMs: 60_000,
    operator: "local-operator",
    log: recordingLogger().log
  });
  return { emitter, ids, sequencer };
}

export async function compositionHarness(options: Readonly<{
  stores?: typeof taskStoreRegistry;
  rows?: readonly UcpathTransactionRow[];
  employmentRecords?: readonly UcpathTerminationEmploymentRecordObservation[];
  ucpathNameAfterStage?: string;
  kualiEidAfterStage?: string;
  persistedFinalization?: KualiObservedFinalizationFields;
  kualiCommitDoesNotPersist?: boolean;
}> = {}): Promise<CompositionHarness> {
  const clock = manualClock(new Date(COMPOSITION_NOW));
  const opened = await openBoundDatabaseFixture("separations-composition-test", clock);
  const database = opened.database;
  testWorkerPorts(database, clock, { path: opened.path, descriptor: separationsDescriptor, poolIndex: 1 });
  const { ucpath, kuali } = compositionWorlds(options);
  const manager = await compositionSessions(database, clock, { ucpath, kuali });
  const { emitter, ids, sequencer } = compositionSequencer(database, clock, manager, options.stores);
  let closed = false;
  const closeController = async () => {
    if (closed) return;
    await manager.closeAll("worker-stop");
    releaseSeededWriteOwners(database, clock.now().toISOString());
    database.close(); await opened.profile.closeController(); closed = true;
  };
  return {
    profile: opened.profile, path: opened.path, closeController,
    ucpath, kuali, database, clock, emitter, ids, sequencer,
    bound: <Result>(work: () => Promise<Result>): Promise<Result> =>
      withBoundRunConfigFingerprint(manager, COMPOSITION_CONFIG_FINGERPRINT, work, { browserMode: "headless",
        screenshotContext: { runId: COMPOSITION_RUN_ID, descriptorFingerprint: separationsDescriptor.contractFingerprint } }),
    dispose: async (): Promise<void> => {
      await closeController(); await opened.close();
    },
  };
}

export function compositionClaimRunning(
  database: AuthorityDatabase,
  clock: TestClock,
  runInput: Record<string, unknown> = compositionQueuedRun(),
  nodeId: string = SWEEP_NODE,
): { run: RunRecord; claim: { workerId: string; claimGeneration: number } } {
  const workerId = COMPOSITION_WORKER_ID;
  const now = clock.now().toISOString();
  const enqueued = database.authority.runs.enqueue(runInput);
  if (enqueued.state !== "inserted") throw new Error(`enqueue outcome was ${enqueued.state}`);
  const claimed = database.authority.runs.claimNext({ workflow: COMPOSITION_WORKFLOW_ID,
    workerId,
    now,
  });
  if (claimed.state !== "claimed") throw new Error(`claim outcome was ${claimed.state}`);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const base = { workerId, claimedAt: now, heartbeatAt: now };
  const validating = database.authority.runs.transition({
    runId: claimed.run.envelope.runId,
    expectedVersion: claimed.run.version,
    claim,
    lifecycle: { state: "validating", ...base },
    now,
  });
  if (validating.state !== "applied") throw new Error("validating transition failed");
  const running = database.authority.runs.transition({
    runId: claimed.run.envelope.runId,
    expectedVersion: claimed.run.version + 1,
    claim,
    lifecycle: { state: "running", ...base, currentNodeId: nodeId },
    now,
  });
  if (running.state !== "applied") throw new Error("running transition failed");
  return { run: running.run, claim };
}
export function compositionContext(
  run: RunRecord,
  claim: { workerId: string; claimGeneration: number },
  nodeId: string,
  { dryRun = false, pendingRows = [] }: { dryRun?: boolean; pendingRows?: readonly UcpathTransactionRow[] } = {},
): WriteSequencerContext {
  return {
    descriptor: separationsDescriptor,
    node: compositionNode(nodeId),
    run,
    claim: {
      workerId: claim.workerId,
      claimGeneration: claim.claimGeneration,
    } as WriteSequencerContext["claim"],
    scope: {
      input: { ...COMPOSITION_RUN_INPUT },
      outputs: {
        ...COMPOSITION_SCOPE_OUTPUTS,
        "pending-set": compositionPendingSet(pendingRows),
      },
    },
    dryRun,
    signal: new AbortController().signal,
  };
}
