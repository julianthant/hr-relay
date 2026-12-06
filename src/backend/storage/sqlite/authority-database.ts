import { bindStoppedFacet } from "./authority-database/stopped-facet.js";
import { bindStoppedOpens } from "./authority-database/stopped-profile-open.js";
import { settlePendingLogout } from "./authority-database/pending-logout.js";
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
import { assertOpenDatabaseBinding, completeNativeOpen, openNativeHandle, type NativeOpenPurpose, type ReadLaneImage } from "./authority-database/native-open.js";
import { assertNativeAdmissionLive, closeNativeAuthority, failNativeClosure, getSourceDatabaseIdentity, onlineBackupTo, serializeCommittedImage,
  takeStartupOwner, type NativeClosure, type NativeClosureState } from "./authority-database/native-closure.js";
import { bindAuthorityConnection, buildAuthorityRepositories } from "./authority-database/repository-binding.js";
import { readEvidenceSchemaHash } from "./authority-database/evidence-schema-conversion.js";
import { classifyFixedLayoutActivation } from "./authority-database/fixed-layout-activation.js";
import { readUpgradePhases } from "./authority-database/stopped-upgrades.js";
import type { AuthorityClaimOperations, AuthorityConnection, AuthorityWriteReads } from "./authority-repositories/connection.js";
import { createLifecycleCommandLookups } from "./authority-repositories/lifecycle-command-lookups.js";
import { bindDelegationOperations } from "./authority-repositories/delegation-operations.js";
import { createRunRows } from "./authority-repositories/run-rows.js";
import { createWriteIntentRows, isWorkerExecutionLost } from "./authority-repositories/write-intent-rows.js";
import { createDelegationReadMemo } from "./authority-repositories/delegation-read-memo.js";
import { writeDuoCeremonyLease } from "./authority-repositories/duo-ceremony-leases.js";
import { createDashboardSnapshotQuery } from "./authority-dashboard-snapshot.js";
import type { LogMutation } from "../events/log-mutations.js";
import type { FileIdentitySchema } from "../../../models/storage/file-identity.js";
import { stoppedProfileOwnsCredentialCommand } from "../configuration/protected-settings-upgrade.js";
import type { EvidenceSchemaOwner } from "../../../models/storage/evidence-schema-admission.js";
import { readRunSettlementRow } from "./run-settlement-row.js";
import { readContinuationGate, validateRunContinuation } from "./run-continuation.js";
import { AuthenticatedRunContinuation } from "./run-continuation-delegation.js";
import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { type AuthorityTableName } from "../../../models/config/authority.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import { reconstructConfirmedOperation } from "../../../models/events/confirmed-operation.js";
import { type LogoutOperation } from "../../../models/profiles/profile.js";
import { type RunRecord } from "../../../models/run/record.js";
import { DiagnosticBundleSchema } from "../../../models/trust/diagnostic.js";
import { CommandAuditRecordSchema, CommandRequestSchema, RunLifecycleCommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { assertCredentialStoreOwner } from "../configuration/credential-store.js";
import type { FixedLayoutActivation } from "../maintenance/fixed-layout.js";
import { attachHistoryArchive, runIndex } from "./isolated-history-store.js";
import { retainAuthoritySourceClosure } from "../source-closure.js";
import { deletionArtifactValues } from "./native-run-deletion.js";
import { updateRunRecord } from "./run-record-row.js";
import { createRunSearchIndex, readFailurePatternPage as readNativeFailurePatternPage } from "./run-search-index.js";
import { RunHeartbeatRequestSchema } from "./run-store-contracts.js";
import { createRunSummaries } from "./run-summaries.js";
import { readAppSettings } from "./settings-storage.js";
import { FailureRecordSchema } from "../../../models/trust/failure.js";
import { RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import { DuoCeremonyLeaseRecordSchema } from "../../../rules/sessions/duo-ceremony-lease.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { authenticateDelegationRefresh } from "./delegation-refresh.js";
import { currentDelegationManifests, authenticateDescendantHome, delegationEdgeForChild, readDelegationInvocationEvidence, retainedDelegationManifests } from "./delegation-authority.js";
import { authenticateFinishedEmergencyContactFilingRetry } from "./emergency-contact-filing-retry.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { type FailureTerminalizationReport, type SuccessTerminalizationReport } from "./run-terminal-contracts.js";
import { type AtomicWriteCommitReport } from "./write-commit-contracts.js";
import { changeLogHighWater, readAuthorityChanges, readSingletonImage } from "./authority-change-admission.js";
import { readIntPragma, AuthorityDatabaseOptionsSchema, type AuthorityDatabaseOpenModeSchema, readMetaRow, readTextPragma, type AuthorityMetaSchema, AuthoritySchemaInspectionSchema, tableNames } from "./authority-connection.js";
import { CredentialContextRequiredError } from "./authority-errors.js";
import { inspectNativeAuthority } from "./authority-inspection.js";
import type { AuthorityRepositories, AuthorityWriteCommitHooks, AuthorityTerminalizationHooks, AuthorityLifecycleHooks, SlowOperationHook, PendingLogoutServices } from "./authority-repositories.js";
import { assertTerminalEvidenceOwner, timelineEvidenceRepositories, assertConfirmationPublication, authenticateStoredWriteResolution } from "./authority-run-evidence.js";
import { readManagedArtifactReferencesFromDatabase } from "./authority-stopped-reads.js";
import { validateAuthorityRecordSchemas } from "./authority-stored-rows.js";
import { readAuthorityUpgradeRecords } from "./authority-upgrades.js";

export class AuthorityDatabase implements Disposable {
  static readonly #stoppedOpens = bindStoppedOpens({
    open: (admission, input, { clock, laneImage, purpose, slowOperation }) =>
      new AuthorityDatabase(admission, input, clock, undefined, undefined, undefined, undefined, purpose, slowOperation, laneImage),
    native: database => database.#database,
    logout: database => database.#logoutCustody,
    classify: (database, intent, backupPath, startup) => database.classifyFixedLayoutActivation(intent, backupPath, startup),
  });

  static readonly stopped = bindStoppedFacet(AuthorityDatabase.#stoppedOpens.stopped);

  readonly #admission: RuntimeAdmission;
  readonly #admitMutation: () => void;
  #database: DatabaseSync;
  #assistantEpoch: () => number = () => { throw new Error("assistant-epoch-unbound"); };
  #clock: Clock;
  #path: string;
  #busyTimeoutMs: number;
  #openMode: z.infer<typeof AuthorityDatabaseOpenModeSchema> = "read-write";
  #credentialCommandIds: (commandId: string) => boolean;
  readonly #nativeClosureState: NativeClosureState = { closed: false, optimizeOnClose: false };
  readonly #nativeClosure: NativeClosure = {
    database: () => this.#database,
    admission: () => this.#admission,
    path: () => this.#path,
    fileIdentity: () => this.#openedFileIdentity,
    state: this.#nativeClosureState,
    assertOpen: () => this.#assertOpen(),
    admitMutation: () => this.#admitMutation(),
    closeHistoryReader: () => { this.#historyLanes.reader?.close(); },
    historyReadersOpen: () => this.#historyLanes.readSources.size > 0,
    transactionDepth: () => this.#transactionState.depth,
    changeReader: () => this.#changePosition.reader,
    clearNativeCaches: () => {
      this.#nativeRows.clear();
      this.#runSummaryConnection.state.summaries = undefined;
    },
    isOwnerLost: isWorkerExecutionLost,
  };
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
    tableNames: () => tableNames(this.#database),
    readIntPragma: name => readIntPragma(this.#database, name),
    readTextPragma: name => readTextPragma(this.#database, name),
  };
  readonly #changePosition: ChangePositionState = {};
  readonly #changePositionConnection: ChangePositionConnection = {
    state: this.#changePosition,
    assertOpen: () => this.#assertOpen(),
    nativeOpen: () => !this.#nativeClosureState.closed && this.#database.isOpen,
    inTransaction: () => this.#database.isTransaction,
    mode: () => this.#transactionState.mode,
    highWater: () => changeLogHighWater(this.#database),
    schemaCookie: () => readIntPragma(this.#database, "schema_version"),
    dataVersion: () => readIntPragma(this.#database, "data_version"),
    prepare: sql => this.#database.prepare(sql),
    readChanges: (after, limit) => readAuthorityChanges(this.#database, after, limit),
    readMetaRow: () => readMetaRow(this.#database),
    readSnapshot: read => withReadSnapshot(this.#readSnapshotConnection, read),
    validateChanges: () => validateExternalQuerySources(this.#readSnapshotConnection),
    capturedKey: () => this.capturedChangeKey(),
    pollCapturedKey: () => this.pollCapturedChangeKey(),
    temporaryProjectionChanges: () => this.#readSnapshotState.temporaryProjectionChanges,
  };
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
    purpose: NativeOpenPurpose = "ordinary",
    slowOperation?: SlowOperationHook,
    laneImage?: ReadLaneImage,
  ) {
    const opened = openNativeHandle(admission, input, purpose, credentials);
    this.#admission = opened.admission;
    this.#admitMutation = opened.admitMutation;
    this.#nativeClosureState.optimizeOnClose = purpose === "profile-initialization";
    this.#clock = clock;
    this.#writeCommitHooks = writeCommitHooks;
    this.#terminalizationHooks = terminalizationHooks;
    this.#lifecycleHooks = lifecycleHooks;
    this.#slowOperation = slowOperation;
    this.#path = opened.options.path;
    this.#busyTimeoutMs = opened.options.busyTimeoutMs;
    this.#openMode = opened.options.openMode;
    this.#database = opened.database;
    this.#nativeRows = createNativeRows(this.#database, (table, operation) => authorityWrite(this.#transactionConnection, table, operation));
    const proof = completeNativeOpen(opened, { clock, laneImage, holdCheckpointCustody: () => { this.holdCheckpointCustody(); } });
    this.#openedFileIdentity = proof.fileIdentity;
    this.#historyLanes.readLaneImageDigest = proof.readLaneDigest;
    this.#changePosition.reader = proof.reader;
    this.#nativeClosureState.startupOwner = proof.startupOwner;
    this.#readSnapshotState.validatedExternalDataVersion = proof.validatedExternalDataVersion;
    this.#credentialCommandIds = commandId => {
      if (purpose === "stopped-startup-recovery") return stoppedProfileOwnsCredentialCommand(this.#admission, "startup-recovery", commandId);
      if (purpose === "stopped-logout-settlement" || purpose === "stopped-layout-target") return stoppedProfileOwnsCredentialCommand(this.#admission, purpose === "stopped-layout-target" ? "layout" : "logout", commandId);
      if (credentials === undefined) throw new CredentialContextRequiredError();
      assertCredentialStoreOwner(credentials, this.#admission);
      return credentials.ownsCommandId(commandId);
    };
    this.#repositoryConnection = bindAuthorityConnection(this.#database, {
      ...this.#rowAccess,
      admission: this.#admission,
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
      afterAuthorityCommit: (publish) => this.afterAuthorityCommit(publish),
      repositories: () => this.authority,
      appendTimelineEvent: (event) => this.authority.timelineEvents.append(event),
    });
    this.authority = buildAuthorityRepositories(this.#repositoryConnection, {
      database: this.#database, state: this.#transactionState,
      epoch: () => this.#assistantEpoch(), cursorOffset: () => this.#historyLanes.cursorOffset,
      changeKey: () => this.changeKey(),
    });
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
      database.#nativeClosureState.optimizeOnClose = options.path !== ":memory:";
      return database;
    } catch (error) {
      takeStartupOwner(database.#nativeClosureState);
      try { database.close(); }
      catch (closeError) { throw retainAuthoritySourceClosure([error, closeError], { database, admission }); }
      throw error;
    }
  }

  evidenceSchemaHash(owner: EvidenceSchemaOwner, source: unknown, sourceSchemaHash: string, currentSchemaHash: string): string {
    this.#assertOpen();
    if (sourceSchemaHash === currentSchemaHash) return sourceSchemaHash;
    return withReadSnapshot(this.#readSnapshotConnection, () => readEvidenceSchemaHash(this.#database, this.#admission, { owner, source, sourceSchemaHash, currentSchemaHash }));
  }

  readUpgradePhases() { return this.withAuthorityReadSnapshot(() => readUpgradePhases(this.#database)); }

  getSourceDatabaseIdentity(): string { return getSourceDatabaseIdentity(this.#nativeClosure); }

  serializeCommittedImage(): { readonly identity: DirectoryIdentity; readonly image: Uint8Array } | undefined {
    return serializeCommittedImage(this.#nativeClosure);
  }

  async onlineBackupTo(destinationPath: string): Promise<number> { return onlineBackupTo(this.#nativeClosure, destinationPath); }

  assertPendingLogoutCompletion(admission: RuntimeAdmission, operation: LogoutOperation): void {
    assertPendingLogoutCompletion(this.#logoutCustody.completion, this.#nativeClosureState.closed, admission, operation);
  }

  assertPendingLogoutPublication(admission: RuntimeAdmission, input: LogoutOperation): void {
    assertPendingLogoutPublication(this.#logoutCustody.publication, admission, input);
  }

  async settlePendingLogout(machine: RuntimeAdmission, input: LogoutOperation, services: PendingLogoutServices): Promise<LogoutContext> {
    return settlePendingLogout({
      admission: this.#admission, clock: this.#clock, custody: this.#logoutCustody, database: this,
      fileIdentity: this.#openedFileIdentity, path: this.#path,
      inspectOpen: () => {
        if (this.#nativeClosureState.closed || !this.#database.isOpen) throw new Error("profile-logout-native-source-unavailable");
        return inspectNativeAuthority(this.#database, CURRENT_AUTHORITY_SCHEMA_VERSION);
      },
      openInspection: (...args) => AuthorityDatabase.#stoppedOpens.openLogoutInspection(...args),
      openSettlement: (...args) => AuthorityDatabase.#stoppedOpens.openLogoutSettlement(...args),
      readInventory: admission => AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission),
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

  retainDashboardReadSource(admission: RuntimeAdmission, identity: Readonly<z.infer<typeof FileIdentitySchema>>): () => void {
    return retainDashboardReadSource(this.#historyLaneConnection, admission, identity);
  }

  close(): void { closeNativeAuthority(this.#nativeClosure); }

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

  #assertOpen(): void {
    assertNativeAdmissionLive(this.#nativeClosure);
    assertOpenDatabaseBinding(this.#database, this.#admission);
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
    assertAdmissionLive: () => assertNativeAdmissionLive(this.#nativeClosure),
    isOwnerLost: isWorkerExecutionLost,
    failNativeClosure: errors => failNativeClosure(this.#nativeClosure, errors),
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
    failNativeClosure: errors => failNativeClosure(this.#nativeClosure, errors),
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

}
