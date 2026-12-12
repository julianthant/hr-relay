import { join } from "node:path";
import { LogoutOperationSchema, type LogoutOperation } from "../../../../models/profiles/profile.js";
import { runClaim } from "../../../../models/run/record.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../../models/run/worker.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { capturedInstantClock, type Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { inspectStoppedStore, storeOwner } from "../../admission/stopped-store-witness.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { sameDirectory, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { stoppedLogoutAuthorityFileWitnesses } from "../../maintenance/existing-data-backup-files.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { inspectNativeAuthority, type NativeInspection } from "../authority-inspection.js";
import type { AuthorityRepositories, PendingLogoutServices } from "../authority-repositories.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { createLogoutContext, publishPendingLogout, type LogoutContext, type LogoutCustody, type LogoutInspection, assertPendingLogoutCompletion, assertPendingLogoutPublication, capturePendingLogoutSource } from "./pending-logout-custody.js";
import type { SessionReader } from "./session.js";

type OpenLogoutInspection = (admission: RuntimeAdmission, path: string, clock: Clock) => {
  database: AuthorityDatabase;
  custody: Pick<LogoutCustody, "cold">;
  inspect(): NativeInspection;
};

type OpenLogoutSettlement = (admission: RuntimeAdmission, path: string, clock: Clock) => {
  database: AuthorityDatabase;
  custody: Pick<LogoutCustody, "batch" | "publication">;
};

type LogoutSource = Readonly<{
  admission: RuntimeAdmission;
  clock: Clock;
  custody: LogoutCustody;
  database: AuthorityDatabase;
  fileIdentity: DirectoryIdentity | undefined;
  path: string;
  inspectOpen(): NativeInspection;
  openInspection: OpenLogoutInspection;
  openSettlement: OpenLogoutSettlement;
  readInventory: typeof AuthorityDatabase.stopped.readProfileMaintenanceInventory;
}>;

type LogoutRequest = Readonly<{
  machine: RuntimeAdmission;
  input: LogoutOperation;
  services: PendingLogoutServices;
}>;

type AdmittedLogout = Readonly<{
  operation: LogoutOperation;
  lifetime: RuntimeLifetimeLock;
  cold: LogoutCustody["cold"];
  path: string;
}>;

type LogoutResources = {
  restore?: OfflineMaintenanceOperation;
  admission?: RuntimeAdmission;
  inspection?: LogoutInspection;
  database?: AuthorityDatabase;
};

export async function resumePendingLogout(
  { machine, input, services }: LogoutRequest, clock: Clock, openInspection: OpenLogoutInspection,
): Promise<LogoutContext> {
  const operation = LogoutOperationSchema.parse(input), lifetime = machine.lifetime;
  machine.machine.assertColdPendingLogout(operation);
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-cold-controller-required");
  await lifetime.awaitOwnedChildrenClosed(); machine.machine.assertColdPendingLogout(operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-logout-cold-controller-required");
  const restore = lifetime.beginOfflineMaintenance(context.workspace);
  let owner: RuntimeAdmission | undefined, admission: RuntimeAdmission | undefined, copy: RuntimeAdmission | undefined;
  let database: AuthorityDatabase | undefined, snapshot: LogoutInspection["snapshot"] | undefined;
  try {
    machine.machine.assertColdPendingLogout(operation);
    owner = machine.profiles.admitProfileSettlement(operation.operationId);
    admission = machine.logout.forStoppedLogoutSettlement(owner, operation, restore);
    const path = join(admission.stateRoot, "state.db");
    const inspection = admission.logout.capturePendingLogoutSnapshot(); snapshot = inspection.snapshot; copy = inspection.admission;
    const target = openInspection(copy, snapshot.path, clock);
    database = target.database;
    target.custody.cold = { machine, operationId: operation.operationId, admission, restore, sourcePath: path, owner, inspection };
    const stopped = await database.logout.settlePendingLogout(machine, operation, services);
    return stopped;
  } catch (error) {
    const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], { admission: { machine, owner, admission, copy }, database, snapshot, restore });
    machine.retainSourceClosure(failure); retainUnprovedSourceOwners(failure, { admission: { machine, owner, admission, copy }, database, snapshot, restore });
    throw failure;
  }
}

