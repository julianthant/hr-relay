import { stoppedProfileOwnsCredentialCommand } from "../../configuration/protected-settings-upgrade.js";
import { assertCredentialStoreOwner } from "../../configuration/credential-store.js";
import { CredentialContextRequiredError } from "../authority-errors.js";
import { bindChangePositionConnection, bindChanges } from "./change-position.js";
import { bindReadSnapshotConnection, bindTransactionConnection } from "./connection-scopes.js";
import { bindCustody, bindProfileCustodyConnection } from "./profile-custody.js";
import { bindActivityReadConnection, bindDashboard, bindQueueReadConnection, bindRunSummaryConnection } from "./dashboard-binding.js";
import { bindCrashRecoveryConnection, bindExecutionProofConnection, bindRunLifecycle,
  bindStoredTerminalDependencyConnection, bindTerminalizationConnection, bindTerminalResultProof, bindTerminalResultWriter } from "./execution-binding.js";
import { bindHistory, bindHistoryLaneConnection } from "./history-lanes.js";
import { assertNativeOpen, bindBackup, bindNativeClosure, bindShutdownDiagnostics } from "./native-closure.js";
import { bindLogout, type LogoutOpens } from "./pending-logout.js";
import { assertOpenDatabaseBinding, completeNativeOpen } from "./native-open.js";
import { createNativeRows } from "./native-rows.js";
import { bindRunDeletionFileConnection } from "./run-deletion-files.js";
import { getRunSummaries } from "./run-summary-reads.js";
import type { AuthorityOpenSettings, AuthoritySession, OpenedAuthority, SessionOwner } from "./session.js";
import { bindLifecycleLookups, bindRowPorts } from "./session-repositories.js";
import { authorityWrite } from "./transaction-scope.js";
import { bindWriteConfirmationConnection, bindWrites } from "./write-confirmations.js";

function credentialCommandIds(opened: OpenedAuthority, { purpose, credentials }: AuthorityOpenSettings): AuthoritySession["credentialCommandIds"] {
  const { admission } = opened;
  return commandId => {
    if (purpose === "stopped-startup-recovery") return stoppedProfileOwnsCredentialCommand(admission, "startup-recovery", commandId);
    if (purpose === "stopped-logout-settlement" || purpose === "stopped-layout-target") return stoppedProfileOwnsCredentialCommand(admission, purpose === "stopped-layout-target" ? "layout" : "logout", commandId);
    if (credentials === undefined) throw new CredentialContextRequiredError();
    assertCredentialStoreOwner(credentials, admission);
    return credentials.ownsCommandId(commandId);
  };
}

function bindNativeSession(
  opened: OpenedAuthority, settings: AuthorityOpenSettings, session: () => AuthoritySession,
): Pick<AuthoritySession, "admission" | "admitMutation" | "assertOpen" | "clock" | "credentialCommandIds" | "database"
  | "nativeClosure" | "nativeClosureState" | "nativeRows" | "now" | "openedFileIdentity" | "openMode" | "path" | "slowOperation"
  | "writeCommitHooks" | "terminalizationHooks" | "lifecycleHooks"> {
  const { admission, admitMutation, database, options } = opened;
  const { clock, lifecycleHooks, slowOperation, terminalizationHooks, writeCommitHooks } = settings;
  const nativeClosure = bindNativeClosure(session);
  return {
    admission, admitMutation, database, clock, lifecycleHooks, slowOperation, terminalizationHooks, writeCommitHooks,
    nativeClosure, nativeClosureState: { closed: false, optimizeOnClose: settings.purpose === "profile-initialization" },
    nativeRows: createNativeRows(database, (table, operation) => authorityWrite(session().transactionConnection, table, operation)),
    path: options.path, openMode: options.openMode, openedFileIdentity: undefined,
    credentialCommandIds: credentialCommandIds(opened, settings),
    now: () => clock.now().toISOString(),
    assertOpen: () => {
      assertNativeOpen(nativeClosure);
      assertOpenDatabaseBinding(database, admission);
    },
  };
}

export function bindAuthoritySession(opened: OpenedAuthority, settings: AuthorityOpenSettings, owner: SessionOwner): AuthoritySession {
  const access = (): AuthoritySession => session;
  const runSummaryConnection = bindRunSummaryConnection(access);
  const session: AuthoritySession = {
    ...owner,
    ...bindNativeSession(opened, settings, access),
    ...bindRowPorts(access),
    activityState: { runPage: false },
    changePosition: {},
    historyLanes: { cursorOffset: 0, checkpointCustodians: 0, readSources: new Set() },
    logoutCustody: { publication: undefined, batch: undefined },
    readSnapshotState: {
      validatedExternalDataVersion: undefined, snapshotExternalDataVersion: undefined, projectionRowReads: undefined,
      lastChangePruneMs: undefined, temporaryProjectionChanges: 0,
    },
    transactionState: {
      depth: 0, mode: undefined, savepointSequence: 0, savepointRollbacks: 0, dirty: false, commitCallbacks: [],
      logPublisher: undefined, debugAppendsOwnedByLogWriter: false, slowDepth: 0,
    },
    activityReadConnection: bindActivityReadConnection(access),
    changePositionConnection: bindChangePositionConnection(access),
    historyLaneConnection: bindHistoryLaneConnection(access),
    lifecycleLookups: bindLifecycleLookups(access),
    profileCustodyConnection: bindProfileCustodyConnection(access),
    queueReadConnection: bindQueueReadConnection(access),
    readSnapshotConnection: bindReadSnapshotConnection(access),
    transactionConnection: bindTransactionConnection(access),
    executionProofConnection: bindExecutionProofConnection(access),
    terminalResultWriter: bindTerminalResultWriter(access),
    terminalResultProof: bindTerminalResultProof(access),
    storedTerminalDependencyConnection: bindStoredTerminalDependencyConnection(access),
    crashRecoveryConnection: bindCrashRecoveryConnection(access),
    terminalizationConnection: bindTerminalizationConnection(access),
    runDeletionFileConnection: bindRunDeletionFileConnection(access),
    writeConfirmationConnection: bindWriteConfirmationConnection(access),
    runSummaryConnection,
    getRunSummaries: () => getRunSummaries(runSummaryConnection),
  };
  return session;
}

export function bindAuthorityFacets(session: AuthoritySession, logout: LogoutOpens) {
  const access = () => session;
  return {
    changes: bindChanges(access), dashboard: bindDashboard(access),
    custody: { ...bindCustody(access), reclaimShutdownDiagnostics: bindShutdownDiagnostics(access) },
    runLifecycle: bindRunLifecycle(access), writes: bindWrites(access), logout: bindLogout(access, logout),
    history: bindHistory(access), backup: bindBackup(access),
  } as const;
}

export function completeAuthoritySession(session: AuthoritySession, opened: OpenedAuthority, { laneImage, observed }: Pick<AuthorityOpenSettings, "laneImage" | "observed">): void {
  const proof = completeNativeOpen(opened, {
    clock: session.clock, laneImage, observed, holdCheckpointCustody: () => { session.holdCheckpointCustody(); },
  });
  session.openedFileIdentity = proof.fileIdentity;
  session.historyLanes.readLanePosition = proof.readLanePosition;
  session.changePosition.reader = proof.reader;
  session.nativeClosureState.startupOwner = proof.startupOwner;
  session.readSnapshotState.validatedExternalDataVersion = proof.validatedExternalDataVersion;
}
