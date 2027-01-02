import type { createTimelineRepository } from "./timeline-repository.js";
import type { createWorkerSlotRepository } from "./worker-slots.js";
import type { createRunStateFacts, RunAdmissionFact, RunStepFact } from "./run-state-facts.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import { z } from "zod";
import type { RunRecordRefusal } from "../../../models/config/authority.js";
import type { ActiveRuntimeConfigRecord, RuntimeConfigClaimToken } from "../../../models/config/runtime-generation.js";
import type { SettingsCurrentRecord } from "../../../models/config/settings-current.js";
import type { ConfigSnapshotRecordSchema } from "../../../models/config/snapshot.js";
import type { ConfirmationPublication } from "../../../models/events/confirmed-operation.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { IntakePlanManifestSchema } from "../../../models/intake/manifest.js";
import type { IntakeSessionSchema } from "../../../models/intake/session.js";
import type { NotificationCollectionOperation, NotificationCollectionTarget, NotificationRecord, NotificationRecordOutcome } from "../../../models/notifications/notifications.js";
import type { StoredOcrExtraction } from "../../../models/ocr/stored-extraction.js";
import type { LogoutOperation } from "../../../models/profiles/profile.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunResultRecord } from "../../../models/run/result.js";
import type { RunSessionRecord } from "../../../models/run/session.js";
import type { StartPlanRecord } from "../../../models/run/start-plan.js";
import type { WorkerPoolRecord } from "../../../models/run/worker-pool.js";
import type { DiagnosticBundle } from "../../../models/trust/diagnostic.js";
import type { CommandRowState } from "../../../rules/commands/command-lifecycle.js";
import type { AuthorityCommandAuditRecordSchema, AuthorityCommandRecordSchema, BulkRunCommandAcceptanceRecordSchema, CommandAuditRecordSchema, CommandRequestSchema, RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import type { DelegationManifestSchema, DependencyRecordSchema, DelegationManifest, DelegationReadiness } from "../../../rules/workflow/dependencies.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import type { ProfileBrowserClosure } from "../maintenance/profile-inventory.js";
import type { createAssistantAuthorizationRepository } from "./assistant-authorization.js";
import type { createAssistantModelPreferenceRepository } from "./assistant-model-preference.js";
import type { createOcrReviewRepository } from "./ocr-review.js";
import type { createFailureResolutionRepository } from "./failure-resolution.js";
import type { createGeneratedArtifactRepository } from "./generated-artifacts.js";
import type { createNotificationMetadataRepositories } from "./notification-publications.js";
import type { createRunSearchIndex } from "./run-search-index.js";
import type { AuthenticatedRunContinuation, continuationDelegationGroups } from "./run-continuation-delegation.js";
import type { RunClaimOutcome, RunHeartbeatOutcome, RunUpdateOutcome, StartPlanConsumeOutcome, WorkerPoolPlanOutcome, RunAdmission } from "./run-store-contracts.js";
import type { createTransactionHistory } from "./transaction-history.js";
import type { WorkbookLibrary } from "./workbook-library.js";
import type { DryRunScenarioResult } from "../../../models/trust/dry-run-scenario-result.js";
import type { DryRunWriteSafetyCountsSchema } from "../../../models/trust/dry-run-scenario.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { GateResultRecordSchema, OperatorGateResultRecord } from "../../../models/workflow/gates.js";
import type { DuoCeremonyLeaseTakeoverSchema, DuoCeremonyLeaseRecord, DuoCeremonyLeaseReleaseOutcome } from "../../../rules/sessions/duo-ceremony-lease.js";
import type { WriteAttemptRecordSchema, WriteIntentRecordSchema, WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { DuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { DelegationAuthenticationMemo, authenticateDelegationGroup, readDelegationCancellation, readDelegationEvidence, readQueueParents, readDelegationWait } from "./delegation-authority.js";
import type { createExclusiveSessionLeaseRepository } from "./exclusive-session-leases.js";
import type { AssistantM1HistoryRepository } from "./assistant-history.js";
import type { AssistantProposalRepository } from "./assistant-proposals.js";
import type { AssistantChainRepository } from "./assistant-chains.js";
import type { RunWatchStore } from "./assistant-run-watches.js";
import type { FailureTerminalizationStorageStep, SuccessTerminalizationStorageStep } from "./run-terminal-contracts.js";
import type { ArtifactOutboxStorageRecord, ArtifactSinkHeadRecord, DiagnosticAttachmentStorageRecord } from "./storage-records.js";
import type { AtomicWriteCommitStorageStep, PermanentWriteResolution } from "./write-commit-contracts.js";
import type { AuthorityDatabase } from "./authority-database.js";
export const ImmutableInsertDispositionSchema = z.enum(["inserted", "existing"]);
export const DiagnosticPurgeDispositionSchema = z.enum(["purged", "absent"]);
export type ImmutableInsertResult<RecordValue> = Readonly<{
  state: z.infer<typeof ImmutableInsertDispositionSchema>;
  record: RecordValue;
}>;
type ImmutableRepository<RecordValue> = Readonly<{
  insert(input: unknown): ImmutableInsertResult<RecordValue>;
  get(recordKey: string): RecordValue | undefined;
}>;
type CommandNoticeRead = Readonly<{
  request: z.infer<typeof CommandRequestSchema>;
  state: CommandRowState;
  result?: z.infer<typeof CommandAuditRecordSchema>["result"];
}>;
type CommandRepository = Readonly<{
  assertIdentity(input: unknown, parentCommandId?: string): void;
  insert(input: unknown, parentCommandId?: string): ImmutableInsertResult<z.infer<typeof CommandRequestSchema>>;
  acceptBulk(input: unknown): ImmutableInsertResult<z.infer<typeof BulkRunCommandAcceptanceRecordSchema>>;
  getBulk(commandId: string): z.infer<typeof BulkRunCommandAcceptanceRecordSchema> | undefined;
  matchesOutcome(commandId: string, audit: z.infer<typeof CommandAuditRecordSchema>, state: "refused" | "succeeded"): boolean;
  matchesGateApproval(gate: OperatorGateResultRecord): boolean;
  readForNotice(commandId: string): CommandNoticeRead | undefined;
  listBulkChildren(bulkCommandId: string): readonly CommandNoticeRead[];
  parentId(commandId: string): string | null | undefined;
  get(commandId: string): z.infer<typeof CommandRequestSchema> | undefined;
  getWithSettlement(commandId: string): Readonly<{ request: z.infer<typeof CommandRequestSchema>; outcome: string | null }> | undefined;
  getSettingsHistory(commandId: string): z.infer<typeof CommandRequestSchema> | undefined;
  findProtectedSettingsCommandIdByWriteId(input: unknown): string | undefined;
  listStarts(state: "admitted" | "refused"): readonly Extract<z.infer<typeof CommandRequestSchema>, { family: "start" }>[];
  listRunRenames(runId: string, expectedVersion: number): readonly z.infer<typeof CommandRequestSchema>[];
  listRunResumes(runId: string, expectedVersion: number, appliedOnly?: boolean): readonly z.infer<typeof CommandRequestSchema>[];
  listRunBumpCommands(runId: string): readonly z.infer<typeof CommandRequestSchema>[]; listRunPauses(runId: string, version?: number, appliedOnly?: boolean): readonly CommandNoticeRead["request"][];
  saveDecisionScope(repositories: AuthorityRepositories): object | undefined;
  listSaveDecisions(runId: string, attemptId?: string): readonly { command: z.infer<typeof CommandRequestSchema>; audit: z.infer<typeof CommandAuditRecordSchema> | undefined }[];
  listRunWriteAnswers(runId: string): readonly z.infer<typeof CommandRequestSchema>[]; listUnsettledParkedChecks(runId: string): readonly z.infer<typeof CommandRequestSchema>[];
}>;
type CommandAuditRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<z.infer<typeof CommandAuditRecordSchema>>;
  get(auditId: string): z.infer<typeof CommandAuditRecordSchema> | undefined;
  findByCommand(commandId: string): z.infer<typeof CommandAuditRecordSchema> | undefined;
  findSettingsHistory(commandId: string): z.infer<typeof CommandAuditRecordSchema> | undefined;
  parkedWriteChecks(runId: string): readonly z.infer<typeof CommandAuditRecordSchema>[];
  parkedWriteSelections(runId: string, writeAttemptId: string): readonly z.infer<typeof CommandAuditRecordSchema>[];
}>;
type RunLifecycleJournalRepository = Readonly<{
  insertCommand(input: unknown): ImmutableInsertResult<z.infer<typeof RunLifecycleCommandRecordSchema>>;
  getCommand(commandId: string): z.infer<typeof AuthorityCommandRecordSchema> | undefined;
  insertAudit(input: unknown): ImmutableInsertResult<z.infer<typeof RunLifecycleCommandAuditRecordSchema>>;
  findAuditByCommand(commandId: string): z.infer<typeof AuthorityCommandAuditRecordSchema> | undefined;
  readRunReceipts(ids: readonly string[], sourceCommandId?: string): ReadonlyMap<string, z.infer<typeof RunLifecycleCommandAuditRecordSchema>>;
  findContinuationIssue(runId: string, appliedVersion?: number): z.infer<typeof RunLifecycleCommandAuditRecordSchema> | undefined;
  findRunPause(runId: string, version: number): z.infer<typeof RunLifecycleCommandAuditRecordSchema> | undefined;
  findRunResume(runId: string, throughVersion?: number): z.infer<typeof RunLifecycleCommandAuditRecordSchema> | undefined;
  findDelegationParentHold(runId: string, sourceCommandId: string, appliedVersion: number): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  claimVersions(runId: string): readonly number[]; runRevisions(runId: string): readonly { commandId: string; operation: string; state: string | null; version: number; position: number | null }[];
  matchesOutcome(audit: z.infer<typeof RunLifecycleCommandAuditRecordSchema>): boolean;
  hasCompetingWriteTransition(runId: string, current: Readonly<{ commandId: string; version: number }>): boolean;
  findRunRevision(runId: string, version: number, pausedBefore?: boolean): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  findRunOrigin(runId: string): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  findGatePark(runId: string, gateId: string, throughVersion: number): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  findCancellation(runId: string): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  listDelegationInvocations(parentRunId: string): readonly z.infer<typeof RunLifecycleCommandRecordSchema>[];
  listCheckedDelegationInvocations(parentRunId: string): readonly z.infer<typeof RunLifecycleCommandRecordSchema>[];
  listDelegationRefreshes(runId: string): readonly z.infer<typeof RunLifecycleCommandRecordSchema>[];
  findDelegationInvocation(manifestId: string): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
  listDelegationAdmissions(runId: string, claimGeneration: number): readonly z.infer<typeof RunLifecycleCommandRecordSchema>[];
  findDelegationOwner(runId: string, claimGeneration: number, throughVersion: number): z.infer<typeof RunLifecycleCommandRecordSchema> | undefined;
}>;
type RuntimeConfigRepository = Readonly<{
  matchesClaim(input: unknown): boolean;
  matchesRun(configFingerprint: string, runFingerprint: string): boolean;
  hasHistory(): boolean;
  hasAdvancedHistory(): boolean;
  get(): ActiveRuntimeConfigRecord | undefined;
  initialize(input: unknown, identity?: Readonly<{ commandId: string; auditId: string }>): ActiveRuntimeConfigRecord;
  activate(input: unknown): ActiveRuntimeConfigRecord;
  requireActive(input: unknown): RuntimeConfigClaimToken;
  requireSettingsCurrent(): void;
}>;
type SettingsCurrentRepository = Readonly<{
  get(): SettingsCurrentRecord | undefined;
  hasHistory(): boolean;
  hasAuditHistory(): boolean;
  advance(input: unknown): SettingsCurrentRecord;
}>;
type DependencyRepository = Readonly<{
  authenticateGroup(manifest: DelegationManifest): ReturnType<typeof authenticateDelegationGroup>;
  snapshotMemo(repositories: AuthorityRepositories): DelegationAuthenticationMemo | undefined;
  parents(envelopes: readonly RunRecord["envelope"][]): ReturnType<typeof readQueueParents>;
  insert(input: unknown): ImmutableInsertResult<z.infer<typeof DependencyRecordSchema>>;
  get(dependencyId: string): z.infer<typeof DependencyRecordSchema> | undefined;
  listByParentRun(parentRunId: string): readonly z.infer<typeof DependencyRecordSchema>[];
  activateRetry(input: unknown, now: string, refreshAuthorization?: object): void;
  refreshAfterRetry(input: unknown, authorization: object, now: string): RunRecord;
  settle(input: unknown): z.infer<typeof DependencyRecordSchema>;
  reconcile(parentRunId: string, now: string): void;
  members(manifestId: string): ReturnType<typeof authenticateDelegationGroup>["children"];
  groups(parentRunId: string, selection?: "current" | "retained", display?: DelegationAuthenticationMemo): ReturnType<typeof continuationDelegationGroups>;
  childHistory(dependencyId: string): readonly string[];
  lifecycleEdgeForChild(parentRunId: string, childRunId: string): z.infer<typeof DependencyRecordSchema> | undefined;
  edgeForChild(parentRunId: string, childRunId: string): z.infer<typeof DependencyRecordSchema>;
  cancellationOutcome(runId: string): ReturnType<typeof readDelegationCancellation>;
  evidence(parentRunId: string, nodeId: string): ReturnType<typeof readDelegationEvidence>;
  continuedEvidence(parentRunId: string, nodeId: string, edgeId: string): ReturnType<AuthenticatedRunContinuation["delegation"]>;
  readiness(parentRunId: string, intent: "join" | "cancel"): DelegationReadiness;
  waitState(parentRunId: string, view?: "timeline"): (import("../../../models/run/summary.js").DelegationWaitState & { consumedHandoff?: true; childrenReady?: true }) | null;
  wait(parentRunId: string, descriptor: AnyWorkflowDescriptor): ReturnType<typeof readDelegationWait>;
}>;
type WriteIntentRepository = Readonly<{
  getPublication(id:string): ConfirmationPublication | undefined;
  authenticatedDeletion(runId:string, publication:ConfirmationPublication): boolean;
  listByBusinessKey(system: unknown, digest: unknown): readonly z.infer<typeof WriteIntentRecordSchema>[];
  listBySystem(system: string, settlement: "settled" | "unresolved" | "recorded", taskId?: string): readonly z.infer<typeof WriteIntentRecordSchema>[];
  listAttemptingByItem(input: unknown): readonly z.infer<typeof WriteIntentRecordSchema>[];
  recordObservedPresent(input: unknown): PermanentWriteResolution;
  fenceAttempt(input: unknown): PermanentWriteResolution;
  refenceRetryable(input: unknown): PermanentWriteResolution;
  requestRecheck(input: unknown): WriteIntentRecord;
  parkRecheck(input: unknown): WriteIntentRecord;
  withdrawAbsence(input: unknown, lock: RuntimeLifetimeLock): WriteIntentRecord;
  parkAttempt(input: unknown): z.infer<typeof WriteIntentRecordSchema>;
  settleRetryable(input: unknown): z.infer<typeof WriteIntentRecordSchema>;
  get(writeIntentId: string): z.infer<typeof WriteIntentRecordSchema> | undefined;
  findByPermanentKey(system: unknown, idempotencyKey: unknown): z.infer<typeof WriteIntentRecordSchema> | undefined;
  listByRun(runId: string): readonly z.infer<typeof WriteIntentRecordSchema>[];
  listOwned(runId: string): readonly WriteIntentRecord[];
  listOpenByRun(runId: string): readonly WriteIntentRecord[];
  listForShutdown(): readonly WriteIntentRecord[];
  listUnresolved(): readonly Extract<WriteIntentRecord, { status: "attempting" | "parked" }>[];
  countDryRunEvidenceByRun(runId: string): z.infer<typeof DryRunWriteSafetyCountsSchema>;
}>;
export type PendingLogoutServices = Readonly<{
  browserClosure: ProfileBrowserClosure;
  recover(database: AuthorityDatabase, operation: LogoutOperation, lifetime: RuntimeLifetimeLock): void;
}>;

export interface AuthorityWriteCommitHooks {
  afterStorageStep(step: AtomicWriteCommitStorageStep): void;
}

export interface AuthorityTerminalizationHooks {
  afterFailureStorageStep?(step: FailureTerminalizationStorageStep): void;
  afterSuccessStorageStep?(step: SuccessTerminalizationStorageStep): void;
}

export interface AuthorityLifecycleHooks {
  afterClaimSelection?(): void;
  afterRunWrite?(run: RunRecord): void;
  afterDeletionFileRemoved?(event: Readonly<{ runId: string; digest: string }>): void;
  afterDeleteStep?(event: Readonly<{
    runId: string;
    step: "tombstone" | "cascade-complete" | DeletedRunRecord["removed"][number]["table"];
  }>): void;
}

export type SlowOperationHook = (operation: Readonly<{ name: string; durationMs: number; phase?: "failed" }>) => void;

type RunCheckpointRepository = Readonly<{
  listObservationsBefore(schemaHashes: readonly string[], fencedAt: string): readonly RunCheckpointRecord[];
  insert(input: unknown): ImmutableInsertResult<RunCheckpointRecord>;
  get(key: { workflowId: string, itemId: string, nodeId: string, attempt: number, claimGeneration: number, runId?: string }): RunCheckpointRecord | undefined;
  latest(workflowId: string, itemId: string, nodeId: string, runId?: string): RunCheckpointRecord | undefined;
  listByAttempt(workflowId: string, itemId: string, nodeId: string, attempt: number): readonly RunCheckpointRecord[];
  listByRunNodeAttempt(
    key: Readonly<{
      workflowId: string; itemId: string; runId: string; nodeId: string; attempt: number;
    }>,
  ): readonly RunCheckpointRecord[];
  listByRunAttempt(workflowId: string, itemId: string, runId: string, attempt: number): readonly RunCheckpointRecord[];
  listByItem(workflowId: string, itemId: string, runId?: string): readonly RunCheckpointRecord[];
}>;

type DeletedRunRepository = Readonly<{
  get(runId: string): DeletedRunRecord | undefined;
  listByItem(input: unknown): readonly DeletedRunRecord[];
  listStartedFrom(workflow: string): readonly DeletedRunRecord[];
  list(): readonly DeletedRunRecord[];
}>;
export type CanonicalRunClaimOutcome = RunClaimOutcome | Readonly<{ state: "refused"; refusal: RunRecordRefusal }>;

export type RunRepository = Readonly<{
  holdAdmission(input: unknown): void;
  releaseQuitAdmission(input: unknown): void;
  admission(): RunAdmission;
  quitAdmission(): string | undefined;
  enqueue(input: unknown): ImmutableInsertResult<RunRecord>;

  assertDeletionAllowed(input: unknown): void;
  delete(input: unknown): DeletedRunRecord;
  get(runId: string): RunRecord | undefined;
  search(input: unknown): RunSearchAuthorityPage;
  listByItem(input: unknown): readonly RunRecord[];
  nextItemAttempt(input: unknown): number;

  nextWorkflowRunNumber(workflow: string): number;
  listByWorker(workerId: string): readonly RunRecord[];

  listBySession(sessionId: string): readonly RunRecord[];

  listParkedAtGate(): readonly RunRecord[];
  listChildren(parentRunId: string): readonly RunRecord[];

  findByTrace(traceId: string): RunRecord | undefined;

  listByWorkflow(workflow: string): readonly RunRecord[];
  listStartedFrom(workflow: string): readonly Readonly<{ sourceRunId: string; workflow: string; itemId: string }>[];
  listActiveOwners(workflow: string): readonly Readonly<{ workerId: string; runId: string }>[];
  listPage(input: Readonly<{ workflow?: string; offset: number; limit: number }>): readonly RunRecord[];
  listNonTerminal(): readonly RunRecord[];
  listNotificationSourcePage(input: Readonly<{ offset: number; limit: number }>): readonly RunRecord[];
  countByTerminal(): Readonly<{ finished: number; active: number }>;

  listCurrentByWorkflow(workflow: string): readonly RunRecord[];
  listByPauseState(state: "requested" | "paused"): readonly RunRecord[];

  listWorkflows(): readonly string[];
  claimNext(input: unknown): RunClaimOutcome;

  claimEligible(input: unknown, admit?: (run: RunRecord) => void, eligible?: (run: RunRecord) => boolean): CanonicalRunClaimOutcome;
  renewClaim(input: unknown): RunHeartbeatOutcome;
  transition(input: unknown): RunUpdateOutcome;
  requeue(input: unknown): RunUpdateOutcome;
  resume(input: unknown): RunUpdateOutcome;
  updatePresentation(input: unknown): RunUpdateOutcome;
  requestCancellation(input: Readonly<{ runId: string; expectedVersion: number; now: string; errorSummary?: string; cancellationSource?: Readonly<{ commandId: string; rootRunId: string }> }>): RunUpdateOutcome;
  advanceRevision(input: Readonly<{ runId: string; expectedVersion: number; now: string }>): RunUpdateOutcome;
  setPause(input: unknown, accountingAuthorization?: object): RunUpdateOutcome;
  bumpPriority(input: unknown): RunUpdateOutcome;

  injectCheckpointPatches(input: unknown): RunUpdateOutcome;
}>;

type FailureRepository = Readonly<{
  get(failureId: string): FailureRecord | undefined;
  listByRun(runId: string): readonly FailureRecord[];
  listByRuns(runIds: readonly string[]): ReadonlyMap<string, readonly FailureRecord[]>;
  listByFingerprint(fingerprint: string): readonly FailureRecord[];
  countByFingerprint(fingerprint: string): number;
}>;


type DiagnosticBundleRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<DiagnosticBundle>;
  insertPrepared(input: unknown, publication: Readonly<{ publish(): DiagnosticBundle; committed(): void }>): ImmutableInsertResult<DiagnosticBundle>;
  get(bundleId: string): DiagnosticBundle | undefined;
  listByRun(runId: string): readonly DiagnosticBundle[];
  listAttachments(bundleId: string): readonly DiagnosticAttachmentStorageRecord[];
  findByArtifact(artifactId: string): readonly DiagnosticAttachmentStorageRecord[];

  listRetentionDue(now: string): readonly DiagnosticBundle[];

  purge(bundleId: string, now: string): z.infer<typeof DiagnosticPurgeDispositionSchema>;
}>;

type EvidenceReceiptRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<RunEvidenceReceipt>;
  get(receiptId: string): RunEvidenceReceipt | undefined;
  findByRun(runId: string): RunEvidenceReceipt | undefined;
  findByRuns(runIds: readonly string[]): ReadonlyMap<string, RunEvidenceReceipt>;
  listByRun(runId: string): readonly RunEvidenceReceipt[];
}>;

type DryRunScenarioResultRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<DryRunScenarioResult>;
  get(resultId: string): DryRunScenarioResult | undefined;
  list(): readonly DryRunScenarioResult[];
}>;

export type OperatorXlsxExportRepository = ReturnType<typeof createGeneratedArtifactRepository>["exports"];



type NotificationRepository = Readonly<{
  create(input: unknown): ImmutableInsertResult<NotificationRecord>;
  fold(input: unknown): NotificationRecordOutcome;
  updateState(input: unknown): NotificationRecord;
  get(notificationId: string): NotificationRecord | undefined;
  findByDedupe(actorId: string, dedupeFingerprint: string): NotificationRecord | undefined;
  listByActor(actorId: string, status?: unknown): readonly NotificationRecord[];
  collection(actorId: string, operation: NotificationCollectionOperation): NotificationCollectionTarget;
}>;




type RunResultRepository = Readonly<{
  getInitialSettlement(runId: string): Readonly<{ run: RunRecord; result: RunResultRecord }> | undefined;
  refreshedSettlementVersion(runId: string): number | undefined;
  getSettlement(runId: string, appliedVersion: number): Readonly<{ run: RunRecord; result: RunResultRecord }> | undefined;
  get(runId: string): RunResultRecord | undefined;
}>;