function assertLogoutSourceAdmission(source: LogoutSource, machine: RuntimeAdmission, admitted: AdmittedLogout): void {
  const { operation, cold } = admitted;
  try {
    if (cold === undefined) source.admission.logout.assertPendingLogoutNativeClose(machine, operation);
    else if (cold.machine !== machine || cold.operationId !== operation.operationId) throw new Error("profile-logout-cold-owner-changed");
    else machine.machine.assertColdPendingLogout(operation);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { source.admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: source.admission, database: source.database }); }
    throw error;
  }
  if (cold === undefined && (source.fileIdentity === undefined || !sameDirectory(source.fileIdentity, operation.source.database))) throw new Error("profile-logout-native-source-changed");
}

function inspectLogoutFile(admission: RuntimeAdmission, path: string): NativeInspection {
  return withAuthorityDatabaseReadOnly(admission, path, native => inspectNativeAuthority(native, CURRENT_AUTHORITY_SCHEMA_VERSION));
}

function assertLogoutSourceFile(path: string, operation: LogoutOperation): void {
  const source = fileStatus(path);
  if (!sameDirectory({ device: source.dev, inode: source.ino }, operation.source.database)) throw new Error("profile-logout-native-source-changed");
}

function assertCopiedLogoutSource(
  copied: NativeInspection, observed: NativeInspection, stateRoot: string, afterClose: ReturnType<typeof stoppedLogoutAuthorityFileWitnesses>,
): void {
  if (copied.installationId !== observed.installationId || copied.profileId !== observed.profileId || copied.schemaVersion !== observed.schemaVersion
    || copied.authorityGeneration !== observed.authorityGeneration || copied.authorityContentFingerprint !== observed.authorityContentFingerprint
    || canonicalJsonStringify(stoppedLogoutAuthorityFileWitnesses(stateRoot)) !== canonicalJsonStringify(afterClose)) throw new Error("profile-logout-native-source-changed");
}

function publishPreparedLogout(
  source: LogoutSource,
  target: Readonly<{ custody: Pick<AuthorityDatabase["custody"], "readProfileResourceCustody"> }>,
  inspection: LogoutInspection,
  input: Readonly<{ operation: LogoutOperation; copied: NativeInspection; admission: RuntimeAdmission }>,
): void {
  const { operation, copied, admission } = input;
  const facts = target.custody.readProfileResourceCustody();
  const stoppedAt = source.clock.now().toISOString();
  const requests = facts.runs.flatMap(run => {
    const claim = runClaim(run);
    return claim === undefined ? [] : [CanonicalCrashRecoveryRequestSchema.parse({ commandId: lifecycleCommandId("logout-crash", { operationId: operation.operationId,
      runId: run.envelope.runId, version: run.version }), runId: run.envelope.runId, expectedVersion: run.version,
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: stoppedAt })];
  });
  inspection.snapshot.assertUnchanged();
  publishPendingLogout(source.custody, source.database, admission, LogoutOperationSchema.parse({ ...operation, settlement: { phase: "prepared", stoppedAt,
    processId: process.pid, before: copied.authorityContentFingerprint, requests } }));
}

function assertLogoutRecoveryReceipts(
  reads: Readonly<{
    lifecycleJournal: Pick<AuthorityRepositories["lifecycleJournal"], "getCommand" | "findAuditByCommand">;
    runs: Pick<AuthorityRepositories["runs"], "get">;
  }>,
  settlement: NonNullable<LogoutOperation["settlement"]>,
): void {
  for (const request of settlement.requests) {
    const command = reads.lifecycleJournal.getCommand(request.commandId), audit = reads.lifecycleJournal.findAuditByCommand(request.commandId);
    const run = reads.runs.get(request.runId);
    if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "recover-crash"
      || canonicalJsonStringify(command.request) !== canonicalJsonStringify(request) || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command) || audit.result.kind !== "run" || audit.result.runId !== request.runId
      || run === undefined || run.version < audit.result.appliedVersion) throw new Error("profile-logout-recovery-receipt-unproved");
  }
}

