import { join } from "node:path";
import { afterAll, afterEach } from "vitest";
import { descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { createIntakeParser, type PreparedIntakeParser } from "../../../../src/backend/processing/spreadsheet/intake-parser.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import {
  createIntakeService,
  type IntakeService,
  type IntakeServiceDependencies,
} from "../../../../src/backend/runs/commands/intake-service.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createRunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import {
  INTAKE_FIXTURE_WORKFLOW_ID,
  intakeFixtureDescriptor,
  intakeFixtureProjection,
} from "../../fixtures/intake-workflow-fixture.js";
import { CONFIG_SNAPSHOT, NOW, UUID_1 } from "../../fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { createProfileFixtureSet, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { sqliteRunReader } from "../canonical-run-reader.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";

export const ROSTER_CSV = [
  "Work-study roster,,",
  "Employee ID#,Effective Date,Dept",
  "10456712,07/01/2026,Housing Dining Hospitality",
  "10-4567,07/01/2026,Housing Dining Hospitality",
  "10998801,07/01/2026,Student Affairs",
  "",
].join("\n");

let commandSequence = 0;
export function commandId(): string {
  commandSequence += 1;
  return `${String(commandSequence).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

export interface Surface {
  readonly root: string;
  readonly freshIntake: (missingManifest?: boolean) => IntakeService;
  readonly intake: IntakeService;
  readonly commands: ReturnType<typeof createDashboardCommandService>;
  readonly database: AuthorityDatabase;
  readonly artifacts: ReturnType<typeof createContentAddressedArtifactWriter>;
  readonly projection: ReturnType<typeof createRunQueueProjection>;
  readonly clock: TestClock;
  readonly send: (
    intakeSessionId: string,
    expectedVersion: number,
    type: string,
    payload?: Record<string, unknown>,
  ) => Promise<{ readonly state: string }>;
}

type ParserFactory = (artifacts: Surface["artifacts"]) => PreparedIntakeParser;

const projections = {
  resolve: (workflowId: string) =>
    (workflowId === INTAKE_FIXTURE_WORKFLOW_ID ? intakeFixtureProjection : undefined),
};

const descriptors = {
  resolve: (workflowId: string) =>
    (workflowId === INTAKE_FIXTURE_WORKFLOW_ID ? intakeFixtureDescriptor : undefined),
};

function intakeDependenciesFor(
  database: AuthorityDatabase,
  clock: TestClock,
  artifacts: Surface["artifacts"],
  parser: PreparedIntakeParser,
): IntakeServiceDependencies {
  return {
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    authorityRead: {
      getIntakeSession: (intakeSessionId) => database.authority.intakeSessions.get(intakeSessionId),
      getIntakeManifest: (manifestId) => database.authority.intakeManifests.get(manifestId),
      findIntakeManifestsBySource: (sourceSha256) =>
        database.authority.intakeManifests.findBySource(sourceSha256),
    },
    artifacts,
    parser,
    projections,
    descriptors,
    clock,
    ids: sequentialIdFactory("c"),
    actorId: LOCAL_OPERATOR_ACTOR_ID,
  };
}

function kernelFor(database: AuthorityDatabase, clock: TestClock, parser: PreparedIntakeParser) {
  const spans = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const lifecycle = new RunRecordService({ database, clock, ids: sequentialIdFactory("e"), publishQueued: (run, publication) => {
    if (publication === undefined) throw new Error("command-created run lacks queue presentation");
    spans.emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
  } });
  return createCommandKernel({
    lifecycle,
    appVersion: "0.1.0",
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    clock,
    ids: sequentialIdFactory("d"),
    configIdentity: { configFingerprint: CONFIG_SNAPSHOT.fingerprint, configSnapshotId: UUID_1 },
    descriptors,
    writeResolution: {
      recheck: () => { throw new Error("unused"); },
      resolveAbsent: () => { throw new Error("unused"); },
    },
    workerRuntime: { pool: unusedWorkerPool() },
    intakeParser: parser,
    intakeProjections: projections,
  });
}

function queueProjectionFor(database: AuthorityDatabase, clock: TestClock, stateRoot: string) {
  return createRunQueueProjection({
    timeline: database.authority.timelineEvents,
    reader: sqliteRunReader(database, clock),
    stateRoot,
    clock,
    appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash([intakeFixtureDescriptor.contractFingerprint]),
    ledger: createTransactionHistory(database.authority),
    authority: {
      queueParents: envelopes => database.authority.dependencies.parents(envelopes),
      listCheckpoints: (workflowId, itemId) => database.authority.runCheckpoints.listByItem(workflowId, itemId),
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
}

function senderFor(intake: IntakeService, commands: Surface["commands"]): Surface["send"] {
  return async (intakeSessionId, expectedVersion, type, payload) => {
    const command = {
      commandId: commandId(),
      requestedAt: NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "intake",
      type,
      target: { intakeSessionId, expectedVersion },
      ...(payload === undefined ? {} : { payload }),
    };
    await intake.prepare(command);
    return commands.execute(command);
  };
}

function surfaceOver(root: string, database: AuthorityDatabase, clock: TestClock, parts: {
  readonly artifacts: Surface["artifacts"];
  readonly parser: PreparedIntakeParser;
}): Surface {
  const { artifacts, parser } = parts;
  const intakeDependencies = intakeDependenciesFor(database, clock, artifacts, parser);
  const intake = createIntakeService(intakeDependencies);
  const projection = queueProjectionFor(database, clock, root);
  const commands = createDashboardCommandService({ kernel: kernelFor(database, clock, parser), projection });
  return {
    root,
    freshIntake: (missingManifest = false) => createIntakeService({ ...intakeDependencies,
      parser: createIntakeParser({ artifacts }), authorityRead: { ...intakeDependencies.authorityRead,
        getIntakeManifest: (id) => missingManifest ? undefined : intakeDependencies.authorityRead.getIntakeManifest(id),
      } }),
    intake,
    commands,
    artifacts,
    database,
    projection,
    clock,
    send: senderFor(intake, commands),
  };
}

export function intakeSurfaces(): (parserFor?: ParserFactory) => Promise<Surface> {
  const profileFixtures = createProfileFixtureSet();
  afterAll(() => profileFixtures.close());
  const profiles: BoundProfileStorageFixture[] = [];
  const openDatabases: AuthorityDatabase[] = [];
  afterEach(async () => {
    for (const database of openDatabases.splice(0)) database.close();
    for (const profile of profiles.splice(0)) await profile.close();
  });
  return async (parserFor) => {
    const profile = await profileFixtures.create(); profiles.push(profile);
    const root = profile.stateRoot;
    const clock = manualClock(new Date(NOW));
    const database = AuthorityDatabase.open(
      { path: join(root, "state.db"), busyTimeoutMs: 250, migrationOwner: "intake-surface-test" },
      clock,
    );
    openDatabases.push(database);
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
    const parser = parserFor?.(artifacts) ?? createIntakeParser({ artifacts });
    return surfaceOver(root, database, clock, { artifacts, parser });
  };
}

export async function uploadRoster(intake: IntakeService) {
  const outcome = await intake.upload({
    workflow: INTAKE_FIXTURE_WORKFLOW_ID,
    mediaType: "text/csv; charset=utf-8",
    fileName: "cohort-a.csv",
    bytes: new TextEncoder().encode(ROSTER_CSV),
  });
  if (outcome.state === "refused") throw new Error(`the fixture roster was refused: ${outcome.message}`);
  return outcome;
}