export type StartPlanRepository = Readonly<{
  create(input: unknown): ImmutableInsertResult<StartPlanRecord>;
  get(startPlanId: string): StartPlanRecord | undefined;
  consume(input: unknown): StartPlanConsumeOutcome;
}>;


export type WorkerPoolRepository = Readonly<{
  plan(input: unknown): WorkerPoolPlanOutcome;
  retireMember(input: unknown): WorkerPoolRecord;
  get(workflow: string): WorkerPoolRecord | undefined;
  list(): readonly WorkerPoolRecord[];
}>;


export type RunSessionRepository = Readonly<{
  list(): readonly RunSessionRecord[];
  setGrouping(sessionId: string, expectedVersion: number, groupInQueue: boolean): RunSessionRecord;

  insert(input: unknown): ImmutableInsertResult<RunSessionRecord>;
  get(sessionId: string): RunSessionRecord | undefined;
  listByWorkflow(workflow: string): readonly RunSessionRecord[];
}>;

type ArtifactOutboxRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<ArtifactOutboxStorageRecord>;
  get(outboxId: string): ArtifactOutboxStorageRecord | undefined;
  listPending(): readonly ArtifactOutboxStorageRecord[];
  markProjected(input: unknown): Readonly<{
    state: "acknowledged" | "already-projected";
    record: ArtifactOutboxStorageRecord;
  }>;
}>;

