import { inspectAuthorityIdentityReadOnly, inspectExistingReadOnly, inspectSpanRunsReadOnly, inspectTimelinePageReadOnly } from "./authority-database/read-only-inspections.js";
import { inspectPreservedRecoveryEvidenceReadOnly, inspectTimelineReadOnly } from "./authority-database/recovery-evidence-inspections.js";
import { resumePendingLogout, settlePendingLogout } from "./authority-database/pending-logout.js";
import { assertLogoutBatchPreimage, assertPendingLogoutCompletion, assertPendingLogoutPublication, capturePendingLogoutSource, publishLogoutBatchPostimage,
  type LogoutContext, type LogoutCustody } from "./authority-database/pending-logout-custody.js";
import { calendarChangeIntervalClear, capturedChangeKey, changeKey, getMeta, pollCapturedChangeKey, rawChangeKey, readChangeInterval,
  trackAuthorityRuns, trackAuthorityTables, type ChangePositionConnection, type ChangePositionState } from "./authority-database/change-position.js";
import { assertOpenedByExclusive, autoCheckpointPages, createReadLaneTimelineQuery, dashboardHistory, holdCheckpointCustody, readLaneHistory,
  retainDashboardReadSource, timelineCursorOffset, type HistoryLaneConnection, type HistoryLaneState, type ReadLaneArchive } from "./authority-database/history-lanes.js";
import { activityRunWorkflows, failedReadBackWriteAttempts, readActivityEvidence, readActivityRuns, readApplicationActivity, readFailurePatternPage,
  type ActivityEvidenceSelection, type ActivityPage, type ActivityReadConnection, type ActivityReadState, type ApplicationActivity } from "./authority-database/activity-reads.js";
import { checkQueueDaySources, listItemAttemptHistorySources, listQueueItemAttempts, readQueueDayCounts, withDashboardQueueRead,
  type QueueDayObservation, type QueueDayReadConnection } from "./authority-database/queue-day-reads.js";
import { getRunSummaries, inspectSchema, queryRunCalendar, queryRunSummaries, readRunSummaries, rebuildRunSearchIndex, registerRunSearchDeclarations,
  runSummaryReadPosition, summaryWorkflows, type RunSummaryReadConnection } from "./authority-database/run-summary-reads.js";
import { assistantStartedRunIds, browserWorkerOwner, canonicalPerson, heldDuoLeases, nextDuoLeaseExpiry, readManagedArtifactReferences, readProfileResourceCustody,
  type ProfileCustodyConnection } from "./authority-database/profile-custody.js";
import { sweepOrdinaryDiagnostics } from "./authority-database/diagnostic-retention.js";
import { resumeRunDeletionFiles, settleRunDeletionFiles, type RunDeletionFileConnection } from "./authority-database/run-deletion-files.js";
import { assertPristineQueuedRun, recoverCrashedRun, releaseHeldSessionLeases, settleInterruptedWorker, type CrashRecoveryConnection } from "./authority-database/crash-recovery.js";
import { settleLifecycleTerminalEvidence, terminalizeFailure, terminalizeSuccess, type TerminalizationConnection } from "./authority-database/run-terminalization.js";
import { assertStoredTerminalDependencies, type StoredTerminalDependencyConnection } from "./authority-database/stored-terminal-dependencies.js";
import { assertCurrentExecution, assertFailureMatchesRun, assertFailureWasCurrentExecution, assertResultMatchesRun, assertTerminalAuthorizationConsequence,
  assertTerminalAuthorizationMatchesRun, assertTerminalClaim, type ExecutionProofConnection } from "./authority-database/terminal-evidence-checks.js";
import { insertFailure, insertRunResult, type TerminalResultWriter } from "./authority-database/terminal-result-rows.js";
import { commitRecheckedParkedWrite, commitWriteAttempt, settleResolvedParkedAbsence, type WriteConfirmationConnection } from "./authority-database/write-confirmations.js";
import { createNativeRows } from "./authority-database/native-rows.js";
import { prepareChangeLogCommit, readProjectionRecord, validateExternalQuerySources, withOwnReadSnapshot,
  withReadSnapshot, type ReadSnapshotConnection, type ReadSnapshotState } from "./authority-database/read-snapshots.js";
import { afterAuthorityCommit, authorityWrite, beginSlowOperation, bindLogPublisher, publishLogAfterCommit,
  withTransaction, type TransactionConnection, type TransactionState } from "./authority-database/transaction-scope.js";
import { convertEvidenceSchemas, readEvidenceSchemaHash } from "./authority-database/evidence-schema-conversion.js";
import { inspectEvidenceSchemaUpgrade } from "./authority-database/evidence-schema-inspection.js";
import { classifyFixedLayoutActivation, publishFixedLayoutActivation } from "./authority-database/fixed-layout-activation.js";
import { classifyStartupFailure, inspectRegisteredPersonAtStartup, matchesStartupCheckpoint, repairMissingRunSearchProjection } from "./authority-database/registered-person-startup.js";
import { compactStopped, consumeStartupLogoutConversion, convertStartupUpgradeLogout, inspectStoppedUpgrade, prepareStartupLogoutConversion,
  readUpgradePhases, reclaimStoppedDiagnostics, upgradeStopped } from "./authority-database/stopped-upgrades.js";
