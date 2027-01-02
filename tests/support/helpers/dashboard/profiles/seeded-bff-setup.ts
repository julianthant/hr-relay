import type { WorkerActivity } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import { openWorkerBrowser, runningWorkerView } from "../../backend/fake-worker-port.js";
import { createBoundProfileFixture } from "../../admission-fixture.js";
import { retainAuthoritySourceClosure } from "../../../../../src/backend/storage/source-closure.js";
import { sqliteRunReader } from "../../canonical-run-reader.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { AuthorityDatabase } from "../../synthetic-storage-admission.js";
import { CONTRACT_FINGERPRINT, SEEDED_APP_VERSION, SEEDED_AT, SEEDED_DAY, WORKFLOW_ID } from "../served-fixtures/seeded-identity.js";
import { addRunningNote, finishRunningStep, parkRunningRunAtGate, seed, seededDoneNotificationEvent, startQueuedRun, type SeedWorld } from "../served-fixtures/seeded-lifecycle.js";
import { type ScriptedExecutor } from "../served-fixtures/seeded-scripted-executor.js";
import { scriptedDescriptorOf } from "../served-fixtures/scripted-workflows.js";
import { type Server } from "node:http";
import { join } from "node:path";
import { descriptorSetHash } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { createRunQueueProjection } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { operatorAuthority } from "../../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { composeDashboardTimeline } from "../../../../../src/backend/app/composition/dashboard/timeline.js";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardAppDeps } from "../../../../../src/backend/transports/http/routes/api-types.js";
import type { WorkbookSyncDownload } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import type { Clock } from "../../../../../src/rules/time/clock.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { type MockBundleProof } from "../served-fixtures/bundle.js";
import { createStaticAssetFixture } from "../static-assets.js";
import type * as SeededServicesTypes from "../served-fixtures/seeded-services.js";
import type * as BundleTypes from "../served-fixtures/bundle.js";
import type * as DateNavigationServerTypes from "../served-fixtures/date-navigation-server.js";
import { seededHttpServer } from "./seeded-http-server.js";
import { bindLogs } from "./seeded-profile-logs.js";

export interface SeededServer {
  readonly port: number;
  readonly baseUrl: string;
  readonly day: string;
  readonly runIds: Readonly<Record<string, string>>;
  readonly scripted: ScriptedExecutor;
  readonly drive: SeededDrive;
  close(): Promise<void>;
}

interface SeededDrive {
  startQueuedRun(): string;
  startQueuedRunAheadOfItsRow(): string;
  finishRunningStep(): string;
  parkRunningRunAtGate(): string;
  addRunningNote(message: string): string;
  publishNotification(sibling?: true): Promise<void>;
}

const retainedSeededFixtureOwners = new Set<object>();

type Setup = {
  seedRuntimeConfig: (database: AuthorityDatabase, clock: Clock) => void;
  composeFixtureServices: (input: Parameters<typeof SeededServicesTypes.composeSeededServices>[0]) => Pick<ReturnType<typeof SeededServicesTypes.composeSeededServices>, "app" | "hub" | "scripted" | "lifecycle" | "notificationInbox">;
  assertServedBundle: typeof BundleTypes.assertServedBundle;
  dateNavigationReader: typeof DateNavigationServerTypes.dateNavigationReader;
  seedDateNavigation: typeof DateNavigationServerTypes.seedDateNavigation;
};

type ServerInput = Readonly<{
  distDir: string; bundle: MockBundleProof; dateNavigation?: boolean; productApp?: boolean; scriptedRuns?: boolean; liveSettings?: boolean;
  workbookSync?: WorkbookSyncDownload; omitFailureEvent?: boolean;
  prepareSelection?: (context: { database: AuthorityDatabase; clock: Clock; root: string }) => Promise<Pick<DashboardAppDeps, "activity" | "search" | "xlsxExports" | "searchMetadataExports"> | undefined>;
}>;

type Held = { profile?: Awaited<ReturnType<typeof createBoundProfileFixture>>; database?: AuthorityDatabase; server?: Server; services?: ReturnType<Setup["composeFixtureServices"]>; workers?: Map<string, WorkerActivity>; primary?: unknown };