type ArtifactSinkHeadRepository = Readonly<{
  get(sinkId: string): ArtifactSinkHeadRecord | undefined;
  record(input: unknown): ArtifactSinkHeadRecord;
}>;

type IntakeManifestRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<z.infer<typeof IntakePlanManifestSchema>>;
  get(manifestId: string): z.infer<typeof IntakePlanManifestSchema> | undefined;
  findBySource(sourceSha256: string): readonly z.infer<typeof IntakePlanManifestSchema>[];
}>;

type IntakeSessionRepository = Readonly<{
  create(input: unknown): z.infer<typeof IntakeSessionSchema>;
  get(intakeSessionId: string): z.infer<typeof IntakeSessionSchema> | undefined;
  update(input: unknown): z.infer<typeof IntakeSessionSchema>;
  findActiveBySource(sourceSha256: string): readonly z.infer<typeof IntakeSessionSchema>[];
}>;


type OcrExtractionRepository = Readonly<{
  insert(input: unknown): ImmutableInsertResult<StoredOcrExtraction>;
  get(extractionId: string):
    StoredOcrExtraction | undefined;
  findBySource(sourceSha256: string): readonly StoredOcrExtraction[];
}>;


export type DuoCeremonyLeaseAcquireOutcome =
  | Readonly<{
    state: "acquired";
    lease: DuoCeremonyLeaseRecord;
    token: DuoCeremonyLeaseToken;
    tookOver: z.infer<typeof DuoCeremonyLeaseTakeoverSchema> | null;
  }>
  | Readonly<{ state: "held"; holder: DuoCeremonyLeaseRecord }>;

