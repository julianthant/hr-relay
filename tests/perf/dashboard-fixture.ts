import { CONFIG_SNAPSHOT } from "../support/fixtures/phase1c-contract-fixtures.js";
import { sqliteRunReader } from "../support/helpers/canonical-run-reader.js";
import { createBoundProfileFixture } from "../support/helpers/admission-fixture.js";
import { releaseSeededWriteOwners } from "../support/helpers/timeline-write-fixture.js";
import { manualClock, type TestClock } from "../../src/rules/time/clock.js";
import { createNoteTimelineWriter } from "../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../src/backend/storage/events/timeline-emitter.js";
import { bindFixtureLogFiles } from "../support/helpers/storage/captured-logs.js";
import { createTransactionHistory } from "../../src/backend/storage/sqlite/transaction-history.js";
import { AuthorityDatabase } from "../support/helpers/synthetic-storage-admission.js";
import { assertFakeKeychain } from "./fake-keychain-entry.js";
import { descriptorSetHash } from "../../src/backend/app/registries/workflow-registry.js";
import {
  createRunQueueProjection,
  type RunQueueProjection,
} from "../../src/backend/runs/projections/run-queue-projection.js";
import type { RunDetailQueryDeps } from "../../src/backend/runs/queries/run-detail.js";
import { createReceiptService } from "../../src/backend/runs/trust/receipt-service.js";
import { separationsDescriptor, personLookupDescriptor } from "../support/helpers/registered-workflows.js";
import { APP_VERSION, ID_SPACE, uuidOf, type SeedContext } from "./dashboard-run-seed.js";
import { PERF_FIXTURE_PROFILE, SEEDS, seedClaimedRuns, seedQueuedRuns, seedNotes, type SeedTally } from "./dashboard-population.js";

export { PERF_FIXTURE_PROFILE };
export { enqueueRun, claimRunning, fixtureWorker, type RunSpec, type SeedContext } from "./dashboard-run-seed.js";
export { terminalizeDone } from "./dashboard-run-outcomes.js";


export interface PerfFixture {
  readonly root: string;
  readonly stateRoot: string;
  readonly clock: TestClock;
  readonly database: AuthorityDatabase;
  readonly projection: RunQueueProjection;
  readonly runDetail: RunDetailQueryDeps;
  readonly runIds: Readonly<{
    measuredRun: string;
    operationRun: string;
    singleRun: string;
  }>;
  readonly sampleRunIds: readonly string[];
  readonly seeded: Readonly<{
    dayRunCount: number;
    neighbouringRunCount: number;
    operationMemberCount: number;
    noteLines: number;
    receiptCount: number;
  }>;
  close(): Promise<void>;
}

export async function seedDashboardPerfFixture(): Promise<PerfFixture> {
  await assertFakeKeychain();
  const profile = await createBoundProfileFixture();
  const root = profile.workspace;
  const stateRoot = profile.stateRoot;
  const clock = manualClock(new Date(`${PERF_FIXTURE_PROFILE.day}T09:00:00.000-07:00`));
  const database = AuthorityDatabase.open(
    { path: profile.path, busyTimeoutMs: 1000, migrationOwner: "dashboard-perf-fixture" },
    { clock },
  );
  const logs = bindFixtureLogFiles(database, profile);
  const timeline = { ...database.authority.timelineEvents, ...logs.reader };
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const spans = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const context: SeedContext = { workers: new Map(), path: profile.path, database, clock, spans, notes };

  const trust = createReceiptService({ database, runReader: sqliteRunReader(database, clock), descriptors: [personLookupDescriptor] });

  const { tally, noteLines } = populate(context, trust);
  const projection = projectRuns(context, timeline, stateRoot);
  const runDetail = detailQueries(context, { timeline, stateRoot, projection, trust });
  return Object.freeze({
    root,
    stateRoot,
    clock,
    database,
    projection,
    runDetail,
    runIds: Object.freeze({
      measuredRun: uuidOf(ID_SPACE.run + SEEDS.done),
      operationRun: uuidOf(ID_SPACE.run + SEEDS.operation),
      singleRun: uuidOf(ID_SPACE.run + SEEDS.queued),
    }),
    sampleRunIds: Object.freeze(
      Array.from({ length: 5 }, (_unused, index) => uuidOf(ID_SPACE.run + SEEDS.done + index)),
    ),
    seeded: Object.freeze({
      dayRunCount: tally.dayRunCount,
      neighbouringRunCount: tally.neighbouringRunCount,
      operationMemberCount: PERF_FIXTURE_PROFILE.operationMemberCount,
      noteLines,
      receiptCount: Math.min(tally.doneRunIds.length, PERF_FIXTURE_PROFILE.receiptRunCount),
    }),
    close: async (): Promise<void> => {
      releaseSeededWriteOwners(database, clock.now().toISOString());
      logs.close();
      database.close();
      await profile.close();
    },
  });
}