async function openAuthority() {
  const held: Held = {};
  retainedSeededFixtureOwners.add(held);
  const profile = await createBoundProfileFixture();
  held.profile = profile;
  const root = profile.workspace, stateRoot = profile.stateRoot;
  const clock = manualClock(SEEDED_AT);
  let database: AuthorityDatabase;
  try { database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 1000, migrationOwner: "mock-seeded-bff" }, { clock }); }
  catch (error) { held.primary = error; throw retainAuthoritySourceClosure([error], { admission: held }); }
  held.database = database;
  const { logs, timeline, logFiles, logReader, unbindLogs } = bindLogs(database, profile);
  const workers = new Map<string, WorkerActivity>();
  held.workers = workers;
  let cleanupAttempted = false, cleanupFailure: Error | undefined;
  const cleanupAuthority = async (): Promise<void> => {
    if (cleanupAttempted) { if (cleanupFailure !== undefined) throw cleanupFailure; return; }
    cleanupAttempted = true;
    try {
      unbindLogs();
      logReader.close();
      logFiles.close();
      database.close();
      await profile.close();
      retainedSeededFixtureOwners.delete(held);
    } catch (error) {
      cleanupFailure = retainAuthoritySourceClosure([error], { admission: { held, workers } });
      retainedSeededFixtureOwners.add(held);
      throw cleanupFailure;
    }
  };
  return { held, profile, root, stateRoot, database, clock, workers, timeline, logs, cleanupAuthority };
}

type Authority = Awaited<ReturnType<typeof openAuthority>>;

function queueProjection(authority: Authority, input: ServerInput, { dateNavigationReader }: Setup) {
  const { database, clock, timeline, stateRoot, workers } = authority;
  const descriptors = {
    resolve: (workflowId: string) => workflowId === WORKFLOW_ID ? personLookupDescriptor
      : input.scriptedRuns === true ? scriptedDescriptorOf(workflowId) : undefined,
  };
  const reader = input.dateNavigation === true ? dateNavigationReader(database, clock) : sqliteRunReader(database, clock);
  const operator = operatorAuthority({ database, reader, descriptors });
  const delegationWait = operator.delegationWait?.bind(operator);
  const aggregateMemberRetryAvailable = operator.aggregateMemberRetryAvailable?.bind(operator);
  const projection = createRunQueueProjection({
    timeline,
    reader,
    stateRoot,
    clock,
    appVersion: SEEDED_APP_VERSION,
    descriptorSetHash: descriptorSetHash([CONTRACT_FINGERPRINT]),
    ledger: createTransactionHistory(database.authority),
    authority: {
      queueParents: envelopes => database.authority.dependencies.parents(envelopes),
      listCheckpoints: (workflowId, itemId) => database.authority.runCheckpoints.listByItem(workflowId, itemId),
      readReplayEvent: (eventId, runId) => database.authority.timelineEvents.get(eventId, runId),
      listGateResults: runId => database.authority.gateResults.listByRun(runId),
      runStateFacts: database.authority.runStateFacts,
      reviewAvailable: runId => operator.reviewAvailable?.(runId) === true,
      ...(input.scriptedRuns === true && delegationWait !== undefined ? { delegationWait } : {}),
      ...(input.scriptedRuns === true && aggregateMemberRetryAvailable !== undefined ? { aggregateMemberRetryAvailable } : {}),
      listWorkerSlots: () => database.authority.workerSlots.list(),
      listWorkerRuns: workerId => database.authority.runs.listByWorker(workerId),
      workerMembers: () => database.authority.workerSlots.list().flatMap(slot => { const activity = workers.get(slot.workerId); return activity === undefined ? [] : [runningWorkerView(slot, { activity, browsers: [openWorkerBrowser(slot)] })]; }),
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
  return { descriptors, projection };
}

async function seedServices(authority: Authority, input: ServerInput, setup: Setup) {
  const { database, clock, timeline, stateRoot, workers, root, held, profile } = authority;
  const { seedRuntimeConfig, seedDateNavigation, composeFixtureServices } = setup;
  seedRuntimeConfig(database, clock);
  const { descriptors, projection } = queueProjection(authority, input, setup);
  const timelineWriter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });

  const spans: ReturnType<typeof createTimelineEmitter> = input.scriptedRuns === true ? timelineWriter : Object.freeze({
    emit: (event: unknown): void => {
      timelineWriter.emit(event);
      database.afterAuthorityCommit(() => projection.ingestFromTimeline());
    },
  });
  const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });

  const world: SeedWorld = { database, spans, notes, clock, authorityPath: join(stateRoot, "state.db"),
    workers, leaveQueueEmpty: input.scriptedRuns === true, omitFailureEvent: input.omitFailureEvent === true };
  const runIds = seed(world);
  if (input.dateNavigation === true) {
    const source = runIds.runningRun;
    if (source === undefined) throw new Error("date-proof-source-run-missing");
    seedDateNavigation(database, source);
  }
  const selectionServices = await input.prepareSelection?.({database,clock,root});
  const services = composeFixtureServices({database,timeline,clock,stateRoot,root,projection,spans,descriptors,runIds,selectionServices,productWorkflows:input.productApp===true,liveSettings:input.liveSettings===true,
    workbookSync: input.workbookSync,
    scripting: input.scriptedRuns === true ? { profilePath: profile.path, reportWorker: (workerId, activity) => { workers.set(workerId, activity); } } : undefined});
  held.services = services;
  return { world, projection, runIds, services };
}

type Seeded = Awaited<ReturnType<typeof seedServices>>;