function openLogoutCopy(
  source: LogoutSource, machine: RuntimeAdmission, admitted: AdmittedLogout, resources: LogoutResources,
) {
  const { operation, lifetime, cold, path } = admitted;
  const observed = source.inspectOpen();
  assertLogoutSourceFile(path, operation);
  source.database.close();
  if (cold === undefined) {
    const context = machine.readInstallationContext();
    if (context === undefined) throw new Error("profile-logout-controller-required");
    resources.restore = lifetime.beginOfflineMaintenance(context.workspace);
    resources.admission = machine.logout.forStoppedLogoutSettlement(source.admission, operation, resources.restore);
  } else {
    cold.inspection.snapshot.assertUnchanged(); cold.inspection.dispose();
    resources.restore = cold.restore; resources.admission = cold.admission;
  }
  const { restore, admission } = resources;
  const afterClose = stoppedLogoutAuthorityFileWitnesses(admission.stateRoot);
  assertLogoutSourceFile(path, operation);
  const copied = inspectLogoutFile(admission, path);
  assertCopiedLogoutSource(copied, observed, admission.stateRoot, afterClose);
  const inspection = admission.logout.capturePendingLogoutSnapshot();
  resources.inspection = inspection;
  const target = source.openInspection(inspection.admission, inspection.snapshot.path, source.clock);
  resources.database = target.database;
  return { copied, admission, restore, inspection, target, afterClose };
}

function closeLogoutCopy(
  source: LogoutSource, admitted: AdmittedLogout, copy: ReturnType<typeof openLogoutCopy>, resources: LogoutResources,
): void {
  const { operation, path } = admitted;
  const { copied, admission, inspection, target, afterClose } = copy;
  admission.logout.assertPendingLogoutSettlementDatabase(path);
  if (target.inspect().authorityContentFingerprint !== copied.authorityContentFingerprint
    || canonicalJsonStringify(stoppedLogoutAuthorityFileWitnesses(admission.stateRoot)) !== canonicalJsonStringify(afterClose)) throw new Error("profile-logout-native-source-changed");
  if (operation.settlement === undefined) publishPreparedLogout(source, target.database, inspection, { operation, copied, admission });
  if (operation.settlement?.after === copied.authorityContentFingerprint) assertLogoutRecoveryReceipts(target.database.authority, operation.settlement);
  target.database.close(); delete resources.database;
  inspection.snapshot.assertUnchanged(); inspection.dispose(); delete resources.inspection;
}

function finishLogoutSettlement(
  source: LogoutSource, request: Readonly<{ admitted: AdmittedLogout; services: PendingLogoutServices; profileBrowserClosure: PendingLogoutServices["browserClosure"] }>,
  copy: ReturnType<typeof openLogoutCopy>, resources: LogoutResources,
): LogoutContext {
  const { services, profileBrowserClosure, admitted: { path, lifetime } } = request;
  const { copied, admission, restore } = copy;
  const prepared = admission.logout.assertPendingLogoutSettlementDatabase(path), settlement = prepared.settlement;
  if (settlement === undefined) throw new Error("profile-logout-settlement-unprepared");
  if (copied.authorityContentFingerprint !== settlement.before && copied.authorityContentFingerprint !== settlement.after) throw new Error("profile-logout-settlement-source-changed");
  if (settlement.phase === "done") {
    if (copied.authorityContentFingerprint !== settlement.after) throw new Error("profile-logout-settlement-source-changed");
    return createLogoutContext(source, admission, restore, profileBrowserClosure);
  }
  if (settlement.phase === "commit-intent") inspectStoppedStore(storeOwner(admission, prepared.profileId), "stop");
  const clock = capturedInstantClock(settlement.stoppedAt);
  const target = source.openSettlement(admission, path, clock);
  const database = target.database;
  resources.database = database;
  target.custody.batch = { admission };
  database.withAuthorityTransaction(() => services.recover(database, prepared, lifetime));
  target.custody.batch = undefined;
  database.close();
  const committed = admission.logout.assertPendingLogoutSettlementDatabase(path), expected = committed.settlement;
  const readback = inspectLogoutFile(admission, path);
  if (expected?.phase !== "commit-intent" || expected.after !== readback.authorityContentFingerprint) throw new Error("profile-logout-settlement-readback-failed");
  publishPendingLogout(target.custody, database, admission, LogoutOperationSchema.parse({ ...committed, settlement: { ...expected, phase: "done" } }));
  delete resources.database;
  return createLogoutContext(source, admission, restore, profileBrowserClosure);
}