export type DuoCeremonyLeaseRepository = Readonly<{
  acquire(input: unknown): DuoCeremonyLeaseAcquireOutcome;
  release(input: Readonly<{ token: unknown; now: string }>): DuoCeremonyLeaseReleaseOutcome;
  get(credentialKey: string): DuoCeremonyLeaseRecord | undefined;
}>;

export type AuthorityRepositories = Readonly<{
  assistantModelPreference: ReturnType<typeof createAssistantModelPreferenceRepository>;
  assistantAuthorization: ReturnType<typeof createAssistantAuthorizationRepository>;
  assistantHistory: AssistantM1HistoryRepository;
  assistantProposals: AssistantProposalRepository;
  assistantChains: AssistantChainRepository;
  assistantRunWatches: RunWatchStore;
  assistantAppliedEdits: import("./assistant-applied-edits.js").AssistantAppliedEditRepository;
  timelineEvents: ReturnType<typeof createTimelineRepository>;
  runStateFacts: ReturnType<typeof createRunStateFacts> & {
    changes(after?: number): { position: number; failedStart?: boolean; runIds: readonly string[] | null; evidenceRunIds: readonly string[] };
    admit(runId: string, fact: RunAdmissionFact): void;
    step(runId: string, claim: RunClaimToken, fact: RunStepFact): void;
  };
  runs: RunRepository;
  failures: FailureRepository;
  runResults: RunResultRepository;
  diagnosticBundles: DiagnosticBundleRepository;
  evidenceReceipts: EvidenceReceiptRepository;
  dryRunScenarioResults: DryRunScenarioResultRepository;
  operatorXlsxExports: OperatorXlsxExportRepository;
  intakeSessions: IntakeSessionRepository;
  intakeManifests: IntakeManifestRepository;
  ocrExtractions: OcrExtractionRepository;
  confirmedTransactionSources: Parameters<typeof createTransactionHistory>[0]["confirmedTransactionSources"];
  failureResolution: ReturnType<typeof createFailureResolutionRepository>;
  startPlans: StartPlanRepository;
  duoCeremonyLeases: DuoCeremonyLeaseRepository;
  exclusiveSessionLeases: ReturnType<typeof createExclusiveSessionLeaseRepository>;
  ocrReviews: ReturnType<typeof createOcrReviewRepository>;
  workerPools: WorkerPoolRepository;
  workerSlots: ReturnType<typeof createWorkerSlotRepository>;
  runSessions: RunSessionRepository;
  deletedRuns: DeletedRunRepository;
  commands: CommandRepository;
  commandAudits: CommandAuditRepository;
  lifecycleJournal: RunLifecycleJournalRepository;
  dependencies: DependencyRepository;
  delegationManifests: ImmutableRepository<z.infer<typeof DelegationManifestSchema>> & Readonly<{
    listByParentRun(parentRunId: string): readonly z.infer<typeof DelegationManifestSchema>[];
  }>;
  gateResults: ImmutableRepository<z.infer<typeof GateResultRecordSchema>> & Readonly<{
    listByRun(runId: string): readonly z.infer<typeof GateResultRecordSchema>[];
  }>;
  runCheckpoints: RunCheckpointRepository;
  notifications: NotificationRepository;
  notificationPublications: ReturnType<typeof createNotificationMetadataRepositories>["notificationPublications"];
  notificationHealth: ReturnType<typeof createNotificationMetadataRepositories>["notificationHealth"];
  configSnapshots: ImmutableRepository<z.infer<typeof ConfigSnapshotRecordSchema>>;
  settingsCurrent: SettingsCurrentRepository;
  runtimeConfig: RuntimeConfigRepository;
  writeIntents: WriteIntentRepository;
  writeAttempts: Readonly<{
    get(recordKey: string): z.infer<typeof WriteAttemptRecordSchema> | undefined;
    latestForIntent(writeIntentId: string): z.infer<typeof WriteAttemptRecordSchema> | undefined;
    listByIntent(writeIntentId: string): readonly z.infer<typeof WriteAttemptRecordSchema>[];
  }>;
  generatedArtifacts: ReturnType<typeof createGeneratedArtifactRepository>;
  workbooks: WorkbookLibrary;
  artifactOutbox: ArtifactOutboxRepository;
  artifactSinkHeads: ArtifactSinkHeadRepository;
}>;
export type EarlierRunEvents = (runId: string, beforeCursor: number, each: (record: TimelineEventRecord) => void) => void;

export type RunSearchAuthorityPage = ReturnType<ReturnType<typeof createRunSearchIndex>["search"]>;
