import assert from "node:assert/strict";
import { releaseSeededWriteOwners } from "./timeline-write-fixture.js";
import { retainAuthoritySourceClosure } from '../../../src/backend/storage/source-closure.js';
import { testRunLifecycle, testWorkerPorts } from "../fixtures/run-lifecycle-fixtures.js";
import { duoCeremonyGatesOver } from "./duo-ceremony-fixtures.js";
import { createBoundProfileFixture } from "./admission-fixture.js";
import { manualClock, type TestClock } from "../../../src/rules/time/clock.js";
import { createWriteSequencer, type ProductionWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { withBoundRunConfigFingerprint, WorkerSessionManager } from "../../../src/backend/runtime/workers/worker-sessions.js";
import { WorkerIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { type KualiFinalizationFields } from "../../../src/models/ui/kuali-separation-finalization.js";
import { AuthorityDatabase } from "./synthetic-storage-admission.js";
import { createDeterministicKualiDriver, createKualiFakeWorld, type KualiFakeWorld } from "../../../src/backend/systems/kuali/driver/fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { createDeterministicUcpathSmartHrWorldDriver, createUcpathSmartHrFakeWorld } from "../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import type { KualiFinalizationFieldName } from "../../../src/models/ui/kuali-separation-finalization.js";
import { taskStoreRegistry } from "../../../src/backend/app/registries/task-registry.js";
import { separationsKualiFinalizationDescriptor } from "./registered-workflows.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler, recordingEmitter, recordingLogger, sessionFactoryHarness } from "./phase1f-executor-harness.js";
import { sequentialIdFactory } from "../fixtures/phase1f-run-fixtures.js";
import {
  FINALIZATION_ACTION_ID, FINALIZATION_DOCUMENT, FINALIZATION_EID, FINALIZATION_NAME,
  FINALIZATION_TRANSACTION_NUMBER, FINALIZATION_EMPL_RECORD, FINALIZATION_WORKFLOW_ID, FINALIZATION_NODE,
  FINALIZATION_WORKER_ID, FINALIZATION_RUN_ID, FINALIZATION_NOW, FINALIZATION_CONFIG_FINGERPRINT,
  FINALIZATION_VARIABLES, FINALIZATION_NAME_SEARCH_OUTPUT, FINALIZATION_JOB_SUMMARY_READ, finalizationQueuedRun,
} from "./kuali-finalization-data.js";

export interface FinalizationHarness {
  readonly profile: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  readonly closeController: () => Promise<void>;
  readonly path: string;
  readonly world: KualiFakeWorld;
  readonly filingWorld: ReturnType<typeof createUcpathSmartHrFakeWorld>;
  readonly database: AuthorityDatabase;
  readonly clock: TestClock;
  readonly emitter: ReturnType<typeof recordingEmitter>;
  readonly ids: ReturnType<typeof sequentialIdFactory>;
  readonly sequencer: ProductionWriteSequencer;
  readonly sessions: WorkerSessionManager;
  readonly bound: <Result>(work: () => Promise<Result>) => Promise<Result>;
  readonly dispose: () => void | Promise<void>;
}

const retainedFinalizationOwners = new Set<object>();

type ScreenshotCapture = NonNullable<ConstructorParameters<typeof WorkerSessionManager>[0]["browserScreenshotCapture"]>;
type FinalizationOptions = NonNullable<Parameters<typeof finalizationHarness>[0]>;

function finalizationWorlds(options: FinalizationOptions) {
  const world = createKualiFakeWorld({
    actionId: FINALIZATION_ACTION_ID,
    documentNumber: FINALIZATION_DOCUMENT,
    displayedEid: FINALIZATION_EID,
  });
  if (options.persistedFinalization !== undefined) {
    world.persistedFinalization = { ...options.persistedFinalization };
  }
  if (options.displayedEidAfterStage !== undefined) {
    world.displayedEidAfterStage = options.displayedEidAfterStage;
  }
  if (options.stagingDrops !== undefined)
    world.finalizationStagingDrops = options.stagingDrops;
  if (options.commitDoesNotPersist === true)
    world.commitFinalizationDoesNotPersist = true;
  if (options.departmentOptions !== undefined) {
    world.finalizationDepartmentOptions = options.departmentOptions;
  }
  const filingWorld = createUcpathSmartHrFakeWorld({
    emplId: FINALIZATION_EID,
    displayedName: FINALIZATION_NAME,
    nextTransactionId: FINALIZATION_TRANSACTION_NUMBER,
    employmentRecords: [{
      transactionId: FINALIZATION_TRANSACTION_NUMBER, emplRecord: FINALIZATION_EMPL_RECORD,
      positionNumber: "40012345", comments: "Synthetic request", initiatorComments: "Synthetic request",
    }],
    rows: [
      {
        transactionId: FINALIZATION_TRANSACTION_NUMBER,
        emplId: FINALIZATION_EID,
        action: "TER",
        approvalStatus: "Pending",
        startDate: FINALIZATION_VARIABLES.terminationEffectiveDate,
        displayedName: FINALIZATION_NAME,
      },
    ],
  });
  return { world, filingWorld };
}

function finalizationSessions(database: AuthorityDatabase, clock: TestClock, { world, filingWorld }: ReturnType<typeof finalizationWorlds>,
  screenshotCapture: ScreenshotCapture = { capture: async context => { assert.equal(context.screenshot.state, "available"); } }) {
  const sessions = sessionFactoryHarness({
    kuali: () => createDeterministicKualiDriver(world, clock),
    ucpath: () => {
      const person = createDeterministicUcpathPersonOrgDriver(
        FINALIZATION_NAME_SEARCH_OUTPUT,
        FINALIZATION_JOB_SUMMARY_READ,
      );
      const filing = createDeterministicUcpathSmartHrWorldDriver(
        filingWorld,
        () => clock.now(),
      );
      return {
        ...person,
        scanTerminationTransactions: filing.scanTerminationTransactions,
        stageTermination: filing.stageTermination,
        stagePendingTerminationSweep: filing.stagePendingTerminationSweep,
        commit: filing.commit,
      };
    },
  });
  const manager = new WorkerSessionManager({
    workerId: WorkerIdSchema.parse(FINALIZATION_WORKER_ID),
    workflowId: WorkflowIdSchema.parse(FINALIZATION_WORKFLOW_ID),
    stores: taskStoreRegistry,
    factory: sessions.factory,
    browserScreenshotCapture: screenshotCapture,
    clock,
    scheduler: new ManualScheduler(clock),
    acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony: duoCeremonyGatesOver(database, clock, new ManualScheduler(clock)),
  });
  return manager;
}

function finalizationSequencer(database: AuthorityDatabase, clock: TestClock, manager: WorkerSessionManager) {
  const emitter = recordingEmitter();
  const ids = sequentialIdFactory("b");
  const sequencer = createWriteSequencer({
    lifecycle: testRunLifecycle(database, clock),
    stores: taskStoreRegistry,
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

type FinalizationOwner = {
  profile?: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  database?: AuthorityDatabase;
  manager?: WorkerSessionManager;
  primary?: { error: unknown };
  failure?: Error;
};

function ownedHarness(held: FinalizationOwner, resources: Omit<FinalizationHarness, "bound" | "dispose" | "closeController" | "path">): FinalizationHarness {
  const { database, profile, clock, sessions: manager } = resources;
  let closeAttempted = false, databaseClosed = false;
  const closeDatabase = () => {
    if (databaseClosed) return;
    releaseSeededWriteOwners(database, clock.now().toISOString()); database.close(); databaseClosed = true;
  };
  return {
    ...resources,
    async closeController() { await manager.closeAll("worker-stop"); closeDatabase(); await profile.closeController(); },
    path: profile.path,
    bound: <Result>(work: () => Promise<Result>): Promise<Result> =>
      withBoundRunConfigFingerprint(
        manager,
        FINALIZATION_CONFIG_FINGERPRINT,
        work,
        { browserMode: "headless", screenshotContext: { runId: FINALIZATION_RUN_ID, descriptorFingerprint: separationsKualiFinalizationDescriptor.contractFingerprint } },
      ),
    dispose: async (): Promise<void> => {
      if (held.failure !== undefined) throw held.failure;
      if (closeAttempted) return;
      closeAttempted = true;
      try { closeDatabase(); await profile.close(); retainedFinalizationOwners.delete(held); }
      catch (error) { held.primary = { error }; held.failure = retainAuthoritySourceClosure([error], { admission: held }); throw held.failure; }
    },
  };
}

export async function finalizationHarness(
  options: Readonly<{
    persistedFinalization?: KualiFinalizationFields;
    displayedEidAfterStage?: string;
    stagingDrops?: readonly KualiFinalizationFieldName[];
    commitDoesNotPersist?: boolean;
    departmentOptions?: readonly string[];
    screenshotCapture?: ScreenshotCapture;
  }> = {},
): Promise<FinalizationHarness> {
  const held: FinalizationOwner = {};
  retainedFinalizationOwners.add(held);
  try {
    const clock = manualClock(new Date(FINALIZATION_NOW));
    const profile = await createBoundProfileFixture(); held.profile = profile;
    const database = AuthorityDatabase.open(
      {
        path: profile.path,
        busyTimeoutMs: 250,
        migrationOwner: "kuali-finalization-test",
      },
      { clock },
    );
    held.database = database;
    testWorkerPorts(database, clock, { path: profile.path, descriptor: separationsKualiFinalizationDescriptor, poolIndex: 1 });
    const worlds = finalizationWorlds(options);
    const manager = finalizationSessions(database, clock, worlds, options.screenshotCapture);
    held.manager = manager;
    return ownedHarness(held, {
      profile, database, clock, sessions: manager, ...worlds, ...finalizationSequencer(database, clock, manager),
    });
  } catch (error) { held.primary = { error }; held.failure = retainAuthoritySourceClosure([error], { admission: held }); throw held.failure; }
}

export function finalizationClaimRunning(
  database: AuthorityDatabase,
  clock: TestClock,
  runInput: Record<string, unknown> = finalizationQueuedRun(),
): { run: RunRecord; claim: { workerId: string; claimGeneration: number } } {
  const workerId = FINALIZATION_WORKER_ID;
  const now = clock.now().toISOString();
  const enqueued = database.authority.runs.enqueue(runInput);
  if (enqueued.state !== "inserted")
    throw new Error(`enqueue outcome was ${enqueued.state}`);
  const claimed = database.authority.runs.claimNext({ workflow: FINALIZATION_WORKFLOW_ID,
    workerId,
    now,
  });
  if (claimed.state !== "claimed")
    throw new Error(`claim outcome was ${claimed.state}`);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const base = { workerId, claimedAt: now, heartbeatAt: now };
  const validating = database.authority.runs.transition({
    runId: claimed.run.envelope.runId,
    expectedVersion: claimed.run.version,
    claim,
    lifecycle: { state: "validating", ...base },
    now,
  });
  if (validating.state !== "applied")
    throw new Error("validating transition failed");
  const running = database.authority.runs.transition({
    runId: claimed.run.envelope.runId,
    expectedVersion: claimed.run.version + 1,
    claim,
    lifecycle: { state: "running", ...base, currentNodeId: FINALIZATION_NODE },
    now,
  });
  if (running.state !== "applied") throw new Error("running transition failed");
  return { run: running.run, claim };
}
