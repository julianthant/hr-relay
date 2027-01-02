import { isWorkerExecutionLost } from "../../../../rules/write-safety/write-claim.js";
import { assertLogoutBatchPreimage, publishLogoutBatchPostimage } from "./pending-logout-custody.js";
import { prepareChangeLogCommit, validateExternalQuerySources, withReadSnapshot, type ReadSnapshotConnection } from "./read-snapshots.js";
import { beginSlowOperation, type TransactionConnection } from "./transaction-scope.js";
import { assertNativeAdmissionLive, failNativeClosure } from "./native-closure.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import type { SessionReader } from "./session.js";

export function bindReadSnapshotConnection(session: SessionReader<"assertOpen" | "changePosition" | "clock" | "database" | "delegationReads" | "getMeta" | "historyLanes" | "lifecycleLookups" | "nativeClosure" | "peerReadSnapshot" | "readSnapshotState" | "transactionConnection" | "transactionState" | "withAuthorityReadSnapshot">): ReadSnapshotConnection {
  return {
    database: () => session().database,
    get state() { return session().readSnapshotState; },
    get transactions() { return session().transactionState; },
    historyOwner: () => {
      const owner = session().historyLanes.owner;
      return owner === undefined ? undefined : session().peerReadSnapshot(owner);
    },
    withAuthorityReadSnapshot: read => session().withAuthorityReadSnapshot(read),
    authorityGeneration: () => session().getMeta().authorityGeneration,
    changeReader: () => session().changePosition.reader,
    assertOpen: () => session().assertOpen(),
    assertAdmissionLive: () => assertNativeAdmissionLive(session().nativeClosure),
    isOwnerLost: isWorkerExecutionLost,
    failNativeClosure: errors => failNativeClosure(session().nativeClosure, errors),
    clock: () => session().clock,
    beginSlowOperation: name => beginSlowOperation(session().transactionConnection, name),
    openDelegationSnapshot: () => { session().delegationReads.openSnapshot(); },
    closeDelegationSnapshot: () => { session().delegationReads.closeSnapshot(); },
    resetLifecycleLookups: () => { session().lifecycleLookups.reset(); },
  };
}

export function bindTransactionConnection(session: SessionReader<"admission" | "admitMutation" | "assertOpen" | "changePosition" | "clock" | "database" | "delegationReads" | "getMeta" | "historyLanes" | "logoutCustody" | "nativeClosure" | "now" | "owner" | "path" | "readSnapshotConnection" | "readSnapshotState" | "repositoryConnection" | "slowOperation" | "transactionState">): TransactionConnection {
  return {
    database: () => session().database,
    get state() { return session().transactionState; },
    get readState() { return session().readSnapshotState; },
    historyOwned: () => session().historyLanes.owner !== undefined,
    assertOpen: () => session().assertOpen(),
    admitMutation: () => session().admitMutation(),
    store: () => ({ admission: session().admission, path: session().path }),
    failNativeClosure: errors => failNativeClosure(session().nativeClosure, errors),
    isOwnerLost: isWorkerExecutionLost,
    readSnapshot: read => withReadSnapshot(session().readSnapshotConnection, read),
    validateSources: (mode, search) => validateExternalQuerySources(session().readSnapshotConnection, mode, search),
    now: () => session().now(),
    clock: () => session().clock,
    slowOperation: () => session().slowOperation,
    authorityGeneration: () => session().getMeta().authorityGeneration,
    guardLogoutPreimage: () => {
      const { logoutCustody, path, database } = session();
      if (logoutCustody.batch !== undefined) {
        assertLogoutBatchPreimage(logoutCustody.batch, path,
          () => inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION).authorityContentFingerprint);
      }
    },
    publishLogoutPostimage: () => {
      const { logoutCustody, owner, path, database, assertOpen } = session();
      if (logoutCustody.batch !== undefined) {
        const idleLogout = publishLogoutBatchPostimage({ custody: logoutCustody, database: owner, path }, logoutCustody.batch,
          () => inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION).authorityContentFingerprint);
        assertOpen();
        return idleLogout;
      }
      return undefined;
    },
    prepareChangeLogCommit: (mode, search, insideVersion) => prepareChangeLogCommit(session().readSnapshotConnection, mode, search, insideVersion),
    hasChangeReader: () => session().changePosition.reader !== undefined,
    closeTransactionReads: () => {
      session().delegationReads.closeTransaction();
      session().repositoryConnection().bulkReservations.forget();
    },
  };
}
