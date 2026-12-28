import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../../rules/commands/commands.js";
import { createBulkReservationReads } from "../authority-repositories/command-journal.js";
import type { ArtifactRef } from "../../../../models/artifacts/artifacts.js";
import type { CredentialStore } from "../../../../models/config/credential-store.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { DirectoryIdentity } from "../../file-identity.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { AuthorityDatabase } from "../authority-database.js";
import type { AuthorityLifecycleHooks, AuthorityRepositories, AuthorityTerminalizationHooks, AuthorityWriteCommitHooks, SlowOperationHook } from "../authority-repositories.js";
import type { AuthorityConnection } from "../authority-repositories/connection.js";
import type { ActivityReadConnection, ActivityReadState, ApplicationActivity } from "./activity-reads.js";
import type { ChangePositionConnection, ChangePositionState } from "./change-position.js";
import type { CrashRecoveryConnection } from "./crash-recovery.js";
import type { bindTerminalResultProof } from "./execution-binding.js";
import type { HistoryLaneConnection, HistoryLaneState } from "./history-lanes.js";
import type { NativeClosure, NativeClosureState } from "./native-closure.js";
import type { NativeOpenPurpose, ObservedOpen, openNativeHandle, ReadLaneImage } from "./native-open.js";
import { createNativeRows } from "./native-rows.js";
import type { LogoutCustody } from "./pending-logout-custody.js";
import type { ProfileCustodyConnection } from "./profile-custody.js";
import type { QueueDayReadConnection } from "./queue-day-reads.js";
import type { ReadSnapshotConnection, ReadSnapshotState } from "./read-snapshots.js";
import type { RunDeletionFileConnection } from "./run-deletion-files.js";
import type { RunSummaryReadConnection, getRunSummaries } from "./run-summary-reads.js";
import type { TerminalizationConnection } from "./run-terminalization.js";
import type { bindLifecycleLookups, RowPorts } from "./session-repositories.js";
import type { StoredTerminalDependencyConnection } from "./stored-terminal-dependencies.js";
import type { ExecutionProofConnection } from "./terminal-evidence-checks.js";
import type { TerminalResultWriter } from "./terminal-result-rows.js";
import type { TransactionConnection, TransactionState } from "./transaction-scope.js";
import type { WriteConfirmationConnection } from "./write-confirmations.js";

export type AuthorityOpenSettings = Readonly<{
  clock: Clock;
  writeCommitHooks?: AuthorityWriteCommitHooks;
  terminalizationHooks?: AuthorityTerminalizationHooks;
  lifecycleHooks?: AuthorityLifecycleHooks;
  credentials?: CredentialStore;
  purpose?: NativeOpenPurpose;
  slowOperation?: SlowOperationHook;
  laneImage?: ReadLaneImage;
  observed?: ObservedOpen;
}>;

export type OpenedAuthority = ReturnType<typeof openNativeHandle>;

export type SessionOwner = Readonly<{
  owner: AuthorityDatabase;
  repositories(): AuthorityRepositories;
  withAuthorityTransaction: AuthorityDatabase["withAuthorityTransaction"];
  withAuthorityReadSnapshot: AuthorityDatabase["withAuthorityReadSnapshot"];
  afterAuthorityCommit: AuthorityDatabase["afterAuthorityCommit"];
  getMeta: AuthorityDatabase["getMeta"];
  changeKey: AuthorityDatabase["changeKey"];
  capturedChangeKey: ChangePositionConnection["capturedKey"];
  pollCapturedChangeKey: ChangePositionConnection["pollCapturedKey"];
  readManagedArtifactReferences(candidate?: ArtifactRef): readonly ArtifactRef[];
  readApplicationActivity(): ApplicationActivity;
  readQueueDayCounts: QueueDayReadConnection["readCounts"];
  holdCheckpointCustody(): () => void;
  assistantEpoch(): number;
  repositoryConnection(): AuthorityConnection;
  peerReadSnapshot(owner: AuthorityDatabase): ReadSnapshotConnection;
  openHistoryReader: HistoryLaneConnection["openReader"];
  openObservedHistoryReader: HistoryLaneConnection["openObservedReader"];
}>;

export type AuthoritySession = SessionOwner & RowPorts & {
  admission: RuntimeAdmission;
  admitMutation(): void;
  assertOpen(): void;
  now(): string;
  clock: Clock;
  database: OpenedAuthority["database"];
  path: string;
  openMode: OpenedAuthority["options"]["openMode"];
  openedFileIdentity: DirectoryIdentity | undefined;
  nativeClosureState: NativeClosureState;
  nativeClosure: NativeClosure;
  nativeRows: ReturnType<typeof createNativeRows>;
  activityState: ActivityReadState;
  activityReadConnection: ActivityReadConnection;
  changePosition: ChangePositionState;
  changePositionConnection: ChangePositionConnection;
  historyLanes: HistoryLaneState;
  historyLaneConnection: HistoryLaneConnection;
  logoutCustody: LogoutCustody;
  profileCustodyConnection: ProfileCustodyConnection;
  queueReadConnection: QueueDayReadConnection;
  readSnapshotConnection: ReadSnapshotConnection;
  readSnapshotState: ReadSnapshotState;
  transactionConnection: TransactionConnection;
  transactionState: TransactionState;
  executionProofConnection: ExecutionProofConnection;
  terminalResultWriter: TerminalResultWriter;
  terminalResultProof: ReturnType<typeof bindTerminalResultProof>;
  storedTerminalDependencyConnection: StoredTerminalDependencyConnection;
  crashRecoveryConnection: CrashRecoveryConnection;
  terminalizationConnection: TerminalizationConnection;
  runDeletionFileConnection: RunDeletionFileConnection;
  writeConfirmationConnection: WriteConfirmationConnection;
  runSummaryConnection: RunSummaryReadConnection;
  lifecycleLookups: ReturnType<typeof bindLifecycleLookups>;
  getRunSummaries(): ReturnType<typeof getRunSummaries>;
  credentialCommandIds(commandId: string): boolean;
  slowOperation: SlowOperationHook | undefined;
  writeCommitHooks: AuthorityWriteCommitHooks | undefined;
  terminalizationHooks: AuthorityTerminalizationHooks | undefined;
  lifecycleHooks: AuthorityLifecycleHooks | undefined;
};

export type SessionReader<Keys extends keyof AuthoritySession> = () => Pick<AuthoritySession, Keys>;

export function stoppedLayoutRecordReader(database: OpenedAuthority["database"]) {
  return createNativeRows(database, () => { throw new Error("fixed-layout-source-read-only-required"); }).readRecord;
}

export function stoppedLayoutCommandReserved(database: OpenedAuthority["database"], command: { commandId: string; auditId: string }) {
  const read = stoppedLayoutRecordReader(database);
  const reservations = createBulkReservationReads({ prepare: database.prepare.bind(database), savepointRollbacks: () => 0 });
  return read("commands", command.commandId, CommandRequestSchema) !== undefined
    || read("command_audits", command.auditId, CommandAuditRecordSchema) !== undefined
    || reservations.parentsOf(command.commandId).length !== 0;
}