async function settlePendingLogout(source: LogoutSource, request: LogoutRequest): Promise<LogoutContext> {
  const { machine, input, services } = request;
  const operation = LogoutOperationSchema.parse(input), lifetime = machine.lifetime, cold = source.custody.cold;
  const profileBrowserClosure = services.browserClosure;
  const path = cold?.sourcePath ?? source.path;
  if (!(lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-logout-controller-required");
  await lifetime.awaitOwnedChildrenClosed();
  const admitted = { operation, lifetime, cold, path };
  assertLogoutSourceAdmission(source, machine, admitted);
  const resources: LogoutResources = {};
  try {
    const copy = openLogoutCopy(source, machine, admitted, resources);
    const { probeStoppedProfileBrowsersClosed } = await import("../../maintenance/profile-inventory.js");
    await probeStoppedProfileBrowsersClosed(copy.admission, source.clock, profileBrowserClosure);
    closeLogoutCopy(source, admitted, copy, resources);
    return finishLogoutSettlement(source, { admitted, services, profileBrowserClosure }, copy, resources);
  } catch (error) {
    const { admission, database, inspection, restore } = resources;
    const owners = { database: { original: source.database, temporary: database }, admission: { admission, copyAdmission: inspection?.admission }, snapshot: inspection?.snapshot, restore };
    const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], owners);
    source.admission.retainSourceClosure(failure); admission?.retainSourceClosure(failure);
    retainUnprovedSourceOwners(failure, owners);
    throw failure;
  }
}

export type LogoutOpens = Pick<LogoutSource, "openInspection" | "openSettlement" | "readInventory">;

export function bindLogout(
  session: SessionReader<"admission" | "assertOpen" | "clock" | "database" | "logoutCustody" | "nativeClosureState" | "openedFileIdentity" | "owner" | "path">,
  stopped: LogoutOpens,
) {
  return {
    assertPendingLogoutCompletion: (admission: RuntimeAdmission, operation: LogoutOperation) =>
      assertPendingLogoutCompletion(session().logoutCustody.completion, session().nativeClosureState.closed, admission, operation),
    assertPendingLogoutPublication: (admission: RuntimeAdmission, input: LogoutOperation) =>
      assertPendingLogoutPublication(session().logoutCustody.publication, admission, input),
    settlePendingLogout: async (machine: RuntimeAdmission, input: LogoutOperation, services: PendingLogoutServices): Promise<LogoutContext> => {
      const { admission, clock, database, logoutCustody, nativeClosureState, openedFileIdentity, owner, path } = session();
      return settlePendingLogout({
        ...stopped, admission, clock, custody: logoutCustody, database: owner, fileIdentity: openedFileIdentity, path,
        inspectOpen: () => {
          if (nativeClosureState.closed || !database.isOpen) throw new Error("profile-logout-native-source-unavailable");
          return inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION);
        },
      }, { machine, input, services });
    },
    capturePendingLogoutSource: () => {
      const connection = session();
      connection.assertOpen();
      return capturePendingLogoutSource(connection.admission, connection.path, connection.openedFileIdentity);
    },
  } as const;
}
