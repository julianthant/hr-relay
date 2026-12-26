import { createPreflightReportService } from "../../../../src/backend/runtime/preflight/report-service.js";
import { openHarnessLogs } from "./http-route-logs.js";
import { type WorkbookSyncDownload } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { queryAssistantUsage } from "../../../../src/backend/assistant/usage-counts.js";
import { readSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { createBoundProfileFixture, boundProfileCredentials, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { seedInitialSettingsRuntimeConfig } from "../../fixtures/operator-command-fixtures.js";
import { sqliteRunReader } from "../canonical-run-reader.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { type StartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { createRunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import type { ArtifactBytesQueryDeps } from "../../../../src/backend/runs/queries/artifact-bytes.js";
import type { DiagnosticBundleQueryDeps } from "../../../../src/backend/runs/queries/diagnostic-bundle.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { type RequestIdentityCheckpoint } from "../../../../src/backend/transports/http/request-identity.js";
import { createDashboardApp, type DashboardAppDeps } from "../../../../src/backend/transports/http/routes/api.js";
import { type DashboardStreamHub, type DashboardStreamHubDeps } from "../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { initialSettingsFileRecord, settingsRuntimeIdentity } from "../../../../src/models/config/settings.js";
import { type PreflightDeadlineScheduler } from "../../../../src/models/preflight/preflight.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { bindWorkflowDelegationTargets, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { fixtureChildDescriptor, fixtureDescriptor } from "../../fixtures/descriptor-fixtures.js";
import { CONFIG_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { AT } from "./dashboard-harness.js";

export const HASH_B = resolveConfigWithProvenance(initialSettingsFileRecord().settings, hostConfigFacts({}), manualClock(AT)).fingerprint;

export interface Harness {
  readonly app: ReturnType<typeof createDashboardApp>;
  readonly database: AuthorityDatabase;
  readonly settingsPath: string;
  readonly stateRoot: string;
  readonly clock: ReturnType<typeof manualClock>;
  readonly noteWriter: ReturnType<typeof createNoteTimelineWriter>;
  readonly hub: DashboardStreamHub;
  readonly projection: ReturnType<typeof createRunQueueProjection>;
  readonly artifacts: ReturnType<typeof createContentAddressedArtifactWriter>;
  readonly preflight: ReturnType<typeof createPreflightReportService>;
  readonly artifactSourceReads: number[];
}

type DiagnosticBundleHarnessDeps = DiagnosticBundleQueryDeps
  & ArtifactBytesQueryDeps
  & Readonly<{ artifacts: ReturnType<typeof createContentAddressedArtifactWriter> }>;

const cleanups: (() => void | Promise<void>)[] = [];
export const disposeHttpRouteHarness = async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
};

type CommandAuditInsertFault = {
  commandId: string;
  armed: boolean;
  failures: string[];
};

function auditInsertCommandId(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || !("request" in input)) return undefined;
  const request = input.request;
  if (typeof request !== "object" || request === null || !("commandId" in request)) return undefined;
  return typeof request.commandId === "string" ? request.commandId : undefined;
}

function installCommandAuditInsertFault(database: AuthorityDatabase, fault: CommandAuditInsertFault): void {
  const real = database.authority;
  const commandAudits: AuthorityRepositories["commandAudits"] = Object.freeze({
    ...real.commandAudits,
    insert: (input: unknown) => {
      const commandId = auditInsertCommandId(input);
      if (fault.armed === true && commandId === fault.commandId) {
        fault.failures.push(commandId);
        throw new Error("synthetic-child-audit-failure");
      }
      return real.commandAudits.insert(input);
    },
  });
  const authority: AuthorityRepositories = Object.freeze({ ...real, commandAudits });
  Object.defineProperty(database, "authority", {
    value: authority, writable: true, configurable: true, enumerable: true,
  });
}

export type RouteOptions = {
  readonly descriptors?: readonly AnyWorkflowDescriptor[];
  readonly ids?: ReturnType<typeof sequentialIdFactory>;
  readonly reopen?: boolean;
  readonly observeArtifactOpen?: () => void;
  readonly workbookWorkflows?: readonly import("../../../../src/backend/workbooks/workbook-library-service.js").WorkbookReferenceWorkflow[];
  readonly workbookSync?: WorkbookSyncDownload;
  readonly profileFixture?: () => Promise<BoundProfileStorageFixture>;
  readonly protectedCommandAcceptedAt?: DashboardAppDeps["protectedCommandAcceptedAt"];
  readonly requestIdentity?: RequestIdentityCheckpoint;
  readonly beforeSubmit?: () => Promise<void>;
  readonly ocr?: DashboardAppDeps["ocr"];
  readonly notifications?: (database: AuthorityDatabase) => NonNullable<DashboardAppDeps["notifications"]>;
  readonly startPlans?: (real: StartPlanService) => StartPlanService;

  readonly maxPending?: number;
  readonly notificationStatus?: DashboardStreamHubDeps["notificationStatus"];
  readonly streamSettings?: boolean;
  readonly preflightBeforeRun?: () => Promise<void>;
  readonly preflightScheduler?: PreflightDeadlineScheduler;
  readonly omitDiagnosticBundles?: boolean;
  readonly diagnosticBundles?: (
    real: DiagnosticBundleHarnessDeps,
  ) => DiagnosticBundleHarnessDeps;
  readonly observeArtifactLeaseClosed?: () => void;
  readonly runCaptureAuthority?: (
    real: AuthorityRepositories["diagnosticBundles"],
  ) => AuthorityRepositories["diagnosticBundles"];
  readonly commandJournal?: (
    real: DashboardAppDeps["commandJournal"],
  ) => DashboardAppDeps["commandJournal"];
  readonly commandAuditInsertFault?: CommandAuditInsertFault;
  readonly activityOnLane?: boolean;
};

export async function openRouteStorage(options: RouteOptions) {
  const profile = await (options.profileFixture ?? createBoundProfileFixture)();
  const root = profile.workspace, stateRoot = profile.stateRoot;
  const settingsPath = join(root, ".tracker", "settings", "settings.json");
  const clock = manualClock(AT);
  const ids = options.ids ?? sequentialIdFactory("c");
  const database = AuthorityDatabase.open(
    { path: join(stateRoot, "state.db"), busyTimeoutMs: 1000, migrationOwner: "bff-flow-test" },
    { clock },
  );
  const { timelineLog, close: closeLogs } = openHarnessLogs(database, stateRoot);
  if (!options.reopen) database.withAuthorityTransaction(repositories => {
    seedInitialSettingsRuntimeConfig(database, clock);
    repositories.configSnapshots.insert(CONFIG_SNAPSHOT);
  });
  assert.equal("projections" in database, false, "the retired projection repositories have no database capability");
  const writer = createContentAddressedArtifactWriter({ admission: profile.admission });
  const artifacts: typeof writer = options.observeArtifactOpen === undefined ? writer : {
    ...writer,
    open(ref) {
      options.observeArtifactOpen?.();
      return writer.open(ref);
    },
  };
  const artifactSourceReads: number[] = [];
  const artifactReader = createServerVerifiedArtifactReader({
    admission: profile.admission,
    observeIo: (kind, bytes) => {
      if (kind === "source-read") artifactSourceReads.push(bytes);
    },
    ...(options.observeArtifactLeaseClosed === undefined
      ? {}
      : { observeLeaseClosed: options.observeArtifactLeaseClosed }),
  });
  cleanups.push(async () => {
    const readiness = await Promise.allSettled([artifacts.ready, artifactReader.ready]);
    const failures = readiness.filter(result => result.status === "rejected").map((result): unknown => result.reason);
    if (failures.length > 0) throw new AggregateError(failures, "artifact initialization failed");
    closeLogs();
    database.close();
    await profile.close();
  });
  return { profile, root, stateRoot, settingsPath, clock, ids, database, timelineLog, artifacts, artifactSourceReads, artifactReader };
}

export type Storage = Awaited<ReturnType<typeof openRouteStorage>>;

export function routeProjection({ database, clock, stateRoot }: Storage, workflows: readonly AnyWorkflowDescriptor[] = [fixtureDescriptor]) {
  bindWorkflowDelegationTargets([fixtureDescriptor, fixtureChildDescriptor]);
  const descriptors = {
    resolve: (workflowId: string) => workflows.find(workflow => workflow.id === workflowId),
  };
  const projection = createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(database, { from, to, generatedAt }),
    timeline: database.authority.timelineEvents,
    reader: sqliteRunReader(database, clock),
    stateRoot,
    clock,
    appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash(workflows.map(workflow => workflow.contractFingerprint)),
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

  const spans = createTimelineEmitter({
    repository: database.authority.timelineEvents,
    clock,
    pid: 4242,
  });
  const noteWriter = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  return { descriptors, workflows, projection, spans, noteWriter };
}

export function routeDetails({ database, clock, timelineLog, stateRoot, artifactReader }: Storage,
  { projection, descriptors, workflows }: ReturnType<typeof routeProjection>, options: RouteOptions) {
  const runDetailDeps = { timeline: { ...database.authority.timelineEvents, page: timelineLog.page, highWaterMark: timelineLog.highWaterMark,
    withReadSnapshot: timelineLog.withReadSnapshot }, runReader: sqliteRunReader(database, clock),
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
    trust: createReceiptService({ database, runReader: sqliteRunReader(database, clock), descriptors: workflows }),
    captures: {
      runReader: sqliteRunReader(database, clock),
      authority: options.runCaptureAuthority?.(database.authority.diagnosticBundles)
        ?? database.authority.diagnosticBundles,
      artifactReader,
    },
  };
  return runDetailDeps;
}

export function trackRouteCleanup(cleanup: () => void | Promise<void>) {
  cleanups.push(cleanup);
}

export function routeSettings({ database, clock, profile }: Storage, options: RouteOptions) {
  const activeSettings = resolveConfigWithProvenance({}, hostConfigFacts({}), clock);
  const activeSettingsIdentity = settingsRuntimeIdentity(initialSettingsFileRecord(), activeSettings.fingerprint);
  const credentials = boundProfileCredentials(profile.admission);
  const settingsFile = {
    read: () => {
      const record = readSettings(database.authority);
      const persisted = settingsRuntimeIdentity(record, resolveConfigWithProvenance(record.settings, hostConfigFacts({}), clock).fingerprint);
      if (
        persisted.settingsRevision === activeSettingsIdentity.settingsRevision
        && persisted.settingsSchemaHash === activeSettingsIdentity.settingsSchemaHash
        && persisted.settingsFingerprint === activeSettingsIdentity.settingsFingerprint
      ) {
        return { record, activeConfig: activeSettings.config, activePreferences: activeSettings.preferences, runtimeStatus: { state: "current" as const, identity: activeSettingsIdentity } };
      }
      return { record, activeConfig: activeSettings.config, activePreferences: activeSettings.preferences, runtimeStatus: { state: "restart-required" as const, active: activeSettingsIdentity, persisted } };
    },
  };
  if (options.commandAuditInsertFault !== undefined) installCommandAuditInsertFault(database, options.commandAuditInsertFault);
  return { settingsFile, credentials };
}
