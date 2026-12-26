import { createItemAttemptHistoryQuery } from "../../../../src/backend/runs/queries/item-attempt-history.js";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { createWorkerCommandResultQuery } from "../../../../src/backend/runs/queries/worker-command-result.js";
import { createResumeCommandResultQuery } from "../../../../src/backend/runs/queries/resume-command-result.js";
import { createPreflightReportService } from "../../../../src/backend/runtime/preflight/report-service.js";
import { resolveWriteCommandTarget } from "../../../../src/backend/runs/commands/write-command-target.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";
import { unexpectedWorkbookSync } from "./workbook-sync.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { createIntakeCommandResultQuery } from "../../../../src/backend/runs/queries/intake-command-result.js";
import { composeActivity } from "../../../../src/backend/app/composition/dashboard/activity.js";
import { createComposedDashboardReadHost } from "../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createProtectedSettingsRuntimeReader } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { ActorIdSchema as PublicationActorIdSchema, ConfigSnapshotIdSchema } from "../../../../src/rules/identity/ids.js";
import { sqliteRunReader } from "../canonical-run-reader.js";
import { join } from "node:path";
import { descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { createStartPlanService, type StartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { createOperatorXlsxExportService } from "../../../../src/backend/runs/exports/operator-xlsx-export-service.js";
import { createCrossDateSearchService } from "../../../../src/backend/runs/queries/search.js";
import { readRunPanel } from "../../../../src/backend/runs/queries/run-detail.js";
import { buildSettingsEditor } from "../../../../src/backend/runs/queries/settings-editor.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createSoloRequestIdentityCheckpoint } from "../../../../src/backend/transports/http/request-identity.js";
import { createDashboardApp, type DashboardAppDeps } from "../../../../src/backend/transports/http/routes/api.js";
import { createDashboardStreamHub } from "../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { UNOBSERVED_BACKFILL_GAP_NOTIFIER } from "../../fixtures/dashboard-stream-seams.js";
import { fixtureDescriptor } from "../../fixtures/descriptor-fixtures.js";
import { registeredExplorerQueryDeps } from "../../fixtures/explorer-seams.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER, UNWIRED_INTAKE_SERVICE } from "../../fixtures/intake-kernel-seams.js";
import { UUID_4 } from "../../fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { createPreflightHarness } from "../../fixtures/preflight-seams.js";
import { failureStatus } from "../../../../src/backend/transports/http/routes/failure-status.js";

import {
  HASH_B, openRouteStorage, routeProjection, routeDetails, routeSettings, trackRouteCleanup,
  type Harness, type RouteOptions, type Storage,
} from "./http-route-storage.js";

function routeCommands({ database, clock, ids }: Storage,
  { descriptors, spans, projection }: ReturnType<typeof routeProjection>,
  { settingsFile, credentials }: ReturnType<typeof routeSettings>, options: RouteOptions) {
  const kernel = createCommandKernel({
    lifecycle: new RunRecordService({ database: database, clock: clock, ids: sequentialIdFactory("e"), publishQueued: (run, publication) => {
      if (publication === undefined) throw new Error("command-created run lacks queue presentation");
      spans.emit(runQueuedSpanEvent({ run, ...publication, actorId: PublicationActorIdSchema.parse(publication.actorId) }));
    } }),
    appVersion: "0.1.0",
    configIdentity: UNSTORED_CONFIG_IDENTITY,
    intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS,
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    clock,
    ids,
    descriptors,
    writeResolution: {
      recheck: () => {
        throw new Error("write resolution is not wired in this harness");
      },
      resolveAbsent: () => {
        throw new Error("write resolution is not wired in this harness");
      },
    },
    workerRuntime: { pool: unusedWorkerPool() },
    settings: createSettingsApplicationExecutor((settings) => resolveConfigWithProvenance(settings, hostConfigFacts({}), clock), credentials),
  });
  const commands = createDashboardCommandService({ kernel, projection });
  const startPlans = (options.startPlans ?? ((real: StartPlanService) => real))(createStartPlanService({
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    authorityRead: database,
    descriptors,
    clock,
    ids,
    planTtlMs: 10 * 60 * 1000,
    configFingerprint: HASH_B,
    configSnapshotId: UUID_4,
    plannedBy: "local-operator",
  }));
  const settingsEditor = { settings: settingsFile, protectedSettings: createProtectedSettingsRuntimeReader(credentials),
    environment: {}, clock };
  return { commands, startPlans, settingsEditor };
}

function routeStream(projection: Harness["projection"], runDetailDeps: ReturnType<typeof routeDetails>,
  { settingsEditor }: ReturnType<typeof routeCommands>, options: RouteOptions) {
  const hub = createDashboardStreamHub({
    projection,
    runPanels: { read: (runId, signal) => readRunPanel(runDetailDeps, runId, signal), describeRefusal: failureStatus },
    backfillGaps: UNOBSERVED_BACKFILL_GAP_NOTIFIER,
    ...(options.maxPending === undefined ? {} : { maxPending: options.maxPending }),
    ...(options.notificationStatus === undefined ? {} : { notificationStatus: options.notificationStatus }),
    ...(options.streamSettings === true
      ? { settings: { read: () => buildSettingsEditor(settingsEditor), onChange: () => () => undefined } }
      : {}),
  });
  trackRouteCleanup(() => hub.close());
  return hub;
}

function routePreflight(clock: Harness["clock"], options: RouteOptions) {
  const { authority, report } = createPreflightHarness(clock, HASH_B, options.preflightBeforeRun, options.preflightScheduler);
  const preflight = createPreflightReportService({
    dashboard: authority,
    clock,
    runtime: {
      currentScope(workflowId) {
        if (workflowId !== undefined) throw new Error("workflow preflight is not wired in the HTTP harness");
        return { configFingerprint: HASH_B, configSnapshotId: ConfigSnapshotIdSchema.parse(UUID_4),
          descriptorFingerprint: fixtureDescriptor.contractFingerprint, requestedCapabilities: ["dashboard.serve"] };
      },
      admission: {
        read() { throw new Error("workflow preflight is not wired in the HTTP harness"); },
        async prepare() { throw new Error("workflow preflight is not wired in the HTTP harness"); },
      },
    },
  });
  return { report, preflight };
}

function routeActivity({ clock, database, profile }: Storage,
  { descriptors }: ReturnType<typeof routeProjection>, options: RouteOptions) {
  const searchDescriptors = {
    resolve: (workflowId: string) => workflowId === "separations"
      ? { id: "separations", label: "Separations", code: "sp", category: "separation" }
      : undefined,
  };
  const search = createCrossDateSearchService({
    clock,
    sourceIdentity: database.backup.getSourceDatabaseIdentity(),
    cursorSigningKey: new Uint8Array(32).fill(0x42),
    descriptors: searchDescriptors,
    authority: {
      readSnapshot: (read) => database.withAuthorityReadSnapshot(() => read({
        authorityGeneration: database.getMeta().authorityGeneration,
        searchRuns: (input) => database.authority.runs.search(input),
      })),
    },
  });
  const activityInput = { database, clock, descriptors, ledger: createTransactionHistory(database.authority) };
  const activityLanes = options.activityOnLane === true ? createComposedDashboardReadHost({ admission: profile.admission, database, clock }) : undefined;
  if (activityLanes !== undefined) trackRouteCleanup(() => activityLanes.close());
  const { activity, activityPopulation, reports, readActivityDocument } = composeActivity({ ...activityInput, readLanes: activityLanes });
  const workbookLibrary = createWorkbookLibraryService({ sync: options.workbookSync ?? unexpectedWorkbookSync, repository: database.authority.workbooks, clock });
  return { search, activity, activityPopulation, reports, readActivityDocument, workbookLibrary };
}

function routeBootstrap({ database, clock }: Storage, { workbookLibrary }: ReturnType<typeof routeActivity>,
  { projection, report, credentials, options }: Pick<RouteContext, "projection" | "report" | "credentials" | "options">):
  Pick<DashboardAppDeps, "protectedCommandAcceptedAt" | "requestIdentity" | "intake" | "ocr" | "notifications" |
    "intakeCommandResult" | "workerCommandResult" | "resumeCommandResult" | "startCommandResult" | "workbooks" | "bootstrap"> {
  return {
    protectedCommandAcceptedAt: options.protectedCommandAcceptedAt ?? ((commandId) => credentials.acceptedAt(commandId)),
    requestIdentity: options.requestIdentity ?? createSoloRequestIdentityCheckpoint({
      id: "local-operator",
      label: "Local operator",
    }),
    intake: options.intake ?? UNWIRED_INTAKE_SERVICE,
    ...(options.ocr === undefined ? {} : { ocr: options.ocr }),
    ...(options.notifications === undefined ? {} : { notifications: options.notifications(database) }),
    intakeCommandResult: createIntakeCommandResultQuery(database),
    workerCommandResult: createWorkerCommandResultQuery(database, { resolve: () => true }),
    resumeCommandResult: createResumeCommandResultQuery(database),
    startCommandResult: createStartCommandResultQuery(database, { resolve: () => true }, () => undefined),
    workbooks: { library: workbookLibrary, workflows: options.workbookWorkflows ?? [fixtureDescriptor],
      withReadPosition: serve => database.withAuthorityReadSnapshot(() => serve(database.changes.capturedChangeKey().changeLogSeq)) },
    bootstrap: {
      appVersion: "0.1.0",
      clock,
      modules: [{ descriptor: fixtureDescriptor, role: defineWorkflowRole({ kind: "standalone" }) }],
      descriptorSetHash: descriptorSetHash([fixtureDescriptor.contractFingerprint]),
      settingsSchemaHash: descriptorSetHash(["settings-schema"]),
      projection,
      actorLabel: () => "Fixture Operator",
      authorityMeta: () => database.getMeta(),
      workbookCompatibility: workflows => workbookLibrary.compatibility(workflows),
      preflightReport: () => report,
    },
  };
}

function routeQueries({ database, clock, artifacts, ids, artifactReader }: Storage,
  { search, reports, readActivityDocument }: ReturnType<typeof routeActivity>, options: RouteOptions):
  Pick<DashboardAppDeps, "xlsxExports" | "resolveWriteCommand" | "commandJournal" | "bulkCommandAcceptances" | "diagnosticBundles"> {
  return {
    xlsxExports: createOperatorXlsxExportService({
      clock,
      ids,
      sourceIdentity: database.backup.getSourceDatabaseIdentity(),
      artifacts,
      authority: database.authority.operatorXlsxExports,
      search,
      withSearchSnapshot: read => database.withAuthorityReadSnapshot(read),
      ...(readActivityDocument === undefined ? { activityReport: (from: string, to: string, token: string) => reports.readSelected(from, to, token) } : { readActivityDocument }),
    }),
    resolveWriteCommand: request => resolveWriteCommandTarget(request, database.authority),
    commandJournal: options.commandJournal?.(database.authority.commands)
      ?? database.authority.commands,
    bulkCommandAcceptances: {
      withTransaction: (work) => database.withAuthorityTransaction((repositories) =>
        work({ get: repositories.commands.getBulk, insert: repositories.commands.acceptBulk })),
    },
    ...(options.omitDiagnosticBundles
      ? {}
      : {
          diagnosticBundles: options.diagnosticBundles?.({
            runReader: sqliteRunReader(database, clock),
            authority: database.authority.diagnosticBundles,
            artifactReader,
            artifacts,
          }) ?? {
            runReader: sqliteRunReader(database, clock),
            authority: database.authority.diagnosticBundles,
            artifactReader,
          },
        }),
  };
}

function composeRoutes(storage: Storage, options: RouteOptions) {
  const queue = routeProjection(storage);
  const runDetailDeps = routeDetails(storage, queue, options);
  const settings = routeSettings(storage, options);
  const commands = routeCommands(storage, queue, settings, options);
  const hub = routeStream(queue.projection, runDetailDeps, commands, options);
  const preflight = routePreflight(storage.clock, options);
  const activity = routeActivity(storage, queue, options);
  return { ...queue, runDetailDeps, ...settings, ...commands, hub, ...preflight, activity, options };
}

type RouteContext = ReturnType<typeof composeRoutes>;

export async function harness(options: RouteOptions = {}): Promise<Harness> {
  const storage = await openRouteStorage(options);
  const { database, clock, profile, root, stateRoot, settingsPath, artifacts, artifactSourceReads } = storage;
  const context = composeRoutes(storage, options);
  const { projection, noteWriter, runDetailDeps, credentials, commands, startPlans, settingsEditor, hub, preflight } = context;
  const { search, activity, activityPopulation } = context.activity;
  const app = createDashboardApp({
    ...routeBootstrap(storage, context.activity, context),
    preflight,
    projection,
    search,
    activity,
    activityPopulation,
    ...routeQueries(storage, context.activity, options),
    runDetail: { ...runDetailDeps, itemAttemptHistory: createItemAttemptHistoryQuery({ database, reader: runDetailDeps.runReader, descriptors: runDetailDeps.descriptors }) },
    commands,
    startPlans,
    hub,

    settingsEditor,
    storage: {
      admission: profile.admission,
      credentials,
      doctorOptions: {
        stateRootTrustAnchor: root,
        stateRoot,
        authorityPath: join(stateRoot, "state.db"),
        backupDirectory: join(stateRoot, "backups", "authority"),
        busyTimeoutMs: 1000,
      },
      clock,
      serviceState: () => ({
        state: "never-run",
        reason: "the test harness runs no backup lane",
      }),
    },
    explorer: registeredExplorerQueryDeps(clock, descriptorSetHash([fixtureDescriptor.contractFingerprint])),
  });
  return { app, database, settingsPath, stateRoot, clock, noteWriter, hub, projection, artifacts, preflight, artifactSourceReads };
}