function createDrive({ world, projection, services: { notificationInbox } }: Seeded): SeededDrive {
  const settle = <Result>(result: Result): Result => {
    projection.ingestAuthority();
    projection.ingestFromTimeline();
    projection.reconcileWorkerAuthority();
    return result;
  };
  const drive: SeededDrive = Object.freeze({
    startQueuedRun: () => settle(startQueuedRun(world)),
    startQueuedRunAheadOfItsRow: () => {
      const runId = startQueuedRun(world);
      projection.ingestAuthority();
      return runId;
    },
    finishRunningStep: () => settle(finishRunningStep(world)),
    parkRunningRunAtGate: () => settle(parkRunningRunAtGate(world)),
    addRunningNote: (message: string) => settle(addRunningNote(world, message)),
    publishNotification: async (sibling?: true) => {
      if (notificationInbox === undefined) throw new Error("the seeded server publishes notifications only as the product app");
      await notificationInbox.publish(seededDoneNotificationEvent(sibling === true));
    },
  });
  return drive;
}

async function listen(authority: Authority, seeded: Seeded, input: ServerInput, serveStatic: ReturnType<typeof createStaticAssetFixture>) {
  const { database, clock, profile, logs, held } = authority;
  const { projection, services } = seeded;
  const drive = createDrive(seeded);
  const watcherCleanups: StartupCleanup[] = [];
  if (input.scriptedRuns === true) {
    await composeDashboardTimeline({ database, clock, projection, startupCleanups: watcherCleanups, admission: profile.admission, logs,
      lifecycle: services.lifecycle, loggingRepository: database.authority.timelineEvents,
      debugEvents: createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" }) });
  } else projection.rebuildFromAuthority();
  const server = seededHttpServer(services.app, input.distDir, serveStatic);
  held.server = server;
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("seeded server bound no TCP address");
  }
  return serverHandle(authority, seeded, { server, address, watcherCleanups, drive });
}

function serverHandle(authority: Authority, seeded: Seeded, { server, address, watcherCleanups, drive }: {
  server: Server; address: { port: number }; watcherCleanups: StartupCleanup[]; drive: SeededDrive;
}): SeededServer {
  const { held, workers, cleanupAuthority } = authority;
  const { runIds, services: { scripted, hub } } = seeded;
  let closePromise: Promise<void> | undefined;
  return Object.freeze({
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    day: SEEDED_DAY,
    runIds: Object.freeze(runIds),
    get scripted(): ScriptedExecutor {
      if (scripted === undefined) throw new Error("start the seeded server with scriptedRuns to drive runs");
      return scripted;
    },
    drive,
    close: (): Promise<void> => {
      if (closePromise !== undefined) return closePromise;
      closePromise = (async () => {
        try {
          server.closeAllConnections();
          await new Promise<void>((resolvePromise, rejectPromise) => {
            server.close((error) => (error === undefined ? resolvePromise() : rejectPromise(error)));
          });
          hub.close();
          await scripted?.close();
          for (const cleanup of watcherCleanups.reverse()) await cleanup();
        } catch (error) {
          held.primary = error;
          throw retainAuthoritySourceClosure([error], { admission: { held, workers } });
        }
        await cleanupAuthority();
      })();
      return closePromise;
    },
  });
}

export function createSeededBffSetup(setup: Setup) {
  const SEEDED_COVERAGE_GAPS: readonly string[] = Object.freeze([
    "status 'partial': the projection's RUN_OUTCOME_STATUS maps no run outcome to it "
    + "(done|failed|cancelled|discarded|superseded|interrupted only), so no real transition produces it",
    "surfaceKind 'preview': the shape is legal but nothing in the 1i slice enqueues a preview run",
    "worker-card states waiting|paused|failed: the projection derives only stopped|working|idle",
    "liveMessage 'present' on a NON-failed row: the projection serves the terminal FailureRecord's "
    + "summary for a failed run (D13) and nothing else authors a live progress sentence, so every other "
    + "status carries a reasoned absence",
    "warnings 'present': the count comes off the run's ALREADY-DERIVED evidence receipt, and this seed "
    + "derives none — D141 makes derivation an on-demand act and the projection never writes authority",
    "subtitle 'present': the start-plan path this seed uses proposes no subtitle",
  ]);

  const serveStatic = createStaticAssetFixture();

  async function startSeededServer(input: ServerInput): Promise<SeededServer> {
    setup.assertServedBundle(input.distDir, input.bundle);
    const authority = await openAuthority();
    const { held, workers } = authority;
    try {
      const seeded = await seedServices(authority, input, setup);
      return await listen(authority, seeded, input, serveStatic);
    } catch (error) {
      held.primary = error;
      throw retainAuthoritySourceClosure([error], { admission: { held, workers } });
    }
  }

  return { SEEDED_COVERAGE_GAPS, startSeededServer };
}