function populate(context: SeedContext, trust: ReturnType<typeof createReceiptService>) {
  const { database } = context;
  const tally: SeedTally = { all: [], doneRunIds: [], dayRunCount: 0, neighbouringRunCount: 0 };
  let noteLines = 0;
  database.withAuthorityTransaction(() => {
    seedClaimedRuns(context, tally);
    seedQueuedRuns(context, tally);
    noteLines = seedNotes(context, tally);
    for (const runId of tally.doneRunIds.slice(0, PERF_FIXTURE_PROFILE.receiptRunCount)) {
      trust.ensureReceipt(runId);
    }
  });
  if (noteLines < PERF_FIXTURE_PROFILE.minimumNoteLines) {
    throw new Error(
      `the perf fixture seeded ${String(noteLines)} note lines, below its declared floor of `
      + `${String(PERF_FIXTURE_PROFILE.minimumNoteLines)}; the logs scan would be measured over a corpus `
      + "smaller than the one the finding is about",
    );
  }
  return { tally, noteLines };
}

const descriptors = {
  resolve: (workflowId: string) =>
    ([personLookupDescriptor, separationsDescriptor].find(descriptor => descriptor.id === workflowId)),
};

function projectRuns({ database, clock }: SeedContext, timeline: RunDetailQueryDeps["timeline"], stateRoot: string) {
  const projection = createRunQueueProjection({
    timeline,
    reader: sqliteRunReader(database, clock),
    stateRoot,
    clock,
    appVersion: APP_VERSION,
    descriptorSetHash: descriptorSetHash([personLookupDescriptor.contractFingerprint, separationsDescriptor.contractFingerprint]),
    ledger: createTransactionHistory(database.authority),
    authority: {
      queueParents: envelopes => database.authority.dependencies.parents(envelopes),
      listCheckpoints: (workflowId, itemId) => database.authority.runCheckpoints.listByItem(workflowId, itemId),
      readReplayEvent: (eventId, runId) => database.authority.timelineEvents.get(eventId, runId),
      listGateResults: runId => database.authority.gateResults.listByRun(runId),
      runStateFacts: database.authority.runStateFacts,
      listWorkerPools: () => database.authority.workerPools.list(),
      listRunBatches: () => database.authority.runSessions.list(),
      getRunBatch: (id) => database.authority.runSessions.get(id),
      getFailure: (failureId: string) => database.authority.failures.get(failureId),
      getReceipt: (runId: string) => database.authority.evidenceReceipts.findByRun(runId),
      canonicalPerson: (runId: string) => database.custody.canonicalPerson(runId),
      latestCheckpoint: (workflowId: string, itemId: string, nodeId: string) =>
        database.authority.runCheckpoints.latest(workflowId, itemId, nodeId),
    },
    descriptors,
  });

  projection.rebuildFromTimeline();
  projection.refreshRun(uuidOf(ID_SPACE.run + SEEDS.done));
  return projection;
}

function detailQueries({ database, clock }: SeedContext,
  { timeline, stateRoot, projection, trust }: Pick<RunDetailQueryDeps, "timeline" | "stateRoot" | "projection" | "trust">): RunDetailQueryDeps {
  return { timeline, runReader: sqliteRunReader(database, clock),
    stateRoot,
    projection,
    authority: {
      getRun: (runId: string) => database.authority.runs.get(runId),
      latestCheckpoint: (workflowId: string, itemId: string, nodeId: string) =>
        database.authority.runCheckpoints.latest(workflowId, itemId, nodeId),
      listCheckpoints: (workflowId: string, itemId: string) => database.authority.runCheckpoints.listByItem(workflowId, itemId),
      getWriteIntent: (writeIntentId: string) => database.authority.writeIntents.get(writeIntentId),
      listGateResults: (runId: string) => database.authority.gateResults.listByRun(runId),
    },
    descriptors,
    trust,
  };
}