import type { AuthorityClaimOperations, AuthorityConnection, AuthorityWriteReads } from "./authority-repositories/connection.js";
import { createEvidenceReceiptRepositories } from "./authority-repositories/evidence-receipts.js";
import { assertCommandIdentity, createCommandJournalRepositories } from "./authority-repositories/command-journal.js";
import { createLifecycleCommandLookups } from "./authority-repositories/lifecycle-command-lookups.js";
import { createLifecycleJournalRepository } from "./authority-repositories/lifecycle-journal.js";
import { bindNativeOperations } from "./authority-repositories/native-operations.js";
import { createRunOutcomeRepositories } from "./authority-repositories/run-outcome-records.js";
import { createRunQueryRepository } from "./authority-repositories/run-queries.js";
import { createRunMutationRepository } from "./authority-repositories/run-mutations.js";
import { readFlatArchiveInventory } from "./authority-database/flat-archive-inventory.js";
import { cancelQueuedRunsNative6, readFlatQueuedRunCancellation } from "./authority-database/flat-queued-run-cancellation.js";
import { readIncompleteOnboardingInventory, readProfileMaintenanceInventory, readProfileRestoreBrowserInventory,
  readRestoreCandidateInventory, readStoppedBrowserInventory,
} from "./authority-database/stopped-inventories.js";
import { createDelegationRepositories } from "./authority-repositories/delegation-dependencies.js";
import { bindDelegationOperations } from "./authority-repositories/delegation-operations.js";
import { createWriteRepositories } from "./authority-repositories/write-intents.js";
import { createRunAdmissionRepository } from "./authority-repositories/run-admission.js";
import { createRunClaimRepository } from "./authority-repositories/run-claims.js";
import { createRunRows } from "./authority-repositories/run-rows.js";
import { createWriteIntentRows, isWorkerExecutionLost } from "./authority-repositories/write-intent-rows.js";
import { createDelegationReadMemo } from "./authority-repositories/delegation-read-memo.js";
import { createDiagnosticBundleRepository } from "./authority-repositories/diagnostic-bundles.js";
import { createNotificationRepository } from "./authority-repositories/notifications.js";
import { createStartPlanRepository } from "./authority-repositories/start-plans.js";
import { createDuoCeremonyLeaseRepository, writeDuoCeremonyLease } from "./authority-repositories/duo-ceremony-leases.js";
import { createWorkerPoolRepository } from "./authority-repositories/worker-pools.js";
import { createRunSessionRepository } from "./authority-repositories/run-sessions.js";
import { readStartupFile, type StartupFile } from "./startup-file-proof.js";
import { createDashboardSnapshotQuery } from "./authority-dashboard-snapshot.js";
import type { LogMutation } from "../events/log-mutations.js";
import type { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { createWorkerSlotRepository } from "./worker-slots.js";
import { stoppedProfileOwnsCredentialCommand } from "../configuration/protected-settings-upgrade.js";
import type { EvidenceSchemaOwner } from "../../../models/storage/evidence-schema-admission.js";
import { fileStatus } from "../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../maintenance/custody-availability.js";
import { readRunSettlementRow } from "./run-settlement-row.js";
import { readContinuationGate, validateRunContinuation } from "./run-continuation.js";
import { AuthenticatedRunContinuation } from "./run-continuation-delegation.js";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync,statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { z } from "zod";
import type { ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { CHANGE_LOG_SCHEMA_VERSION, singletonChangeKeys, type ChangeEntry } from "./authority-change-log.js";
import { AuthorityUpgradeRecordSchema, type AuthorityTableName, type TableName } from "../../../models/config/authority.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import { reconstructConfirmedOperation } from "../../../models/events/confirmed-operation.js";
import type { TimelineEventRecord, TimelineRepository } from "../../../models/events/timeline.js";
import { ProfileDatabaseBindingSchema,type LogoutOperation } from "../../../models/profiles/profile.js";
import { type RunRecord } from "../../../models/run/record.js";
import { DiagnosticBundleSchema } from "../../../models/trust/diagnostic.js";
import { CommandAuditRecordSchema, CommandRequestSchema, RunLifecycleCommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type InstallationLease } from "../admission/installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { sameDirectory, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { assertCredentialStoreOwner } from "../configuration/credential-store.js";
import type { FixedLayoutActivation } from "../maintenance/fixed-layout.js";
import type { ProfileBrowserClosure } from "../maintenance/profile-inventory.js";
import { attachHistoryArchive, runIndex } from "./isolated-history-store.js";
import { privatePathRejects } from "../private-path.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { createAssistantAppliedEditRepository } from "./assistant-applied-edits.js";
import { createAssistantAuthorizationRepository } from "./assistant-authorization.js";
import { createAssistantModelPreferenceRepository } from "./assistant-model-preference.js";
import { authoritySourceDatabaseIdentity,type AuthorityBackupExpectedSource } from "./database-identity.js";
import { createOcrReviewRepository } from "./ocr-review.js";
import { createFailureResolutionRepository } from "./failure-resolution.js";
import { createGeneratedArtifactRepository } from "./generated-artifacts.js";
import { createImportedArtifactRepositories } from "./imported-artifacts.js";
import { deletionArtifactValues } from "./native-run-deletion.js";
import { createNotificationMetadataRepositories,validateNotificationMetadata } from "./notification-publications.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { execMigrationStatement } from "./worker-custody-migration.js";
import { updateRunRecord } from "./run-record-row.js";
import { createRunSearchIndex, readFailurePatternPage as readNativeFailurePatternPage } from "./run-search-index.js";
import { RunHeartbeatRequestSchema } from "./run-store-contracts.js";
import { createRunSummaries } from "./run-summaries.js";
import { createSettingsActivationRepositories } from "./settings-activation.js";
import { readAppSettings } from "./settings-storage.js";
import { createTimelineRepository } from "./timeline-repository.js";
import { applyStoppedLogAppends, initializeLogDatabases } from "./log-database-maintenance.js";
import { createWorkbookLibraryRepository } from "./workbook-library-repository.js";
import { FailureRecordSchema } from "../../../models/trust/failure.js";
import { RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { DuoCeremonyLeaseRecordSchema } from "../../../rules/sessions/duo-ceremony-lease.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { mintDuoCeremonyLeaseToken, retireDuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import { type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { VerifiedBackup } from "./backup-service.js";
import { authenticateDelegationRefresh } from "./delegation-refresh.js";
import { currentDelegationManifests, authenticateDescendantHome, delegationEdgeForChild, readDelegationInvocationEvidence, retainedDelegationManifests } from "./delegation-authority.js";
import { authenticateFinishedEmergencyContactFilingRetry } from "./emergency-contact-filing-retry.js";
import { createExclusiveSessionLeaseRepository } from "./exclusive-session-leases.js";
import { createAssistantM1HistoryRepository, type AssistantM1HistoryRepository } from "./assistant-history.js";
import { createAssistantProposalRepository, type AssistantProposalRepository } from "./assistant-proposals.js";
import { createAssistantChainRepository } from "./assistant-chains.js";
import { createAssistantRunWatchRepository } from "./assistant-run-watches.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS, auditMigrationTableCoverage, isCurrentAuthoritySchemaVersion } from "./migrations.js";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection, type SpanAuthorityReadSnapshot, type SpanAuthorityRunRoot } from "./recovery-contracts.js";
import { type FailureTerminalizationReport, type SuccessTerminalizationReport } from "./run-terminal-contracts.js";
import { type AtomicWriteCommitReport } from "./write-commit-contracts.js";
import { type ChangeLogReader, changeLogHighWater, CHANGE_LOG_RETAINED_ENTRIES, readAuthorityChanges, validateAuthorityChanges, readSingletonImage, changeLogBaseline } from "./authority-change-admission.js";
import { readIntPragma, AuthorityDatabaseOptionsSchema, type AuthorityDatabaseOpenModeSchema, existingDatabaseLocation, errorMessage, readMetaRow, readTextPragma, optimizeAuthorityPlanner, AUTHORITY_WAL_SIZE_LIMIT_BYTES, type AuthorityMetaSchema, AuthoritySchemaInspectionSchema, configureWritableConnection, tableNames, type MetaRowSchema } from "./authority-connection.js";
import { inspectStoredData, CredentialContextRequiredError, AuthoritySchemaVersionError, AuthorityFormatUnsupportedError, type StartupFailureClassification } from "./authority-errors.js";
import { assertNativeSchema, checkSqliteIntegrity, assertReadLaneDatabase, upgradeInspections, type VerifiedUpgradeImage, type NativeInspection, inspectNativeAuthority, assertPublishedAssistantNumbering, startupImageDigest, inspectStoppedTransaction, inspectOpenDatabase, checkInspectionPragmas } from "./authority-inspection.js";
import type { AuthorityRepositories, AuthorityWriteCommitHooks, AuthorityTerminalizationHooks, AuthorityLifecycleHooks, SlowOperationHook, EarlierRunEvents, PendingLogoutServices, RunRepository } from "./authority-repositories.js";
import { assertTimelineOwner, assertTerminalEvidenceOwner, timelineEvidenceRepositories, assertConfirmationPublication, authenticateStoredWriteResolution } from "./authority-run-evidence.js";
import { readManagedArtifactReferencesFromDatabase, withDirectReaderAdmission, inspectExistingDatabaseReadOnly, type AuthorityReadIdentitySnapshot } from "./authority-stopped-reads.js";
import { validateAuthorityRecordSchemas } from "./authority-stored-rows.js";
import { fixedLayoutAppSettings, type StartupLogoutConversion, assertAuthorityUpgradeAppend, readAuthorityUpgradeRecords } from "./authority-upgrades.js";

type StartupPosition = Pick<ChangeLogReader, "cursor" | "singleton" | "schemaCookie">;
type StartupCheckpoint = {
  file: StartupFile;
  digest: string;
  inspection?: AuthorityCopyInspection;
  pending?: StartupPosition;
};

const startupCheckpoints = new WeakMap<RuntimeAdmission["lifetime"], Map<string, StartupCheckpoint>>();

function checkpointsFor(admission: RuntimeAdmission) {
  const lifetime = admission.lifetime;
  let checkpoints = startupCheckpoints.get(lifetime);
  if (checkpoints === undefined) {
    checkpoints = new Map<string, StartupCheckpoint>();
    startupCheckpoints.set(lifetime, checkpoints);
  }
  return checkpoints;
}

function checkStartupChanges(database: DatabaseSync, from: StartupPosition): "proved" | "unproved" {
  if (from.schemaCookie !== readIntPragma(database, "schema_version")) return "unproved";
  let entries: readonly ChangeEntry[];
  try {
    const count = changeLogHighWater(database) - from.cursor;
    if (count <= 0 || count > CHANGE_LOG_RETAINED_ENTRIES) return "unproved";
    entries = readAuthorityChanges(database, from.cursor);
    if (entries.length !== count || !entries.every((entry, i) => entry.seq === from.cursor + i + 1)) return "unproved";
  } catch { return "unproved"; }
  assertNativeSchema(database);
  checkSqliteIntegrity(database);
  inspectStoredData(() => validateAuthorityChanges(database, entries, singletonChangeKeys(from.singleton, readSingletonImage(database))));
  inspectStoredData(() => validateNotificationMetadata(database));
  return "proved";
}

export class AuthorityDatabase implements Disposable {
  static async withUpgradeInspections<T>(work: () => Promise<T>): Promise<T> {
    if (upgradeInspections.getStore()?.active) return work();
    const scope = { active: true, images: new Map<string, VerifiedUpgradeImage>(), backupCopies: new Map<string, NativeInspection>() };
    try { return await upgradeInspections.run(scope, work); }
    finally { scope.active = false; scope.images.clear(); scope.backupCopies.clear(); }
  }

  readonly #admission: RuntimeAdmission;
  readonly #admitMutation: () => void;
  #database: DatabaseSync;
  #assistantEpoch: () => number = () => { throw new Error("assistant-epoch-unbound"); };
  #clock: Clock;
  #path: string;
  #busyTimeoutMs: number;
  #openMode: z.infer<typeof AuthorityDatabaseOpenModeSchema> = "read-write";
  #credentialCommandIds: (commandId: string) => boolean;
  #optimizeOnClose: boolean;
  #closed = false;
  readonly #readSnapshotState: ReadSnapshotState = {
    validatedExternalDataVersion: undefined, snapshotExternalDataVersion: undefined, projectionRowReads: undefined,
    lastChangePruneMs: undefined, temporaryProjectionChanges: 0,
  };
  readonly #transactionState: TransactionState = {
    depth: 0, mode: undefined, savepointSequence: 0, savepointRollbacks: 0, dirty: false, commitCallbacks: [],
    logPublisher: undefined, debugAppendsOwnedByLogWriter: false, slowDepth: 0,
  };
  readonly #historyLanes: HistoryLaneState = { cursorOffset: 0, checkpointCustodians: 0, readSources: new Set() };
  readonly #nativeRows: ReturnType<typeof createNativeRows>;
  #openedFileIdentity: DirectoryIdentity | undefined;
  readonly #logoutCustody: LogoutCustody = { publication: undefined, batch: undefined };
  readonly #lifecycleLookups = createLifecycleCommandLookups({ prepare: sql => this.#database.prepare(sql),
    projectionOrder: () => this.#activityState.runPage || this.#transactionState.mode !== "read" || this.#changePosition.reader === undefined || this.#readSnapshotState.snapshotExternalDataVersion === undefined
      || this.#readSnapshotState.validatedExternalDataVersion !== this.#readSnapshotState.snapshotExternalDataVersion ? undefined : this.#historyLanes.owner === undefined ? "commands" : "history" });
  readonly #activityState: ActivityReadState = { runPage: false };
  readonly #activityReadConnection: ActivityReadConnection = {
    state: this.#activityState,
    prepare: sql => this.#database.prepare(sql),
    assertOpen: () => this.#assertOpen(),
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    authorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
    validateSources: () => validateExternalQuerySources(this.#readSnapshotConnection),
    parseNativeRow: (table, row, schema) => this.#nativeRows.parseNativeRow(table, row, schema),
    listPendingArtifacts: () => this.authority.artifactOutbox.listPending(),
    readFailure: id => this.authority.failures.get(id),
    readWriteAttempt: id => this.authority.writeAttempts.get(id),
    readCommand: id => this.authority.commands.get(id),
    readRunResult: id => this.authority.runResults.get(id),
    readRun: id => this.authority.runs.get(id),
    readParents: envelopes => this.authority.dependencies.parents(envelopes),
    retainedManifests: runId => retainedDelegationManifests(this.authority, runId),
    waitState: run => this.#delegationReads.waitState(run),
    workflows: () => this.#getRunSummaries().workflows(),
    runIndex: index => runIndex(this.#database, index),
    assertSearchReady: () => {
      if (readSingletonImage(this.#database).search_state !== "ready") throw new Error("run-search-index-rebuild-required");
    },
    failurePage: (through, after) => readNativeFailurePatternPage(this.#database, this.#historyLanes.owner !== undefined, through, after),
    readSettlement: id => readRunSettlementRow(this.#database, id),
  };
  readonly #queueReadConnection: QueueDayReadConnection = {
    state: {},
    prepare: sql => this.#database.prepare(sql),
    mode: () => this.#transactionState.mode,
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    authorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
    validateExternalSources: () => validateExternalQuerySources(this.#readSnapshotConnection),
    highWater: () => changeLogHighWater(this.#database),
    readSettings: () => readAppSettings(this.#database),
    calendarIntervalClear: (from, through) => calendarChangeIntervalClear(this.#changePositionConnection.readChanges, from, through),
    readCounts: (from, to) => this.readQueueDayCounts(from, to),
    runDayIndex: () => runIndex(this.#database, "runs_day_idx"),
    readParents: envelopes => this.authority.dependencies.parents(envelopes),
    snapshotMemo: () => this.#delegationReads.snapshotMemo(),
    changeReaderAvailable: () => this.#changePosition.reader !== undefined,
    capturedPosition: () => this.capturedChangeKey(),
  };
  readonly #runSummaryConnection: RunSummaryReadConnection = {
    state: {},
    createSummaries: () => createRunSummaries(this.#database, run => this.#delegationReads.waitState(run), envelopes => this.authority.dependencies.parents(envelopes)),
    authorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
    validateSources: () => validateExternalQuerySources(this.#readSnapshotConnection),
    getMeta: () => this.getMeta(),
    mode: () => this.#transactionState.mode,
    searchState: () => readSingletonImage(this.#database).search_state,
    capturedPosition: () => this.capturedChangeKey(),
    changeReaderAvailable: () => this.#changePosition.reader !== undefined,
    calendarIntervalClear: (from, through) => calendarChangeIntervalClear(this.#changePositionConnection.readChanges, from, through),
    project: (run, searchValidation) => withTransaction(this.#transactionConnection, "projection", run, searchValidation),
    runSearch: () => createRunSearchIndex(this.#database),
    now: () => this.#now(),
    assertOpen: () => this.#assertOpen(),
    tableNames: () => this.#tableNames(),
    readIntPragma: name => this.#readIntPragma(name),
    readTextPragma: name => this.#readTextPragma(name),
  };
  readonly #changePosition: ChangePositionState = {};
  readonly #changePositionConnection: ChangePositionConnection = {
    state: this.#changePosition,
    assertOpen: () => this.#assertOpen(),
    nativeOpen: () => !this.#closed && this.#database.isOpen,
    inTransaction: () => this.#database.isTransaction,
    mode: () => this.#transactionState.mode,
    highWater: () => changeLogHighWater(this.#database),
    schemaCookie: () => readIntPragma(this.#database, "schema_version"),
    dataVersion: () => readIntPragma(this.#database, "data_version"),
    prepare: sql => this.#database.prepare(sql),
    readChanges: (after, limit) => readAuthorityChanges(this.#database, after, limit),
    readMetaRow: () => this.#readMetaRow(),
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    validateChanges: () => validateExternalQuerySources(this.#readSnapshotConnection),
    capturedKey: () => this.capturedChangeKey(),
    pollCapturedKey: () => this.pollCapturedChangeKey(),
    temporaryProjectionChanges: () => this.#readSnapshotState.temporaryProjectionChanges,
  };
  #startupOwner?: { checkpoints: Map<string, StartupCheckpoint>; file: StartupFile;
    digest: string; position: StartupPosition; dataVersion: number; inspection?: AuthorityCopyInspection };
  readonly #rowAccess: Pick<AuthorityConnection, "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord" | "transactionMode" | "withAuthorityTransaction"> = {
    prepare: sql => this.#database.prepare(sql),
    readRecord: (table, key, schema) => this.#nativeRows.readRecord(table, key, schema),
    parseNativeRow: (table, row, schema) => this.#nativeRows.parseNativeRow(table, row, schema),
    authorityWrite: (table, operation) => authorityWrite(this.#transactionConnection, table, operation),
    withAuthorityTransaction: work => this.withAuthorityTransaction(work),
    transactionMode: () => this.#transactionState.depth === 0 ? undefined : this.#transactionState.mode,
  };
  readonly #delegation = bindDelegationOperations(() => this.authority);
  readonly #delegationReads = createDelegationReadMemo({ ...this.#rowAccess, delegation: this.#delegation, savepointRollbacks: () => this.#transactionState.savepointRollbacks });
  readonly #runRows = createRunRows({ ...this.#rowAccess,
    readProjected: (runId, read) => readProjectionRecord(this.#readSnapshotConnection, this.#readSnapshotState.projectionRowReads?.runs, runId, read),
    updateRecord: record => updateRunRecord(this.#database, record), afterWrite: record => { this.#lifecycleHooks?.afterRunWrite?.(record); } });
  readonly #claims: AuthorityClaimOperations = {
    runAdmission: () => this.authority.runs.admission(),
    matchesClaim: input => this.authority.runtimeConfig.matchesClaim(input),
    matchesRun: (configFingerprint, runFingerprint) => this.authority.runtimeConfig.matchesRun(configFingerprint, runFingerprint),
    authenticateDelegationRefresh: (...rest) => authenticateDelegationRefresh(this.authority, ...rest),
    reconcileDependencies: (runId, now) => this.authority.dependencies.reconcile(runId, now),
    dependencyReadiness: (runId, intent) => this.authority.dependencies.readiness(runId, intent),
    afterClaimSelection: () => { this.#lifecycleHooks?.afterClaimSelection?.(); },
    withTemporaryChanges: work => {
      const before = rawChangeKey(this.#changePositionConnection).totalChanges;
      try { return work(); } finally { this.#readSnapshotState.temporaryProjectionChanges += rawChangeKey(this.#changePositionConnection).totalChanges - before; }
    },
    changeReaderSchemaCookie: () => this.#changePosition.reader?.schemaCookie,
  };
  readonly #writeReads: AuthorityWriteReads = {
    readRun: runId => this.#runRows.read(runId), workerSlot: workerId => this.authority.workerSlots.get(workerId),
    authenticDescendantHome: (run, homeWorkflow) => authenticateDescendantHome(this.authority, run, homeWorkflow),
    assertCurrentExecution: (runId, claim) => { assertCurrentExecution(this.#executionProofConnection, runId, claim); },
    getCommand: commandId => this.authority.commands.get(commandId), getCommandAudit: auditId => this.authority.commandAudits.get(auditId),
  };
  readonly #writeRows = createWriteIntentRows({ ...this.#rowAccess, writeReads: this.#writeReads, markAuthorityDirty: () => { this.#transactionState.dirty = true; } });
  #writeCommitHooks: AuthorityWriteCommitHooks | undefined;
  #terminalizationHooks: AuthorityTerminalizationHooks | undefined;

  #lifecycleHooks: AuthorityLifecycleHooks | undefined;
  #slowOperation: SlowOperationHook | undefined;

  readonly #repositoryConnection: AuthorityConnection;
  readonly authority: AuthorityRepositories;

  private constructor(
    admission: RuntimeAdmission,
    input: unknown,
    clock: Clock,
    writeCommitHooks?: AuthorityWriteCommitHooks,
    terminalizationHooks?: AuthorityTerminalizationHooks,
    lifecycleHooks?: AuthorityLifecycleHooks,
    credentials?: CredentialStore,
    purpose: "stopped-startup-recovery" | "stopped-layout-source" | "stopped-layout-target" | "ordinary" | "profile-initialization" | "profile-onboarding-debug" | "stopped-restore-projection" | "stopped-span-root-repair" | "stopped-logout-settlement" | "stopped-logout-inspection" = "ordinary",
    slowOperation?: SlowOperationHook,
    laneImage?: "capture" | Readonly<{ digest: string }>,
  ) {
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    this.#admission = requireRuntimeAdmission(admission);
    this.#admission.checks.assertAuthorityOpenMode(options.openMode);
    this.#admitMutation = purpose === "stopped-startup-recovery" ? () => this.#admission.profiles.assertStoppedStartupRecoveryDatabase(options.path)
      : purpose === "stopped-layout-target" ? () => this.#admission.assertFixedLayoutDatabase(options.path)
      : purpose === "stopped-layout-source" ? () => { throw new Error("fixed-layout-source-read-only-required"); }
      : purpose === "ordinary" ? () => this.#admission.assertWritable()
      : purpose === "profile-initialization" || purpose === "profile-onboarding-debug" ? () => this.#admission.checks.assertProfileInitialization()
      : purpose === "stopped-restore-projection" ? () => this.#admission.assertStoppedRestoreProjection(options.path)
      : purpose === "stopped-span-root-repair" ? () => this.#admission.assertStoppedProfile(this.#admission.machine.maintenanceOperation())
      : purpose === "stopped-logout-settlement" ? () => { this.#admission.assertPendingLogoutSettlementDatabase(options.path); }
      : () => { throw new Error("profile-logout-inspection-read-only-required"); };
    if (purpose === "stopped-startup-recovery") this.#admission.profiles.assertStoppedStartupRecoveryDatabase(options.path);
    else if (purpose === "stopped-layout-source") {
      if (options.openMode === "read-write") throw new Error("fixed-layout-source-read-only-required");
      this.#admission.checks.assertReadOnlyAuthorityDatabase(options.path);
    } else if (purpose === "stopped-layout-target") this.#admission.assertFixedLayoutDatabase(options.path);
    else if (purpose === "stopped-logout-inspection") {
      if (options.openMode === "read-write") throw new Error("profile-logout-inspection-read-only-required");
      this.#admission.assertPendingLogoutInspectionDatabase(options.path);
    } else if (purpose === "stopped-logout-settlement") {
      const operation = this.#admission.assertPendingLogoutSettlementDatabase(options.path);
      if (operation.settlement?.phase === "done" && options.openMode === "read-write") throw new Error("profile-logout-settlement-already-done");
    } else if (purpose === "stopped-span-root-repair") this.#admission.checks.assertReadOnlyAuthorityDatabase(options.path);
    else this.#admission.checks.assertAuthorityDatabase(options.path);
    if (credentials !== undefined) assertCredentialStoreOwner(credentials, this.#admission);
    const binding = this.#admission.profileBinding;
    const existed = options.path !== ":memory:" && existsSync(options.path);
    const readOnlyNoMigrate = options.openMode !== "read-write";
    this.#optimizeOnClose = purpose === "profile-initialization";
    const mayCreate = purpose === "profile-initialization" || options.path === ":memory:";
    if (existed && purpose === "profile-initialization") throw new Error("profile-database-initialization-already-exists");
    if (!existed && !mayCreate && !readOnlyNoMigrate) throw new Error("profile-database-binding-required");
    if (readOnlyNoMigrate && !existed) {
      throw new Error(`${options.openMode} requires an existing authority database`);
    }
    if (existed) {
      requireDatabaseSourcePath(options.path);
      const identity = fileStatus(options.path);
      if (!identity.isFile() || (identity.nlink !== 1 && identity.nlink !== 1n) || privatePathRejects(options.path, identity, "owner")) throw new Error("profile-database-identity-invalid");
      this.#openedFileIdentity = Object.freeze({ device: identity.dev, inode: identity.ino });
    }
    if (existed && statSync(options.path).size === 0) {
      throw new Error(`authority database ${options.path} exists but is empty; refusing to replace it`);
    }
    this.#clock = clock;
    this.#writeCommitHooks = writeCommitHooks;
    this.#terminalizationHooks = terminalizationHooks;
    this.#lifecycleHooks = lifecycleHooks;
    this.#slowOperation = slowOperation;
    this.#path = options.path;
    this.#busyTimeoutMs = options.busyTimeoutMs;
    this.#openMode = options.openMode;
    this.#database = new DatabaseSync(readOnlyNoMigrate || mayCreate ? options.path : existingDatabaseLocation(options.path), {
      readOnly: readOnlyNoMigrate,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
      timeout: options.busyTimeoutMs,
      readBigInts: false,
      returnArrays: false,
      allowBareNamedParameters: false,
      allowUnknownNamedParameters: false,
      defensive: true,
    });
    this.#nativeRows = createNativeRows(this.#database, (table, operation) => authorityWrite(this.#transactionConnection, table, operation));

    const admittedDataVersion = readIntPragma(this.#database, "data_version");
    try {
      if (options.path !== ":memory:") {
        const identity = fileStatus(options.path);
        if (this.#openedFileIdentity !== undefined && (identity.dev !== this.#openedFileIdentity.device || identity.ino !== this.#openedFileIdentity.inode)) throw new Error("profile-database-open-source-changed");
        this.#openedFileIdentity ??= Object.freeze({ device: identity.dev, inode: identity.ino });
      }
      const existingVersion = existed ? this.#admitExistingSchema() : undefined;
      if (existed) {
        const actual = ProfileDatabaseBindingSchema.parse(this.#database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get());
        if (canonicalJsonStringify(actual) !== canonicalJsonStringify(binding)) throw new Error("profile-database-binding-mismatch");
      }
      if (readOnlyNoMigrate) {
        this.#configureReadOnlyConnection();
      } else {
        if (!existed && purpose !== "stopped-restore-projection") this.#initializeSchema(existingVersion, options.migrationOwner);
        this.#configureConnection();
        if (options.checkpointOwner === "dashboard-navigation") this.holdCheckpointCustody();
        if (existed && purpose === "ordinary") this.#initializeSchema(existingVersion, options.migrationOwner);
      }
      this.#database.exec("BEGIN");
      if (readOnlyNoMigrate) {
        const expected = laneImage === "capture" ? undefined : laneImage?.digest;
        const observed = expected === undefined ? undefined : startupImageDigest(this.#database);
        if (observed?.state !== "observed" || observed.digest !== expected) this.#validateReadOnlyNoMigrateDatabase(existingVersion);
        else checkInspectionPragmas(this.#database, false);
        if (laneImage === "capture") {
          const inspected = startupImageDigest(this.#database);
          if (inspected.state === "observed") this.#historyLanes.readLaneImageDigest = inspected.digest;
        }
      } else this.#validateDatabase(existed && (purpose === "ordinary" || purpose === "stopped-startup-recovery"), admittedDataVersion);
      readAppSettings(this.#database);
      if (readIntPragma(this.#database, "user_version") >= CHANGE_LOG_SCHEMA_VERSION) this.#changePosition.reader ??= changeLogBaseline(this.#database);
      this.#database.exec("COMMIT");
      this.#credentialCommandIds = commandId => {
        if (purpose === "stopped-startup-recovery") return stoppedProfileOwnsCredentialCommand(this.#admission, "startup-recovery", commandId);
        if (purpose === "stopped-logout-settlement" || purpose === "stopped-layout-target") return stoppedProfileOwnsCredentialCommand(this.#admission, purpose === "stopped-layout-target" ? "layout" : "logout", commandId);
        if (credentials === undefined) throw new CredentialContextRequiredError();
        assertCredentialStoreOwner(credentials, this.#admission);
        return credentials.ownsCommandId(commandId);
      };
    } catch (error) {
      try { this.#database.close(); }
      catch (closeError) {
        throw retainAuthoritySourceClosure([error, closeError], { database: this.#database, admission: this.#admission });
      }
      if (error instanceof AuthoritySchemaVersionError || error instanceof AuthorityFormatUnsupportedError) throw error;
      throw new Error(`failed to open authority database ${options.path}: ${errorMessage(error)}`, { cause: error });
    }

    if (!readOnlyNoMigrate) {
      createRunSearchIndex(this.#database).installTracking();
    }
    if (readIntPragma(this.#database, "data_version") === admittedDataVersion) this.#readSnapshotState.validatedExternalDataVersion = admittedDataVersion;
    this.#repositoryConnection = {
      ...this.#rowAccess,
      admission: this.#admission,
      nativeOperations: bindNativeOperations(this.#database, (table, row, schema) => this.#nativeRows.parseNativeRow(table, row, schema)),
      now: () => this.#clock.now(),
      insertSimpleRecord: (table, input) => this.#nativeRows.insertSimpleRecord(table, input),
      withReadSnapshot: (read) => withReadSnapshot(this.#readSnapshotConnection, read),
      validateExternalQuerySources: () => { validateExternalQuerySources(this.#readSnapshotConnection); },
      readProjectedSettlement: (key, read) => readProjectionRecord(this.#readSnapshotConnection, this.#readSnapshotState.projectionRowReads?.settlements, key, read),
      readProjectedCommand: (key, read) => readProjectionRecord(this.#readSnapshotConnection, this.#readSnapshotState.projectionRowReads?.commands, key, read),
      readProjectedAudit: (key, read) => readProjectionRecord(this.#readSnapshotConnection, this.#readSnapshotState.projectionRowReads?.audits, key, read),
      projectedLifecycleRows: (key, index) => this.#lifecycleLookups.rows(key, index),
      readDelegationInvocations: (key, read) => this.#delegationReads.invocations(key, read),
      readDelegationGroup: (manifest) => this.#delegationReads.group(manifest),
      readDelegationWaitState: (run) => this.#delegationReads.waitState(run),
      delegationSnapshotMemo: () => this.#delegationReads.snapshotMemo(),
      delegation: this.#delegation,
      writeReads: this.#writeReads, writeRows: this.#writeRows, runRows: this.#runRows, claims: this.#claims,
      runQueries: {
        authorityGeneration: () => this.getMeta().authorityGeneration,
        historyOwned: () => this.#historyLanes.owner !== undefined,
        runSummaryWorkflows: () => this.#getRunSummaries().workflows(),
        assertOpen: () => { this.#assertOpen(); },
        rawChangeKey: () => rawChangeKey(this.#changePositionConnection),
        countTemporaryChanges: changes => { this.#readSnapshotState.temporaryProjectionChanges += changes; },
        afterDeleteStep: (runId, step) => this.#lifecycleHooks?.afterDeleteStep?.({ runId, step }),
        purgeRunLogs: runId => { publishLogAfterCommit(this.#transactionState, { kind: "purge-runs", runIds: [runId] }); },
      },
      exec: (sql) => { this.#database.exec(sql); },
      runtimeConfigGeneration: () => this.authority.runtimeConfig.get()?.generation,
      readProjectedAdmission: (generation, read) => readProjectionRecord(this.#readSnapshotConnection, this.#readSnapshotState.projectionRowReads?.admissions, generation, read),
      admissionHoldsIndexed: () => this.#transactionState.mode === "read" && this.#changePosition.reader !== undefined && this.#readSnapshotState.snapshotExternalDataVersion !== undefined
        && this.#readSnapshotState.validatedExternalDataVersion === this.#readSnapshotState.snapshotExternalDataVersion,
      updateRunRow: (run) => { this.#runRows.write(run, "update"); },
      readCommandRow: (commandId) => this.#nativeRows.readCommandRow(commandId),
      ownsCredentialCommandId: (commandId) => this.#credentialCommandIds(commandId),
      assertCommandIdentity: (record, parentCommandId) => { assertCommandIdentity(this.#repositoryConnection, record, parentCommandId); },
      afterAuthorityCommit: (publish) => this.afterAuthorityCommit(publish),
      repositories: () => this.authority,
      appendTimelineEvent: (event) => this.authority.timelineEvents.append(event),
      mintCeremonyToken: (lease) => mintDuoCeremonyLeaseToken(lease),
      retireCeremonyToken: (token) => retireDuoCeremonyLeaseToken(token),
    };
    this.authority = this.#buildAuthorityRepositories();
  }

  static open(
    admission: RuntimeAdmission,
    input: unknown,
    clock: Clock = systemClock,
    writeCommitHooks?: AuthorityWriteCommitHooks,
    terminalizationHooks?: AuthorityTerminalizationHooks,
    lifecycleHooks?: AuthorityLifecycleHooks,
    credentials?: CredentialStore,
    slowOperation?: SlowOperationHook,
  ): AuthorityDatabase {
    admission.assertProfileRuntime();
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    const database = new AuthorityDatabase(admission, options, clock, writeCommitHooks, terminalizationHooks, lifecycleHooks, credentials, "ordinary", slowOperation);
    if (options.openMode !== "read-write") return database;
    try {
      database.resumeRunDeletionFiles();
      database.#optimizeOnClose = options.path !== ":memory:";
      return database;
    } catch (error) {
      database.#takeStartupOwner();
      try { database.close(); }
      catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
      throw error;
    }
  }

  static openReadLaneNative(admission: RuntimeAdmission, path: string, busyTimeoutMs: number, withHistory: boolean): AuthorityDatabase {
    admission.assertProfileRuntime();
    return new AuthorityDatabase(admission, { path, busyTimeoutMs, migrationOwner: "dashboard-read-lane",
      openMode: "dashboard-read-worker-read-only-no-migrate" }, systemClock,
      undefined, undefined, undefined, undefined, "ordinary", undefined, withHistory ? "capture" : undefined);
  }

  static readIncompleteOnboardingInventory(admission: RuntimeAdmission) { return readIncompleteOnboardingInventory(admission); }

  static readProfileMaintenanceInventory(admission: RuntimeAdmission) { return readProfileMaintenanceInventory(admission); }

  static readProfileRestoreBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation) {
    return readProfileRestoreBrowserInventory(admission, processLockRoot, restore);
  }

  static readRestoreCandidateInventory(owner: RuntimeAdmission, copy: RuntimeAdmission, path: string, operation: OfflineMaintenanceOperation) {
    return readRestoreCandidateInventory(owner, copy, path, operation);
  }

  static readStoppedBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, clock: Clock) {
    return readStoppedBrowserInventory(admission, processLockRoot, clock);
  }

  static async readFlatQueuedRunCancellation(path: string) { return readFlatQueuedRunCancellation(path); }

  static async cancelQueuedRunsNative6(browserClosure: ProfileBrowserClosure, lease: InstallationLease, restore: OfflineMaintenanceOperation, expectedDigest: string, clock: Clock) {
    return cancelQueuedRunsNative6({ browserClosure, lease, restore, expectedDigest, clock });
  }

  static readFlatArchiveInventory(path: string, restore: OfflineMaintenanceOperation) { return readFlatArchiveInventory(path, restore); }

  static openStoppedStartupRecovery(admission: RuntimeAdmission, clock: Clock, slowOperation?: SlowOperationHook): AuthorityDatabase {
    admission.profiles.assertStoppedStartupRecoveryDatabase(join(admission.stateRoot, "state.db"));
    return new AuthorityDatabase(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 250,
      migrationOwner: "startup-crash-recovery" }, clock, undefined, undefined, undefined, undefined, "stopped-startup-recovery", slowOperation);
  }

  static openFixedLayoutSource(machine: RuntimeAdmission, admission: RuntimeAdmission, clock: Clock, slowOperation?: SlowOperationHook): AuthorityDatabase {
    admission.assertReadyStoppedProfileLayoutOwner(machine);
    return new AuthorityDatabase(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 250,
      migrationOwner: "fixed-layout-source", openMode: "storage-doctor-read-only-no-migrate" }, clock,
      undefined, undefined, undefined, undefined, "stopped-layout-source", slowOperation);
  }

  static publishFixedLayoutActivation(admission: RuntimeAdmission) {
    return publishFixedLayoutActivation(admission, (path, clock) => {
      const resource = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250, migrationOwner: "fixed-layout-target" }, clock,
        undefined, undefined, undefined, undefined, "stopped-layout-target");
      return {
        resource, close: () => resource.close(), classify: (intent, backupPath) => resource.classifyFixedLayoutActivation(intent, backupPath),
        readApp: () => fixedLayoutAppSettings(resource.#database), withPublication: work => resource.withAuthorityTransaction(work),
      };
    });
  }

  static openStoppedRestoreProjection(admission: RuntimeAdmission, input: unknown, clock: Clock = systemClock, slowOperation?: SlowOperationHook): AuthorityDatabase {
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    admission.assertStoppedRestoreProjection(options.path);
    if (options.openMode !== "read-write") throw new Error("profile-restore-projection-mode-refused");
    const inspection = withDirectReaderAdmission(admission, () => inspectExistingDatabaseReadOnly(options.path, options.busyTimeoutMs));
    if (inspection.schemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) throw new Error("profile-restore-projection-schema-refused");
    admission.assertStoppedRestoreProjection(options.path);
    return new AuthorityDatabase(admission, options, clock, undefined, undefined, undefined, undefined, "stopped-restore-projection", slowOperation);
  }

  static openStoppedSpanRootRepair(admission: RuntimeAdmission, input: unknown, operation: OfflineMaintenanceOperation, clock: Clock = systemClock): AuthorityDatabase {
    admission.assertStoppedProfile(operation);
    const options = AuthorityDatabaseOptionsSchema.parse(input);
    if (options.path !== join(admission.stateRoot, "state.db") || options.openMode !== "read-write") throw new Error("profile-span-root-repair-path-refused");
    return new AuthorityDatabase(admission, options, clock, undefined, undefined, undefined, undefined, "stopped-span-root-repair");
  }

  static initializeProfile(admission: RuntimeAdmission, clock: Clock = systemClock): void {
    admission.checks.assertProfileInitialization();
    const path = join(admission.stateRoot, "state.db");
    if (existsSync(path)) throw new Error("profile-database-initialization-already-exists");
    const database = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-initialization" }, clock, undefined, undefined, undefined, undefined, "profile-initialization");
    database.close();
    initializeLogDatabases(path, admission.stateRoot);
  }
  static withProfileOnboardingTimeline(admission: RuntimeAdmission, clock: Clock, write: (repository: TimelineRepository) => void): void {
    admission.checks.assertProfileInitialization();
    const path = join(admission.stateRoot, "state.db");
    const database = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-onboarding-debug" }, clock, undefined, undefined, undefined, undefined, "profile-onboarding-debug");
    const mutations: LogMutation[] = [];
    try { database.bindLogPublisher(mutation => { mutations.push(mutation); }); write(database.authority.timelineEvents); } finally { database.close(); }
    applyStoppedLogAppends(path, admission.stateRoot, mutations);
  }

  static sourceDatabaseIdentity(source: AuthorityBackupExpectedSource): string {
    return authoritySourceDatabaseIdentity(source);
  }

  static inspectExistingReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250, workbookPayloads = true): AuthorityCopyInspection {
    return inspectExistingReadOnly(admission, path, busyTimeoutMs, workbookPayloads);
  }

  static classifyStartupFailure(machine: RuntimeAdmission, profileId: string): StartupFailureClassification {
    return classifyStartupFailure(machine, profileId);
  }

  static repairMissingRunSearchProjection(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock): void {
    repairMissingRunSearchProjection(admission, operation, clock);
  }

  static inspectRegisteredPersonAtStartup(machine: RuntimeAdmission, profileId: string) {
    return inspectRegisteredPersonAtStartup(machine, profileId, () => checkpointsFor(machine));
  }

  static async prepareStartupLogoutConversion(admission: RuntimeAdmission, operation: LogoutOperation): Promise<StartupLogoutConversion | undefined> {
    return prepareStartupLogoutConversion(admission, operation, (...args) => AuthorityDatabase.convertStartupUpgradeLogout(...args));
  }

  static consumeStartupLogoutConversion(conversion: StartupLogoutConversion, lease: InstallationLease) {
    return consumeStartupLogoutConversion(conversion, lease, (...args) => AuthorityDatabase.convertStartupUpgradeLogout(...args));
  }

  static convertStartupUpgradeLogout(admission: RuntimeAdmission, operation: LogoutOperation, verifyBackup: (admission: RuntimeAdmission, path: string) => VerifiedBackup): LogoutOperation | undefined {
    return convertStartupUpgradeLogout(admission, operation, verifyBackup, (path, clock) => {
      const resource = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250,
        migrationOwner: "startup-layout-continuation", openMode: "storage-doctor-read-only-no-migrate" }, clock,
        undefined, undefined, undefined, undefined, "stopped-layout-source");
      return {
        resource, close: () => resource.close(), classify: (plan, backupPath) => resource.classifyFixedLayoutActivation(plan, backupPath, true),
        fingerprint: () => inspectNativeAuthority(resource.#database).authorityContentFingerprint,
      };
    });
  }

  static inspectEvidenceSchemaUpgrade(admission: RuntimeAdmission, descriptors: readonly AnyWorkflowDescriptor[]) {
    return inspectEvidenceSchemaUpgrade(admission, descriptors);
  }

  static convertEvidenceSchemas(admission: RuntimeAdmission, descriptors: readonly AnyWorkflowDescriptor[], processLockRoot: string,
    clock: Clock, expectedFingerprint: string, backup: VerifiedBackup, verifyBackup: (admission: RuntimeAdmission, path: string) => VerifiedBackup): void {
    convertEvidenceSchemas({ admission, descriptors, processLockRoot, clock, expectedFingerprint, backup, verifyBackup,
      inspect: (...args) => AuthorityDatabase.inspectEvidenceSchemaUpgrade(...args) });
  }

  evidenceSchemaHash(owner: EvidenceSchemaOwner, source: unknown, sourceSchemaHash: string, currentSchemaHash: string): string {
    this.#assertOpen();
    if (sourceSchemaHash === currentSchemaHash) return sourceSchemaHash;
    return withReadSnapshot(this.#readSnapshotConnection, () => readEvidenceSchemaHash(this.#database, this.#admission, { owner, source, sourceSchemaHash, currentSchemaHash }));
  }

  static inspectStoppedUpgrade(admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock,
    snapshotLifetime: "operation" | "reader" = "operation") {
    return inspectStoppedUpgrade({ admission, path, processLockRoot, clock, snapshotLifetime });
  }

  static upgradeStopped(admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock, expectedFingerprint?: string, backup?: VerifiedBackup, verifyBackup?: (admission: RuntimeAdmission, manifestPath: string) => VerifiedBackup) {
    return upgradeStopped({ admission, path, processLockRoot, clock, expectedFingerprint, backup, verifyBackup },
      (...args) => AuthorityDatabase.inspectStoppedUpgrade(...args));
  }

  static compactStopped(admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock,
    expected: Readonly<{ authorityGeneration: number; authorityContentFingerprint: string }>): "compacted" | "failed" | undefined {
    return compactStopped({ admission, path, processLockRoot, clock, expected }, (...args) => AuthorityDatabase.inspectStoppedUpgrade(...args));
  }

  readUpgradePhases() { return this.withAuthorityReadSnapshot(() => readUpgradePhases(this.#database)); }

  static inspectAuthorityReadIdentityReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250): AuthorityReadIdentitySnapshot {
    return inspectAuthorityIdentityReadOnly(admission, path, busyTimeoutMs);
  }

  static inspectSpanRunAuthorityReadOnly(admission: RuntimeAdmission, path: string, roots: readonly SpanAuthorityRunRoot[], busyTimeoutMs = 250): SpanAuthorityReadSnapshot {
    return inspectSpanRunsReadOnly(admission, path, roots, busyTimeoutMs);
  }

  static inspectTimelinePageReadOnly(admission: RuntimeAdmission, path: string, input: unknown, pageCount = 1) {
    return inspectTimelinePageReadOnly(admission, path, input, pageCount);
  }

  static inspectTimelineReadOnly(admission: RuntimeAdmission, path: string, visit: (record: TimelineEventRecord, earlier: EarlierRunEvents) => void,
    busyTimeoutMs = 250, includeRecoveryEvidence = false) {
    return inspectTimelineReadOnly({ admission, path, visit, busyTimeoutMs, includeRecoveryEvidence });
  }

  static inspectPreservedRecoveryEvidenceReadOnly(admission: RuntimeAdmission, path: string, busyTimeoutMs = 250) {
    return inspectPreservedRecoveryEvidenceReadOnly(admission, path, busyTimeoutMs);
  }

  getSourceDatabaseIdentity(): string {
    this.#assertOpen();
    return AuthorityDatabase.sourceDatabaseIdentity(this.#admission.authorityBackupExpectedSource());
  }

  serializeCommittedImage(): { readonly identity: DirectoryIdentity; readonly image: Uint8Array } | undefined {
    this.#assertOpen();
    if (this.#database.isTransaction) throw new Error("authority-image-inside-transaction");
    if (this.#openedFileIdentity === undefined) return undefined;
    this.#database.exec("PRAGMA shrink_memory");
    return Object.freeze({ identity: this.#openedFileIdentity, image: this.#database.serialize() });
  }

  async onlineBackupTo(destinationPath: string): Promise<number> {
    this.#assertOpen();
    assertMaintenanceCustodyAvailable("backup");
    const destination = z.string().min(1).parse(destinationPath);
    return sqliteBackup(this.#database, destination, { rate: 100 });
  }

  assertPendingLogoutCompletion(admission: RuntimeAdmission, operation: LogoutOperation): void {
    assertPendingLogoutCompletion(this.#logoutCustody.completion, this.#closed, admission, operation);
  }

  assertPendingLogoutPublication(admission: RuntimeAdmission, input: LogoutOperation): void {
    assertPendingLogoutPublication(this.#logoutCustody.publication, admission, input);
  }

  static #openLogoutInspection(admission: RuntimeAdmission, path: string, clock: Clock) {
    const database = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-logout-inspection", openMode: "storage-doctor-read-only-no-migrate" }, clock,
      undefined, undefined, undefined, undefined, "stopped-logout-inspection");
    return { database, custody: database.#logoutCustody,
      inspect: () => inspectNativeAuthority(database.#database, CURRENT_AUTHORITY_SCHEMA_VERSION) };
  }

  static #openLogoutSettlement(admission: RuntimeAdmission, path: string, clock: Clock) {
    const database = new AuthorityDatabase(admission, { path, busyTimeoutMs: 250, migrationOwner: "profile-logout-settlement", openMode: "read-write" }, clock,
      undefined, undefined, undefined, undefined, "stopped-logout-settlement");
    return { database, custody: database.#logoutCustody };
  }

  static async resumePendingLogout(machine: RuntimeAdmission, input: LogoutOperation, services: PendingLogoutServices, clock: Clock = systemClock): Promise<LogoutContext> {
    return resumePendingLogout({ machine, input, services }, clock, (...args) => AuthorityDatabase.#openLogoutInspection(...args));
  }

  async settlePendingLogout(machine: RuntimeAdmission, input: LogoutOperation, services: PendingLogoutServices): Promise<LogoutContext> {
    return settlePendingLogout({
      admission: this.#admission, clock: this.#clock, custody: this.#logoutCustody, database: this,
      fileIdentity: this.#openedFileIdentity, path: this.#path,
      inspectOpen: () => {
        if (this.#closed || !this.#database.isOpen) throw new Error("profile-logout-native-source-unavailable");
        return inspectNativeAuthority(this.#database, CURRENT_AUTHORITY_SCHEMA_VERSION);
      },
      openInspection: (...args) => AuthorityDatabase.#openLogoutInspection(...args),
      openSettlement: (...args) => AuthorityDatabase.#openLogoutSettlement(...args),
      readInventory: admission => AuthorityDatabase.readProfileMaintenanceInventory(admission),
    }, { machine, input, services });
  }

  readonly #historyLaneConnection: HistoryLaneConnection = {
    state: this.#historyLanes,
    database: this,
    admission: () => this.#admission,
    path: () => this.#path,
    fileIdentity: () => this.#openedFileIdentity,
    openMode: () => this.#openMode,
    assertOpen: () => this.#assertOpen(),
    openReader: mode => {
      const owner = this.#admission;
      const base = { path: this.#path, busyTimeoutMs: this.#busyTimeoutMs };
      const digest = this.#historyLanes.readLaneImageDigest;
      const reader = mode === "dashboard-history"
        ? new AuthorityDatabase(owner, { ...base, migrationOwner: "isolated-dashboard-history", openMode: "storage-doctor-read-only-no-migrate" }, this.#clock)
        : new AuthorityDatabase(owner, { ...base, migrationOwner: "dashboard-read-lane-history", openMode: "dashboard-read-worker-read-only-no-migrate" }, this.#clock,
          undefined, undefined, undefined, undefined, "ordinary", undefined, digest === undefined ? undefined : { digest });
      return { database: reader, state: reader.#historyLanes, exec: sql => reader.#database.exec(sql),
        attach: (path, mode) => attachHistoryArchive(reader.#database, path, owner.profileBinding, mode) };
    },
    exec: sql => this.#database.exec(sql),
    prepare: sql => this.#database.prepare(sql),
    nativeOpen: () => this.#database.isOpen,
    writableWal: () => readIntPragma(this.#database, "query_only") === 0 && readTextPragma(this.#database, "journal_mode") === "wal",
    createTimelineQuery: () => createDashboardSnapshotQuery(this.#database, this.#admission.profileBinding, read => withOwnReadSnapshot(this.#readSnapshotConnection, () => {
      validateExternalQuerySources(this.#readSnapshotConnection, "original");
      return read();
    })),
  };

  dashboardHistory(): AuthorityDatabase { return dashboardHistory(this.#historyLaneConnection); }

  readLaneHistory(archive: ReadLaneArchive | undefined): AuthorityDatabase { return readLaneHistory(this.#historyLaneConnection, archive); }

  createReadLaneTimelineQuery(): ReturnType<typeof createDashboardSnapshotQuery> {
    return createReadLaneTimelineQuery(this.#historyLaneConnection);
  }

  readChangeInterval(since: number, tables: readonly AuthorityTableName[], ignoreSettingsCommands = false): Readonly<{ through: number; clear: boolean }> {
    return readChangeInterval(this.#changePositionConnection, since, tables, ignoreSettingsCommands);
  }

  holdCheckpointCustody(): () => void { return holdCheckpointCustody(this.#historyLaneConnection); }

  autoCheckpointPages(): number { return autoCheckpointPages(this.#historyLaneConnection); }

  hasOpenTransaction(): boolean {
    return this.#database.isOpen && this.#database.isTransaction;
  }

  timelineCursorOffset(): number { return timelineCursorOffset(this.#historyLaneConnection); }

  assertOpenedByExclusive(admission: RuntimeAdmission): void {
    assertOpenedByExclusive(this.#historyLaneConnection, admission);
  }

  browserWorkerOwner(admission: RuntimeAdmission, workerId: string, stoppedProcess?: ChildProcess) {
    return browserWorkerOwner(this.#profileCustodyConnection, admission, workerId, stoppedProcess);
  }

  capturePendingLogoutSource() {
    this.#assertOpen();
    return capturePendingLogoutSource(this.#admission, this.#path, this.#openedFileIdentity);
  }

  #failNativeClosure(errors: readonly unknown[]): never {
    const failure = retainAuthoritySourceClosure(errors, { database: this.#database, admission: this.#admission });
    this.#admission.retainSourceClosure(failure);
    if (isWorkerExecutionLost(errors[0])) throw errors[0];
    throw failure;
  }

  #takeStartupOwner() {
    const owner = this.#startupOwner;
    this.#startupOwner = undefined;
    return owner;
  }

  retainDashboardReadSource(admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>): () => void {
    return retainDashboardReadSource(this.#historyLaneConnection, admission, identity);
  }

  close(): void {
    if (this.#closed) return;
    this.#historyLanes.reader?.close();
    if (this.#historyLanes.readSources.size > 0) throw new Error("dashboard-background-reader-open");
    if (this.#transactionState.depth !== 0) throw new Error("cannot close authority database during a transaction");
    let plannerFailure: { error: unknown } | undefined;
    optimizeOnClose: if (this.#optimizeOnClose && !this.#database.isTransaction) {
      let admitted: boolean;
      try {
        this.#admitMutation();
        const file = fileStatus(this.#path, true);
        admitted = file !== undefined && this.#openedFileIdentity !== undefined
          && sameDirectory(this.#openedFileIdentity, { device: file.dev, inode: file.ino });
      } catch { break optimizeOnClose; }
      if (admitted) {
        try { optimizeAuthorityPlanner(this.#database); }
        catch (error) {
          if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) plannerFailure = { error };
        }
      }
    }
    const owner = this.#takeStartupOwner();
    let checkpoint: StartupCheckpoint | undefined;
    prepareCheckpoint: if (owner !== undefined) {
      try {
        const db = this.#database;
        if (!db.isTransaction) {
          db.exec("PRAGMA busy_timeout=0; BEGIN");
          const cookie = readIntPragma(db, "schema_version");
          const observation = readStartupFile(this.#path, owner.file.wal === null ? AUTHORITY_WAL_SIZE_LIMIT_BYTES : undefined);
          const file = observation.state === "observed" ? observation.file : undefined;
          let candidate: StartupCheckpoint | undefined;
          if (file !== undefined && file.identity === owner.file.identity && file.main === owner.file.main && cookie === owner.position.schemaCookie
            && readIntPragma(db, "data_version") === owner.dataVersion) {
            const image = startupImageDigest(db);
            const digest = image.state === "observed" ? image.digest : undefined;
            if (digest === owner.digest && file.wal === owner.file.wal) candidate = { file, digest, inspection: owner.inspection };
            else if (digest !== undefined && owner.file.wal === null && file.wal !== null
              && this.#changePosition.reader !== undefined && this.#changePosition.reader.failed === undefined && this.#changePosition.reader.cursor === changeLogHighWater(db)
              && this.#changePosition.reader.cursor > owner.position.cursor) {
              candidate = { file, digest, pending: owner.position };
            }
          }
          db.exec("ROLLBACK");
          checkpoint = candidate;
        }
      } catch { break prepareCheckpoint; }
    }
    try { this.#database.close(); }
    catch (error) { this.#failNativeClosure(plannerFailure === undefined ? [error] : [plannerFailure.error, error]); }
    this.#closed = true;
    this.#nativeRows.clear();
    this.#runSummaryConnection.state.summaries = undefined;
    if (owner !== undefined && checkpoint !== undefined) {
      const observation = readStartupFile(this.#path);
      const file = observation.state === "observed" ? observation.file : undefined;
      if (file !== undefined && file.identity === checkpoint.file.identity &&
        ((file.main === checkpoint.file.main && file.wal === checkpoint.file.wal) || (file.wal === null && file.main === checkpoint.digest))) {
        owner.checkpoints.set(this.#path, { ...checkpoint, file });
      }
    }
    if (plannerFailure !== undefined) throw plannerFailure.error;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  getMeta(): z.infer<typeof AuthorityMetaSchema> { return getMeta(this.#changePositionConnection); }

  changeKey(): Readonly<{ authorityGeneration: number; dataVersion: number; totalChanges: number }> {
    return changeKey(this.#changePositionConnection);
  }

  capturedChangeKey(): Readonly<{ changeLogSeq: number; schemaCookie: number }> {
    return capturedChangeKey(this.#changePositionConnection);
  }

  pollCapturedChangeKey(): ReturnType<AuthorityDatabase["capturedChangeKey"]> {
    return pollCapturedChangeKey(this.#changePositionConnection);
  }

  trackAuthorityTables(tables: readonly AuthorityTableName[], mode: "validated" | "poll-hint" = "validated"): () => number | undefined {
    return trackAuthorityTables(this.#changePositionConnection, tables, mode);
  }

  trackAuthorityRuns(tables: readonly AuthorityTableName[]): () => ((id: string) => number) | undefined {
    return trackAuthorityRuns(this.#changePositionConnection, tables);
  }

  checkQueueDaySources(day: string, previous?: number | QueueDayObservation) {
    return checkQueueDaySources(this.#queueReadConnection, day, previous);
  }

  readApplicationActivity(runScope: "non-terminal-runs"): RunRecord[];
  readApplicationActivity(runScope?: "all" | "non-terminal"): ApplicationActivity;
  readApplicationActivity(runScope: "all" | "non-terminal" | "non-terminal-runs" = "all") {
    return readApplicationActivity(this.#activityReadConnection, runScope);
  }

  readonly #profileCustodyConnection: ProfileCustodyConnection = {
    ownsAdmission: admission => this.#admission === admission,
    nowMs: () => this.#clock.now().getTime(),
    prepare: sql => this.#database.prepare(sql),
    assertOpen: () => this.#assertOpen(),
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    authorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
    readActivity: () => this.readApplicationActivity(),
    failedReadBackAttempts: activity => failedReadBackWriteAttempts(this.#activityReadConnection, activity),
    authorityGeneration: () => this.getMeta().authorityGeneration,
    readUpgrades: () => readAuthorityUpgradeRecords(this.#database),
    listSlots: () => this.authority.workerSlots.list(),
    readSlot: id => this.authority.workerSlots.get(id),
    readManagedReferences: () => this.readManagedArtifactReferences(),
    readArtifactReferences: candidate => readManagedArtifactReferencesFromDatabase(this.#database, this.#admission.artifactRoot, candidate),
    parseConfigSnapshot: row => this.#nativeRows.parseNativeRow("settings_snapshots", row, ConfigSnapshotRecordSchema),
    parseDuoLease: row => this.#nativeRows.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema),
    readRun: id => this.authority.runs.get(id),
    readResult: id => this.authority.runResults.get(id),
  };

  readProfileResourceCustody() { return readProfileResourceCustody(this.#profileCustodyConnection); }

  readManagedArtifactReferences(candidate?: ArtifactRef): readonly ArtifactRef[] {
    return readManagedArtifactReferences(this.#profileCustodyConnection, candidate);
  }

  static reclaimStoppedDiagnostics(admission: RuntimeAdmission, path: string, processLockRoot: string, clock: Clock,
    operation: OfflineMaintenanceOperation): number {
    return reclaimStoppedDiagnostics({ admission, path, processLockRoot, clock, operation });
  }

  sweepOrdinaryDiagnostics(now: string): Readonly<{ purged: readonly string[]; retainedBytes: number }> {
    return sweepOrdinaryDiagnostics({
      admission: this.#admission,
      prepare: sql => this.#database.prepare(sql),
      readRun: id => this.authority.runs.get(id),
      listWriteIntents: runId => this.authority.writeIntents.listByRun(runId),
      readManagedReferences: ref => this.readManagedArtifactReferences(ref),
      readBundle: bundleId => this.#nativeRows.readRecord("diagnostic_snapshots", bundleId, DiagnosticBundleSchema),
      parseBundle: row => this.#nativeRows.parseNativeRow("diagnostic_snapshots", row, DiagnosticBundleSchema),
      write: work => authorityWrite(this.#transactionConnection, "diagnostic_snapshots", work),
    }, now);
  }

  private classifyFixedLayoutActivation(intent: FixedLayoutActivation, verifiedBackupPath: string, startup = false): "prestate" | "committed" {
    this.#assertOpen();
    return classifyFixedLayoutActivation({
      admission: this.#admission, database: this.#database, path: this.#path, readSnapshot: work => withReadSnapshot(this.#readSnapshotConnection, work),
      readCommand: id => this.#nativeRows.readRecord("commands", id, CommandRequestSchema),
      readCommandAudit: id => this.#nativeRows.readRecord("command_audits", id, CommandAuditRecordSchema),
    }, intent, verifiedBackupPath, startup);
  }

  inspectSchema(): z.infer<typeof AuthoritySchemaInspectionSchema> { return inspectSchema(this.#runSummaryConnection); }

  listQueueItemAttempts(day: string, input: unknown): readonly RunRecord[] {
    return listQueueItemAttempts(this.#queueReadConnection, day, input);
  }

  readQueueDayCounts(fromDay: string, toDay: string) { return readQueueDayCounts(this.#queueReadConnection, fromDay, toDay); }

  listItemAttemptHistorySources(input: unknown) { return listItemAttemptHistorySources(this.#queueReadConnection, input); }

  #getRunSummaries() { return getRunSummaries(this.#runSummaryConnection); }

  summaryWorkflows() { return summaryWorkflows(this.#runSummaryConnection); }

  queryRunSummaries(query: Parameters<ReturnType<typeof createRunSummaries>["query"]>[1]) {
    return queryRunSummaries(this.#runSummaryConnection, query);
  }

  readFailurePatternPage(through: string, after?: Parameters<typeof readNativeFailurePatternPage>[3]) {
    return readFailurePatternPage(this.#activityReadConnection, through, after);
  }

  activityRunWorkflows() { return activityRunWorkflows(this.#activityReadConnection); }

  readActivityRuns(from: string, to: string, page?: ActivityPage) {
    return readActivityRuns(this.#activityReadConnection, from, to, page);
  }

  readActivityEvidence(input: ActivityEvidenceSelection, paged = false) {
    return readActivityEvidence(this.#activityReadConnection, input, paged);
  }

  runSummaryReadPosition() { return runSummaryReadPosition(this.#runSummaryConnection); }

  queryRunCalendar(query: Parameters<ReturnType<typeof createRunSummaries>["calendar"]>[1]) {
    return queryRunCalendar(this.#runSummaryConnection, query);
  }

  withDashboardQueueRead<Result>(read: () => Result): Result {
    return withDashboardQueueRead(this.#queueReadConnection, read);
  }

  readRunSummaries() { return readRunSummaries(this.#runSummaryConnection); }

  registerRunSearchDeclarations(input: unknown): void { registerRunSearchDeclarations(this.#runSummaryConnection, input); }

  rebuildRunSearchIndex(input: unknown) { return rebuildRunSearchIndex(this.#runSummaryConnection, input); }

  withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result {
    return withTransaction(this.#transactionConnection, "authority", () => work(this.authority));
  }

  afterAuthorityCommit(publish: () => void): void { afterAuthorityCommit(this.#transactionState, publish); }

  bindLogPublisher(publish: (mutation: LogMutation) => void, debugAppends?: "writer-thread"): () => void {
    return bindLogPublisher(this.#transactionConnection, publish, debugAppends);
  }

  canonicalPerson(runId: string) { return canonicalPerson(this.#profileCustodyConnection, runId); }

  assistantStartedRunIds(): ReadonlySet<string> { return assistantStartedRunIds(this.#profileCustodyConnection); }

  heldDuoLeases(workerId: string) { return heldDuoLeases(this.#profileCustodyConnection, workerId); }

  nextDuoLeaseExpiry(nowMs: number): number { return nextDuoLeaseExpiry(this.#profileCustodyConnection, nowMs); }

  withAuthorityReadSnapshot<Result>(read: () => Result): Result {
    return withReadSnapshot(this.#readSnapshotConnection, read);
  }

  readonly #executionProofConnection: ExecutionProofConnection = {
    holdDelegationSnapshot: () => this.#delegationReads.holdSnapshot(),
    assertProfileRuntime: () => this.#admission.assertProfileRuntime(),
    readRun: runId => this.#runRows.read(runId),
    readSlot: id => this.authority.workerSlots.get(id),
    authenticateHome: (run, workflow) => authenticateDescendantHome(this.authority, run, workflow),
    edgeForChild: (parentId, childId) => delegationEdgeForChild(this.authority, parentId, childId),
    readParent: id => this.authority.runs.get(id),
  };
  readonly #terminalResultWriter: TerminalResultWriter = {
    prepare: sql => this.#database.prepare(sql),
    write: (table, work) => authorityWrite(this.#transactionConnection, table, work),
  };
  readonly #terminalResultProof = { validateContinuation: (envelope: RunRecord["envelope"]) => validateRunContinuation(this.authority, envelope) };
  readonly #storedTerminalDependencyConnection: StoredTerminalDependencyConnection = {
    prepare: sql => this.#database.prepare(sql),
    continuation: envelope => AuthenticatedRunContinuation.authenticate(this.authority, envelope),
    currentManifests: (runId, version) => currentDelegationManifests(this.authority, runId, version),
    findInvocation: manifestId => this.authority.lifecycleJournal.findDelegationInvocation(manifestId),
    readDelegationEvidence: (commandId, visited, cited) => readDelegationInvocationEvidence(this.authority, commandId, visited, cited),
    assertResultMatchesRun: (result, run) => assertResultMatchesRun(this.#terminalResultProof, result, run),
    assertEvidenceOwner: result => assertTerminalEvidenceOwner(this.#database, result),
    parseCheckpoint: row => this.#nativeRows.parseNativeRow("run_checkpoints", row, RunCheckpointRecordSchema),
    readCheckpoint: key => this.#nativeRows.readRecord("run_checkpoints", key, RunCheckpointRecordSchema),
    readGate: (envelope, nodeId) => readContinuationGate(this.authority, envelope, nodeId),
  };
  readonly #crashRecoveryConnection: CrashRecoveryConnection = {
    prepare: sql => this.#database.prepare(sql),
    readRun: runId => this.#runRows.read(runId),
    writeRun: run => this.#runRows.write(run, "update"),
    authenticatePristineRetry: run => { authenticateFinishedEmergencyContactFilingRetry(this.authority, run); },
    transaction: work => this.withAuthorityTransaction(repositories => work({
      listIntents: runId => repositories.writeIntents.listByRun(runId),
      authenticateRetry: run => { authenticateFinishedEmergencyContactFilingRetry(repositories, run); },
      writeRunIds: envelope => AuthenticatedRunContinuation.authenticate(repositories, envelope).writeRunIds(),
      exclusiveLeases: repositories.exclusiveSessionLeases,
    })),
    parseDuo: row => this.#nativeRows.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema),
    writeDuo: lease => writeDuoCeremonyLease(this.#repositoryConnection, lease, "update"),
    assertAuthorizationMatchesRun: assertTerminalAuthorizationMatchesRun,
    assertAuthorizationConsequence: (authorization, run) => assertTerminalAuthorizationConsequence(this.#terminalResultWriter, authorization, run),
    insertFailure: failure => insertFailure(this.#terminalResultWriter, failure),
    insertRunResult: (result, run) => insertRunResult(this.#terminalResultWriter, result, run),
    afterFailureStorageStep: step => { this.#terminalizationHooks?.afterFailureStorageStep?.(step); },
  };
  readonly #terminalizationConnection: TerminalizationConnection = {
    transaction: work => this.withAuthorityTransaction(repositories => work({
      listWriteIntents: runId => repositories.writeIntents.listByRun(runId),
      parkRecheck: input => repositories.writeIntents.parkRecheck(input),
      getWriteAttempt: id => repositories.writeAttempts.get(id),
      getCommand: id => repositories.commands.get(id),
      getAudit: id => repositories.commandAudits.get(id),
      getLifecycleCommand: id => repositories.lifecycleJournal.getCommand(id),
    })),
    readRun: runId => this.#runRows.read(runId),
    writeRun: run => this.#runRows.write(run, "update"),
    readFailure: id => this.#nativeRows.readRecord("run_failures", id, FailureRecordSchema),
    readResult: id => this.authority.runResults.get(id),
    readLifecycleAudit: id => this.#nativeRows.readRecord("command_audits", id, RunLifecycleCommandAuditRecordSchema),
    assertAuthorizationMatchesRun: assertTerminalAuthorizationMatchesRun,
    assertAuthorizationConsequence: (authorization, run) => assertTerminalAuthorizationConsequence(this.#terminalResultWriter, authorization, run),
    assertFailureMatchesRun,
    assertFailureWasCurrentExecution,
    assertTerminalClaim: (run, version, claim) => assertTerminalClaim(this.#executionProofConnection, run, version, claim),
    assertResultMatchesRun: (result, run) => assertResultMatchesRun(this.#terminalResultProof, result, run),
    assertStoredTerminalDependencies: (result, run) => assertStoredTerminalDependencies(this.#storedTerminalDependencyConnection, result, run),
    insertFailure: failure => insertFailure(this.#terminalResultWriter, failure),
    insertRunResult: (result, run) => insertRunResult(this.#terminalResultWriter, result, run),
    assertTerminalEvidenceOwner: result => assertTerminalEvidenceOwner(this.#database, result),
    afterFailureStorageStep: step => { this.#terminalizationHooks?.afterFailureStorageStep?.(step); },
    afterSuccessStorageStep: step => { this.#terminalizationHooks?.afterSuccessStorageStep?.(step); },
  };

  assertPristineQueuedRun(runId: string, expectedVersion: number): void {
    assertPristineQueuedRun(this.#crashRecoveryConnection, runId, expectedVersion);
  }

  settleInterruptedWorker(lock: RuntimeLifetimeLock, workerId: string, now: string) {
    return settleInterruptedWorker(this.#crashRecoveryConnection, lock, workerId, now);
  }

  releaseHeldSessionLeases(lock: RuntimeLifetimeLock, now: string) {
    return releaseHeldSessionLeases(this.#crashRecoveryConnection, lock, now);
  }

  recoverCrashedRun(input: unknown, lock: RuntimeLifetimeLock): RunRecord {
    return recoverCrashedRun(this.#crashRecoveryConnection, input, lock);
  }

  terminalizeFailure(descriptor: AnyWorkflowDescriptor, input: unknown): FailureTerminalizationReport {
    return terminalizeFailure(this.#terminalizationConnection, descriptor, input);
  }

  settleLifecycleTerminalEvidence(commandId: string): void {
    settleLifecycleTerminalEvidence(this.#terminalizationConnection, commandId);
  }

  terminalizeSuccess(input: unknown, factoryAuthorization?: object): SuccessTerminalizationReport {
    return terminalizeSuccess(this.#terminalizationConnection, input, factoryAuthorization);
  }

  readonly #runDeletionFileConnection: RunDeletionFileConnection = {
    prepare: sql => this.#database.prepare(sql),
    admission: () => this.#admission,
    transactionDepth: () => this.#transactionState.depth,
    validateRecordSchemas: () => validateAuthorityRecordSchemas(this.#database),
    artifactValues: (table, row) => deletionArtifactValues(this.#database, table, row),
    afterFileRemoved: event => { this.#lifecycleHooks?.afterDeletionFileRemoved?.(event); },
    write: work => authorityWrite(this.#transactionConnection, "deleted_runs", work),
  };

  resumeRunDeletionFiles(): number { return resumeRunDeletionFiles(this.#runDeletionFileConnection); }

  settleRunDeletionFiles(input: unknown): "complete" {
    return settleRunDeletionFiles(this.#runDeletionFileConnection, input);
  }

  readonly #writeConfirmationConnection: WriteConfirmationConnection = {
    rows: this.#writeRows,
    now: () => this.#clock.now().toISOString(),
    transaction: work => this.withAuthorityTransaction(work),
    readRun: runId => this.#runRows.read(runId),
    readCommand: id => this.authority.commands.get(id),
    readAudit: id => this.authority.commandAudits.get(id),
    assertCurrentExecution: (id, claim) => assertCurrentExecution(this.#executionProofConnection, id, claim),
    afterStorageStep: step => { this.#writeCommitHooks?.afterStorageStep(step); },
    insertCheckpoint: input => this.authority.runCheckpoints.insert(input),
    reconstruct: history => reconstructConfirmedOperation(timelineEvidenceRepositories(this.#database), history),
    appendTimeline: record => this.authority.timelineEvents.append(record),
    assertPublication: id => assertConfirmationPublication(this.#database, id),
    authenticateStoredResolution: intent => authenticateStoredWriteResolution(this.#database, intent),
  };

  commitWriteAttempt(input: unknown, checkpointInput: unknown): AtomicWriteCommitReport {
    return commitWriteAttempt(this.#writeConfirmationConnection, input, checkpointInput);
  }

  commitRecheckedParkedWrite(input: unknown): AtomicWriteCommitReport {
    return commitRecheckedParkedWrite(this.#writeConfirmationConnection, input);
  }

  settleResolvedParkedAbsence(input: unknown): WriteIntentRecord {
    return settleResolvedParkedAbsence(this.#writeConfirmationConnection, input);
  }

  assertCurrentExecution(input: unknown): void {
    const request = RunHeartbeatRequestSchema.pick({ runId: true, claim: true }).parse(input);
    this.withAuthorityReadSnapshot(() => assertCurrentExecution(this.#executionProofConnection, request.runId, request.claim));
  }

  #assertAdmissionLive(): void {
    if (this.#closed || !this.#database.isOpen) throw new Error("authority database is closed");
    this.#admission.assertLive();
  }

  #assertOpen(): void {
    this.#assertAdmissionLive();
    const expected = this.#admission.profileBinding;
    const actual = ProfileDatabaseBindingSchema.parse(this.#database.prepare("SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1").get());
    if (actual.installationId !== expected.installationId || actual.profileId !== expected.profileId) throw new Error("profile-database-binding-mismatch");
  }

  #configureConnection(): void {
    configureWritableConnection(this.#database, this.#busyTimeoutMs);
  }

  #configureReadOnlyConnection(): void {
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA query_only = ON");
    this.#database.exec(`PRAGMA busy_timeout = ${String(this.#busyTimeoutMs)}`);
    if (this.#openMode === "dashboard-read-worker-read-only-no-migrate") {
      this.#database.exec("PRAGMA query_only=OFF; PRAGMA trusted_schema=OFF; PRAGMA main.cache_size=-2000; PRAGMA main.mmap_size=0");
    }
  }

  #admitExistingSchema(): number {
    if (this.#readIntPragma("application_id") !== AUTHORITY_APPLICATION_ID) throw new Error("authority database is not the HR authority store");
    const version = this.#readIntPragma("user_version");
    assertPublishedAssistantNumbering(this.#database);
    if (!isCurrentAuthoritySchemaVersion(version)) throw new AuthoritySchemaVersionError(version);
    if (this.#readMetaRow().schema_version !== version) throw new Error("authority schema metadata disagrees with user_version");
    return version;
  }

  #initializeSchema(existingVersion: number | undefined, _migrationOwner: string): void {
    if (existingVersion === undefined) this.#runMigrations();
  }

  #runMigrations(): void {
    this.#database.exec("BEGIN EXCLUSIVE");
    try {
      for (const migration of SQLITE_MIGRATIONS) for (const statement of migration.statements) execMigrationStatement(this.#database, statement);
      const now = this.#now();
      this.#database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id) VALUES(1,?,0,?,0,'ready',?,?)")
        .run(CURRENT_AUTHORITY_SCHEMA_VERSION, now, this.#admission.profileBinding.installationId, this.#admission.profileBinding.profileId);
      const baseline = AuthorityUpgradeRecordSchema.parse({ recordKey: randomUUID(), upgradeId: "fresh", phase: "baseline",
        fromSchemaVersion: 0, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, by: LOCAL_OPERATOR_ACTOR_ID, recordedAt: now });
      assertAuthorityUpgradeAppend(this.#database, { type: "initialize" }, baseline.phase);
      this.#database.prepare("INSERT INTO database_upgrades(id,upgrade_id,phase,backup_digest,payload_json,created_at) VALUES(?,?,?,NULL,?,?)")
        .run(baseline.recordKey, baseline.upgradeId, baseline.phase, canonicalJsonStringify(baseline), now);
      this.#database.exec(`PRAGMA user_version = ${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}`);
      this.#database.exec(`PRAGMA application_id = ${String(AUTHORITY_APPLICATION_ID)}`);
      this.#database.exec("COMMIT");
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #validateReadOnlyNoMigrateDatabase(existingVersion: number | undefined): void {
    if (existingVersion === undefined) throw new Error("read-only admission requires an existing native authority");
    if (this.#openMode === "dashboard-read-worker-read-only-no-migrate") assertReadLaneDatabase(this.#database);
    else inspectOpenDatabase(this.#database, false);
  }

  #validateDatabase(useStartupCheckpoint: boolean, dataVersion: number): void {
    const migrationViolations = auditMigrationTableCoverage();
    if (migrationViolations.length > 0) throw new Error(migrationViolations.join("; "));
    const db = this.#database;
    if (!useStartupCheckpoint) { inspectOpenDatabase(db, true); return; }
    const checkpoints = checkpointsFor(this.#admission);
    const prior = checkpoints.get(this.#path);
    checkpoints.delete(this.#path);
    const observation = readStartupFile(this.#path);
    const file = observation.state === "observed" ? observation.file : undefined;
    const image = file === undefined ? undefined : startupImageDigest(db);
    const digest = image?.state === "observed" ? image.digest : undefined;
    let inspection: AuthorityCopyInspection | undefined;
    if (matchesStartupCheckpoint(prior, file, digest)
      && (prior.pending === undefined || checkStartupChanges(db, prior.pending) === "proved")) {
      checkInspectionPragmas(db, true);
      inspection = prior.inspection;
    } else inspection = AuthorityCopyInspectionSchema.parse(inspectStoppedTransaction(db, this.#path, CURRENT_AUTHORITY_SCHEMA_VERSION, true));
    if (file !== undefined && digest !== undefined) {
      this.#changePosition.reader = changeLogBaseline(db);
      this.#startupOwner = { checkpoints, file,
        digest, inspection, position: { ...this.#changePosition.reader }, dataVersion };
    }
  }

  #tableNames(): TableName[] {
    return tableNames(this.#database);
  }

  #readMetaRow(): z.infer<typeof MetaRowSchema> {
    return readMetaRow(this.#database);
  }

  #readIntPragma(name: "application_id" | "user_version" | "foreign_keys" | "synchronous" | "busy_timeout"): number {
    return readIntPragma(this.#database, name);
  }

  #readTextPragma(name: "journal_mode"): string {
    return readTextPragma(this.#database, name);
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }

  readonly #readSnapshotConnection: ReadSnapshotConnection = {
    database: () => this.#database,
    state: this.#readSnapshotState,
    transactions: this.#transactionState,
    historyOwner: () => {
      const owner = this.#historyLanes.owner;
      return owner === undefined ? undefined : owner.#readSnapshotConnection;
    },
    withAuthorityReadSnapshot: read => this.withAuthorityReadSnapshot(read),
    authorityGeneration: () => this.getMeta().authorityGeneration,
    changeReader: () => this.#changePosition.reader,
    assertOpen: () => this.#assertOpen(),
    assertAdmissionLive: () => this.#assertAdmissionLive(),
    isOwnerLost: isWorkerExecutionLost,
    failNativeClosure: errors => this.#failNativeClosure(errors),
    clock: () => this.#clock,
    beginSlowOperation: name => beginSlowOperation(this.#transactionConnection, name),
    openDelegationSnapshot: () => { this.#delegationReads.openSnapshot(); },
    closeDelegationSnapshot: () => { this.#delegationReads.closeSnapshot(); },
    resetLifecycleLookups: () => { this.#lifecycleLookups.reset(); },
  };

  readonly #transactionConnection: TransactionConnection = {
    database: () => this.#database,
    state: this.#transactionState,
    readState: this.#readSnapshotState,
    historyOwned: () => this.#historyLanes.owner !== undefined,
    assertOpen: () => this.#assertOpen(),
    admitMutation: () => this.#admitMutation(),
    failNativeClosure: errors => this.#failNativeClosure(errors),
    isOwnerLost: isWorkerExecutionLost,
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    validateSources: (mode, search) => validateExternalQuerySources(this.#readSnapshotConnection, mode, search),
    now: () => this.#now(),
    clock: () => this.#clock,
    slowOperation: () => this.#slowOperation,
    authorityGeneration: () => this.getMeta().authorityGeneration,
    guardLogoutPreimage: () => {
      if (this.#logoutCustody.batch !== undefined) {
        assertLogoutBatchPreimage(this.#logoutCustody.batch, this.#path,
          () => inspectNativeAuthority(this.#database, CURRENT_AUTHORITY_SCHEMA_VERSION).authorityContentFingerprint);
      }
    },
    publishLogoutPostimage: () => {
      if (this.#logoutCustody.batch !== undefined) {
        publishLogoutBatchPostimage({ custody: this.#logoutCustody, database: this, path: this.#path }, this.#logoutCustody.batch,
          () => inspectNativeAuthority(this.#database, CURRENT_AUTHORITY_SCHEMA_VERSION).authorityContentFingerprint);
        this.#assertOpen();
      }
    },
    prepareChangeLogCommit: (mode, search, insideVersion) => prepareChangeLogCommit(this.#readSnapshotConnection, mode, search, insideVersion),
    hasChangeReader: () => this.#changePosition.reader !== undefined,
    closeDelegationTransaction: () => { this.#delegationReads.closeTransaction(); },
  };

  bindAssistantEpoch(epoch: () => number): void { this.#assistantEpoch = epoch; }

  #buildAuthorityRepositories(): AuthorityRepositories {
    const assistantPorts = { database: this.#database, read: <T>(work: () => T) => withReadSnapshot(this.#readSnapshotConnection, work),
      mutate: <T>(table: AuthorityTableName, work: () => Readonly<{ result: T; changes: number }>) => authorityWrite(this.#transactionConnection, table, work),
      profileId: () => z.object({ profile_id: z.uuid() }).parse(this.#database.prepare("SELECT profile_id FROM database_states WHERE id=1").get()).profile_id };
    let history: AssistantM1HistoryRepository | undefined, proposals: AssistantProposalRepository | undefined;
    const assistantAppliedEdits = createAssistantAppliedEditRepository(assistantPorts);
    const assistantHistory = () => history ??= createAssistantM1HistoryRepository({ ...assistantPorts, epoch: () => this.#assistantEpoch(),
      afterCommit: publish => { this.afterAuthorityCommit(publish); } });
    const settings = createSettingsActivationRepositories({ database: this.#database,
      mutate: (work) => authorityWrite(this.#transactionConnection, "settings", work),
      readRecord: (table,key,schema) => this.#nativeRows.readRecord(table,key,schema) });
    const generated = createGeneratedArtifactRepository({ database: this.#database, mutate: (work) => authorityWrite(this.#transactionConnection, "artifacts", work) });
    const imports = createImportedArtifactRepositories({ database: this.#database,
      mutate: (work) => authorityWrite(this.#transactionConnection, "artifacts", work) });
    return Object.freeze({
      assistantModelPreference: createAssistantModelPreferenceRepository({ database: this.#database, read: work => withReadSnapshot(this.#readSnapshotConnection, work), mutate: (table, work) => authorityWrite(this.#transactionConnection, table, work) }),
      assistantAuthorization: createAssistantAuthorizationRepository({ database: this.#database, mutate: (table, work) => authorityWrite(this.#transactionConnection, table, work) }),
      get assistantHistory() { return assistantHistory(); },
      assistantAppliedEdits,
      get assistantProposals() { return proposals ??= createAssistantProposalRepository({ ...assistantPorts, accepted: assistantHistory() }); },
      assistantChains: createAssistantChainRepository(assistantPorts),
      assistantRunWatches: createAssistantRunWatchRepository(assistantPorts),
      workbooks: createWorkbookLibraryRepository({ database: this.#database,
        changeKey: () => this.#transactionState.depth > 0 && this.#transactionState.mode !== "read" ? undefined : this.changeKey(),
        mutate: work => authorityWrite(this.#transactionConnection, "workbook_library", work),
        read: work => withReadSnapshot(this.#readSnapshotConnection, work) }),
      timelineEvents: createTimelineRepository({
        cursorOffset: () => this.#historyLanes.cursorOffset,
        database: this.#database,
        read: (work) => withReadSnapshot(this.#readSnapshotConnection, work),
        mutate: (work) => authorityWrite(this.#transactionConnection, "run_evidence", work),
        assertOwner: (record, appending) => assertTimelineOwner(this.#database, record, appending),
        assertDebugAppend: () => {
          if (this.#transactionState.debugAppendsOwnedByLogWriter) throw new Error("debug-log-writer-thread-required");
        },
        publishLog: (record, required) => publishLogAfterCommit(this.#transactionState, { kind: "append", record }, required), publishPrune: pruning => { publishLogAfterCommit(this.#transactionState, { kind: "prune", ...pruning }); },
      }),
      ...createRunOutcomeRepositories(this.#repositoryConnection),
      ...createEvidenceReceiptRepositories(this.#repositoryConnection),
      runs: this.#buildRunRepository(),
      diagnosticBundles: createDiagnosticBundleRepository(this.#repositoryConnection),

      intakeSessions: imports.sessions,
      intakeManifests: imports.manifests,

      operatorXlsxExports: generated.exports,
      failureResolution: createFailureResolutionRepository({ database: this.#database, mutate: (work) => authorityWrite(this.#transactionConnection, "run_failures", work) }),
      startPlans: createStartPlanRepository(this.#repositoryConnection),
      duoCeremonyLeases: createDuoCeremonyLeaseRepository(this.#repositoryConnection),
      exclusiveSessionLeases: createExclusiveSessionLeaseRepository({ database: this.#database,
        read: work => withReadSnapshot(this.#readSnapshotConnection, work), mutate: work => authorityWrite(this.#transactionConnection, "exclusive_session_leases", work) }),
      ocrReviews: createOcrReviewRepository({ database: this.#database,
        read: work => withReadSnapshot(this.#readSnapshotConnection, work), mutate: (table, work) => authorityWrite(this.#transactionConnection, table, work) }),
      workerPools: createWorkerPoolRepository(this.#repositoryConnection),
      workerSlots: createWorkerSlotRepository({ database: this.#database, mutate: work => authorityWrite(this.#transactionConnection, "worker_slots", work) }),
      runSessions: createRunSessionRepository(this.#repositoryConnection),
      ...createCommandJournalRepositories(this.#repositoryConnection),
      lifecycleJournal: createLifecycleJournalRepository(this.#repositoryConnection),
      ...createDelegationRepositories(this.#repositoryConnection),
      notifications: createNotificationRepository(this.#repositoryConnection),
      ...createNotificationMetadataRepositories({ database: this.#database, mutate: (table, work) => {
        if (this.#transactionState.depth === 0 || this.#transactionState.mode !== "authority") throw new Error("notification-metadata-transaction-required");
        return authorityWrite(this.#transactionConnection, table, work);
      } }),
      settingsCurrent: settings.settingsCurrent,
      runtimeConfig: settings.runtimeConfig,
      ...createWriteRepositories(this.#repositoryConnection),
      generatedArtifacts: generated,
      artifactOutbox: generated.outbox,
      artifactSinkHeads: generated.heads,
    });
  }

  #buildRunRepository(): RunRepository {
    return Object.freeze({
      ...createRunAdmissionRepository(this.#repositoryConnection),
      ...createRunQueryRepository(this.#repositoryConnection),
      ...createRunClaimRepository(this.#repositoryConnection),
      ...createRunMutationRepository(this.#repositoryConnection),
    });
  }

}
