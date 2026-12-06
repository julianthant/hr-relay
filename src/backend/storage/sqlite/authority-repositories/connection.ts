import type { z } from "zod";
import type { AuthorityTableName, RunRecordRefusal, TableName } from "../../../../models/config/authority.js";
import type { ConfirmationPublication } from "../../../../models/events/confirmed-operation.js";
import type { StoredAuthorityCommandRecordSchema } from "../../../../rules/commands/commands.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunClaimToken } from "../../../../models/run/worker.js";
import type { DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { WriteAttemptRecord, WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteEvent } from "../../../../rules/write-safety/write-transitions.js";
import type { DuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { changeLogHighWater, readAuthorityChanges } from "../authority-change-admission.js";
import type { AuthorityRepositories, ImmutableInsertResult } from "../authority-repositories.js";
import type {
  assertConfirmationPublication, assertRefreshedReceiptSettlement, assertTerminalEvidenceOwner, authenticatedPublicationDeletion, readConfirmationPublication,
  readDelegationRefreshCommands, readTimelineRun,
} from "../authority-run-evidence.js";
import type { insertNativeCommand, settleNativeCommand } from "../command-record-row.js";
import type {
  assertDelegationReplacement, authenticateDelegationDependency, authenticateDelegationGroup, authenticateDescendantHome, childTerminalSettlement, currentDelegationManifests,
  DelegationAuthenticationMemo, delegationEdgeForChild, lifecycleChildEdge, prepareDelegationRetry, readDelegationCancellation, readDelegationEvidence,
  readDelegationReadiness, readDelegationWait, readDelegationWaitState, readQueueParents, retainedDelegationManifests,
} from "../delegation-authority.js";
import type { admitDelegationRefresh, settleDelegationRefresh } from "../delegation-refresh.js";
import type { NativeOrdinaryTable } from "../native-record-row.js";
import type { continuationDelegationGroups } from "../run-continuation-delegation.js";
import type { readRunSettlementRow } from "../run-settlement-row.js";
import type { appendRunStateFact, createRunStateFacts } from "../run-state-facts.js";
import type { countActivityConfirmations, selectTransactions } from "../transaction-selection.js";
import type { applyWriteTransition, PermanentWriteResolution } from "../write-commit-contracts.js";

type SqlParameter = string | number | null;
type RunSettlement = NonNullable<ReturnType<AuthorityRepositories["runResults"]["getSettlement"]>>;
type LifecycleJournal = AuthorityRepositories["lifecycleJournal"];
type JournalCommand = ReturnType<LifecycleJournal["getCommand"]>;
type JournalAudit = ReturnType<LifecycleJournal["findAuditByCommand"]>;
type DelegationInvocations = ReturnType<LifecycleJournal["listDelegationInvocations"]>;
type Dependencies = AuthorityRepositories["dependencies"];
type WriteExpectation = Readonly<{ generation?: number; version?: number }>;

/** One lifecycle command of a read snapshot's batch, with the stored values the journal selects on. */
export type LifecycleLookupRow = Readonly<{
  commandId: string; operation: string; targetId: string | null;
  requestRunId: string | null; resultRunId: string | null; resultKind: string | null;
  version: number | null; continuationKind: string | null;
  sourceCommandId: string | null; continuationOwnerRunId: string | null;
  manifestId: string | null; cancellationKind: string | null;
  lifecycleState: string | null; gateId: string | null; currentNodeKind: string | null;
  claimGeneration: number | null; expectedVersion: number | null;
  row: unknown;
}>;
/** `Read` with its database argument already bound. */
type Bound<Read> = Read extends (database: never, ...rest: infer Rest) => infer Result ? (...rest: Rest) => Result : never;

/** Readers that need the native handle, bound by the coordinator so repositories never hold it. */
export interface AuthorityNativeReads {
  readonly appendRunStateFact: Bound<typeof appendRunStateFact>;
  readonly assertConfirmationPublication: Bound<typeof assertConfirmationPublication>;
  readonly assertRefreshedReceiptSettlement: Bound<typeof assertRefreshedReceiptSettlement>;
  readonly assertTerminalEvidenceOwner: Bound<typeof assertTerminalEvidenceOwner>;
  readonly authenticatedPublicationDeletion: Bound<typeof authenticatedPublicationDeletion>;
  readonly changeLogHighWater: Bound<typeof changeLogHighWater>;
  readonly countActivityConfirmations: Bound<typeof countActivityConfirmations>;
  readonly insertNativeCommand: Bound<typeof insertNativeCommand>;
  readonly readAuthorityChanges: Bound<typeof readAuthorityChanges>;
  readonly readConfirmationPublication: Bound<typeof readConfirmationPublication>;
  readonly readDelegationRefreshCommands: Bound<typeof readDelegationRefreshCommands>;
  readonly readRunSettlementRow: Bound<typeof readRunSettlementRow>;
  readonly readTimelineRun: Bound<typeof readTimelineRun>;
  readonly selectTransactions: Bound<typeof selectTransactions>;
  readonly settleNativeCommand: Bound<typeof settleNativeCommand>;
  readonly runCheckpoints: Omit<AuthorityRepositories["runCheckpoints"], "insert">;
  readonly runStateFacts: ReturnType<typeof createRunStateFacts>;
}

/** The delegation authenticators and the cross-repository reads they need, bound by the coordinator to its own repositories. */
export interface AuthorityDelegationOperations {
  readonly admitDelegationRefresh: Bound<typeof admitDelegationRefresh>;
  readonly assertDelegationReplacement: Bound<typeof assertDelegationReplacement>;
  readonly authenticateDelegationDependency: Bound<typeof authenticateDelegationDependency>;
  readonly authenticateDelegationGroup: Bound<typeof authenticateDelegationGroup>;
  readonly continuationDelegationGroups: Bound<typeof continuationDelegationGroups>;
  readonly currentDelegationManifests: Bound<typeof currentDelegationManifests>;
  readonly delegationEdgeForChild: Bound<typeof delegationEdgeForChild>;
  readonly lifecycleChildEdge: Bound<typeof lifecycleChildEdge>;
  readonly prepareDelegationRetry: Bound<typeof prepareDelegationRetry>;
  readonly readDelegationCancellation: Bound<typeof readDelegationCancellation>;
  readonly readDelegationEvidence: Bound<typeof readDelegationEvidence>;
  readonly readDelegationReadiness: Bound<typeof readDelegationReadiness>;
  readonly readDelegationWait: Bound<typeof readDelegationWait>;
  readonly readDelegationWaitState: Bound<typeof readDelegationWaitState>;
  readonly readQueueParents: Bound<typeof readQueueParents>;
  readonly retainedDelegationManifests: Bound<typeof retainedDelegationManifests>;
  readonly settleDelegationRefresh: Bound<typeof settleDelegationRefresh>;
  childTerminalSettlement(child: RunRecord): ReturnType<typeof childTerminalSettlement>;
  /** The delegation evidence a continued run carries for one node and edge. */
  continuedDelegation(envelope: RunRecord["envelope"], nodeId: string, edgeId: string): ReturnType<Dependencies["continuedEvidence"]>;
  readonly getRun: AuthorityRepositories["runs"]["get"];
  readonly getCommand: AuthorityRepositories["commands"]["get"];
  readonly lifecycleJournal: Pick<LifecycleJournal, "findAuditByCommand" | "getCommand" | "insertAudit" | "insertCommand">;
  /** Whether `repositories` is this database's own repository object. */
  isOwnAuthority(repositories: AuthorityRepositories): boolean;
}

/** The run, worker slot and command reads the write fence and the parked-write recheck need, bound by the coordinator. */
export interface AuthorityWriteReads {
  readRun(runId: string): RunRecord | undefined;
  readonly workerSlot: AuthorityRepositories["workerSlots"]["get"];
  /** Whether a descendant run's worker slot still proves its home workflow. */
  authenticDescendantHome(run: RunRecord, homeWorkflow: string): ReturnType<typeof authenticateDescendantHome>;
  assertCurrentExecution(runId: string, claim: RunClaimToken): void;
  readonly getCommand: AuthorityRepositories["commands"]["get"];
  readonly getCommandAudit: AuthorityRepositories["commandAudits"]["get"];
}

/** Write intent and attempt row I/O with the fence checks, shared by the write repositories and the coordinator's commits. */
export interface AuthorityWriteRows {
  requireAttempt(writeAttemptId: string): WriteAttemptRecord;
  readWrite(writeIntentId: string, expected: WriteExpectation): Readonly<{ intent: WriteIntentRecord; attempt: WriteAttemptRecord | undefined }>;
  transitionWrite(writeIntentId: string, expected: WriteExpectation, event: WriteEvent): ReturnType<typeof applyWriteTransition>;
  fenceRefusal(intent: Extract<WriteIntentRecord, { status: "attempting" }>, claim: RunClaimToken): RunRecordRefusal | undefined;
  /** The refusal as a resolution; a lost owner's refusal throws so its savepoint unwinds. */
  refuseFence(refusal: RunRecordRefusal): PermanentWriteResolution;
  unwindLostFence(work: () => PermanentWriteResolution): PermanentWriteResolution;
  assertBusinessAdmission(intent: WriteIntentRecord): void;
  findPermanent(system: string, idempotencyKey: string): WriteIntentRecord | undefined;
  listByBusinessKey(system: unknown, digest: unknown): readonly WriteIntentRecord[];
  insertIntent(record: WriteIntentRecord): void;
  insertAttempt(record: WriteAttemptRecord): void;
  replaceIntent(record: WriteIntentRecord, publication?: ConfirmationPublication): void;
  replaceAttempt(record: WriteAttemptRecord): void;
}

interface AuthorityStatement {
  all(...parameters: SqlParameter[]): readonly unknown[];
  get(...parameters: SqlParameter[]): unknown;
  run(...parameters: SqlParameter[]): Readonly<{ changes: number | bigint }>;
}

export interface AuthorityConnection {
  readonly admission: RuntimeAdmission;
  readonly nativeReads: AuthorityNativeReads;
  now(): Date;
  prepare(sql: string): AuthorityStatement;
  readRecord<Schema extends z.ZodType>(table: TableName, key: string, schema: Schema): z.output<Schema> | undefined;
  parseNativeRow<Schema extends z.ZodType>(table: NativeOrdinaryTable, row: unknown, schema: Schema): z.output<Schema>;
  authorityWrite<Outcome extends Readonly<{ result: unknown; changes: number }>>(
    table: AuthorityTableName,
    operation: () => Outcome,
  ): Outcome["result"];
  insertSimpleRecord<Schema extends z.ZodType>(
    table: "gate_results" | "run_delegations" | "settings_snapshots",
    insert: Readonly<{ key: string; input: unknown; schema: Schema; createdAt: string }>,
  ): ImmutableInsertResult<z.output<Schema>>;
  withAuthorityTransaction<Result>(work: () => Result): Result;
  withReadSnapshot<Result>(read: () => Result): Result;
  validateExternalQuerySources(): void;
  /** Reads one settlement through the projection snapshot's row memo when one is open. */
  readProjectedSettlement(key: string, read: () => RunSettlement | undefined): RunSettlement | undefined;
  /** Reads one command or audit through the projection snapshot's row memo when one is open. */
  readProjectedCommand(key: string, read: () => JournalCommand): JournalCommand;
  readProjectedAudit(key: string, read: () => JournalAudit): JournalAudit;
  /** A read snapshot's lifecycle commands for one run or manifest; undefined when the journal must use its indexed lookups. */
  projectedLifecycleRows(key: string, index?: "run" | "manifest"): readonly LifecycleLookupRow[] | undefined;
  /** Reads one delegation invocation list through the locked operation's memo. */
  readDelegationInvocations(key: string, read: () => DelegationInvocations): DelegationInvocations;
  /** Authenticates one delegation group through the locked operation's memo. */
  readDelegationGroup: Dependencies["authenticateGroup"];
  /** Reads one parent's delegation wait through the read snapshot's memo. */
  readDelegationWaitState(run: RunRecord | string): ReturnType<Dependencies["waitState"]>;
  /** The open read snapshot's delegation authentications; undefined outside a snapshot. */
  delegationSnapshotMemo(): DelegationAuthenticationMemo | undefined;
  readonly delegation: AuthorityDelegationOperations;
  readonly writeReads: AuthorityWriteReads;
  readonly writeRows: AuthorityWriteRows;
  /** Marks the open authority transaction as having changed rows outside `authorityWrite`. */
  markAuthorityDirty(): void;
  /** Stores a changed run over its current row. */
  updateRunRow(run: RunRecord): void;
  /** The open transaction's mode; undefined outside a transaction. */
  transactionMode(): "authority" | "projection" | "read" | undefined;
  /** The stored `commands` row, undecoded. */
  readCommandRow(commandId: string): unknown;
  /** Whether the credential store has already issued this command identity. */
  ownsCredentialCommandId(commandId: string): boolean;
  /** The command journal's identity admission, bound so the lifecycle journal shares it. */
  assertCommandIdentity(record: z.infer<typeof StoredAuthorityCommandRecordSchema>, parentCommandId?: string): void;
  afterAuthorityCommit(publish: () => void): void;
  repositories(): Pick<AuthorityRepositories, "notifications" | "workerSlots">;
  /** The coordinator's timeline append, so a repository that records an event holds no other timeline operation. */
  appendTimelineEvent: AuthorityRepositories["timelineEvents"]["append"];
  mintCeremonyToken(lease: Pick<DuoCeremonyLeaseRecord, "credentialKey" | "generation" | "holder" | "expiresAt">): DuoCeremonyLeaseToken;
  retireCeremonyToken(token: DuoCeremonyLeaseToken): void;
}
