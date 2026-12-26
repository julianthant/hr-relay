import type { ChildProcess } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ArtifactRef } from "../../../../models/artifacts/artifacts.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { WorkerIdSchema } from "../../../../rules/identity/ids.js";
import { deriveCanonicalPerson } from "../../../../rules/runs/summary-derivation.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { isDuoCeremonyLeaseLive, type DuoCeremonyLeaseRecord, DuoCeremonyLeaseRecordSchema } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { reclaimShutdownDiagnostics } from "./stopped-upgrades.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { readIntPragma } from "../authority-connection.js";
import { readAuthorityUpgradeRecords } from "../authority-upgrades.js";
import { exclusiveSessionLeaseFromRow } from "../exclusive-session-leases.js";
import { failedReadBackWriteAttempts, provedAbsentWriteAttempts, type ApplicationActivity } from "./activity-reads.js";
import { sweepOrdinaryDiagnostics } from "./diagnostic-retention.js";
import { withReadSnapshot } from "./read-snapshots.js";
import { authorityWrite, type TransactionState } from "./transaction-scope.js";
import { DiagnosticBundleSchema } from "../../../../models/trust/diagnostic.js";
import { readManagedArtifactReferencesFromDatabase } from "../authority-stopped-reads.js";
import type { SessionReader } from "./session.js";
import { recordedEndingWriteAttempts } from "../write-answer-authority.js";

export type ProfileCustodyConnection = Readonly<{
  ownsAdmission(admission: RuntimeAdmission): boolean;
  nowMs(): number;
  prepare: DatabaseSync["prepare"];
  assertOpen(): void;
  readSnapshot<T>(read: () => T): T;
  unchangedStateKey(): CustodyStateKey | undefined;
  authorityReadSnapshot<T>(read: () => T): T;
  readActivity(): ApplicationActivity;
  failedReadBackAttempts(activity: ApplicationActivity, unreadable: Set<string>): string[];
  provedAbsentAttempts(activity: ApplicationActivity): string[];
  recordedEndingAttempts(activity: ApplicationActivity, unreadable: Set<string>): string[];
  authorityGeneration(): number;
  readUpgrades(): ReturnType<typeof readAuthorityUpgradeRecords>;
  listSlots: AuthorityRepositories["workerSlots"]["list"];
  readSlot: AuthorityRepositories["workerSlots"]["get"];
  readManagedReferences(): readonly ArtifactRef[];
  readArtifactReferences(candidate?: ArtifactRef): readonly ArtifactRef[];
  parseConfigSnapshot(row: unknown): z.infer<typeof ConfigSnapshotRecordSchema>;
  parseDuoLease(row: unknown): DuoCeremonyLeaseRecord;
  readRun: AuthorityRepositories["runs"]["get"];
  readResult: AuthorityRepositories["runResults"]["get"];
}>;

type CustodyStateKey = Readonly<{ database: DatabaseSync; dataVersion: number; totalChanges: number }>;
type CustodyFactsConnection = Pick<ProfileCustodyConnection,
  "readActivity" | "failedReadBackAttempts" | "provedAbsentAttempts" | "recordedEndingAttempts" | "authorityGeneration" | "readUpgrades" | "listSlots" | "prepare" | "readManagedReferences" | "parseConfigSnapshot">;
const custodyReadings = new WeakMap<DatabaseSync, Readonly<{ key: CustodyStateKey; facts: ReturnType<typeof readCustodyFacts> }>>();

function custodyStateKey(database: DatabaseSync, mode: TransactionState["mode"]): CustodyStateKey | undefined {
  if (mode !== "read") return undefined;
  if (database.prepare("SELECT 1 FROM deleted_runs WHERE cleanup_state='pending' LIMIT 1").get() !== undefined) return undefined;
  const totalChanges = z.strictObject({ count: z.number().int().nonnegative() }).parse(database.prepare("SELECT total_changes() AS count").get()).count;
  return { database, dataVersion: readIntPragma(database, "data_version"), totalChanges };
}

function readCustodyFacts(connection: CustodyFactsConnection) {
  const activity = connection.readActivity();
  const unreadable = new Set<string>();
  const failedReadBackWriteAttempts = connection.failedReadBackAttempts(activity, unreadable);
  const provedAbsentAttempts = connection.provedAbsentAttempts(activity);
  const recordedEndingAttempts = connection.recordedEndingAttempts(activity, unreadable);
  return {
    ...activity,
    ...(unreadable.size === 0 ? {} : { unreadableWriteRunIds: [...unreadable] }),
    ...(failedReadBackWriteAttempts.length === 0 ? {} : { failedReadBackWriteAttempts }),
    ...(provedAbsentAttempts.length === 0 ? {} : { provedAbsentWriteAttempts: provedAbsentAttempts }),
    ...(recordedEndingAttempts.length === 0 ? {} : { recordedEndingWriteAttempts: recordedEndingAttempts }),
    authorityGeneration: connection.authorityGeneration(),
    upgrades: connection.readUpgrades(),
    slots: connection.listSlots(),
    exclusiveSessionLeases: connection.prepare("SELECT * FROM exclusive_session_leases ORDER BY id").all().map(exclusiveSessionLeaseFromRow),
    artifactReferences: connection.readManagedReferences(),
    configSnapshots: connection.prepare("SELECT * FROM settings_snapshots ORDER BY id").all()
      .map(row => connection.parseConfigSnapshot(row)),
  };
}

function readProfileResourceCustody(connection: CustodyFactsConnection & Pick<ProfileCustodyConnection, "assertOpen" | "readSnapshot" | "unchangedStateKey">) {
  connection.assertOpen();
  return connection.readSnapshot(() => {
    const key = connection.unchangedStateKey();
    if (key === undefined) return Object.freeze(readCustodyFacts(connection));
    const held = custodyReadings.get(key.database);
    if (held?.key.dataVersion === key.dataVersion && held.key.totalChanges === key.totalChanges) return held.facts;
    const facts = deepFreeze(readCustodyFacts(connection));
    custodyReadings.set(key.database, { key, facts });
    return facts;
  });
}

function readManagedArtifactReferences(
  connection: Pick<ProfileCustodyConnection, "assertOpen" | "readSnapshot" | "readArtifactReferences">, candidate?: ArtifactRef,
): readonly ArtifactRef[] {
  connection.assertOpen();
  return connection.readSnapshot(() => connection.readArtifactReferences(candidate));
}

export function browserWorkerOwner(
  connection: Pick<ProfileCustodyConnection, "ownsAdmission" | "assertOpen" | "readSlot">,
  admission: RuntimeAdmission, workerId: string, stoppedProcess?: ChildProcess,
) {
  if (!connection.ownsAdmission(admission)) throw new Error("browser-profile-database-owner-mismatch");
  connection.assertOpen(); admission.assertProfileRuntime();
  const slot = connection.readSlot(WorkerIdSchema.parse(workerId));
  if (slot === undefined || slot.retiredAt !== null) throw new Error("browser-profile-worker-owner-mismatch");
  if (stoppedProcess !== undefined) {
    if (!(admission.lifetime instanceof RuntimeLifetimeLock)) throw new Error("browser-profile-worker-owner-mismatch");
    admission.lifetime.assertOwnedChildClosed(stoppedProcess);
  }
  admission.lifetime.assertHeld();
  return Object.freeze({ kind: "worker" as const, workerId: slot.workerId, workflowId: slot.workflow, ordinal: slot.ordinal });
}

function canonicalPerson(
  connection: Pick<ProfileCustodyConnection, "authorityReadSnapshot" | "readRun" | "readResult">, runId: string,
) {
  return connection.authorityReadSnapshot(() => {
    const run = connection.readRun(runId);
    if (run === undefined) return { state: "unavailable" as const, reason: "canonical-live-run-unavailable" };
    return deriveCanonicalPerson(run, connection.readResult(runId) ?? null);
  });
}

function assistantStartedRunIds(connection: Pick<ProfileCustodyConnection, "readSnapshot" | "prepare">): ReadonlySet<string> {
  return connection.readSnapshot(() => new Set(connection.prepare(`SELECT DISTINCT json_extract(target.value,'$.runId') AS run_id FROM commands command,
      json_each(command.outcome_json,'$.result.affectedTargets') target WHERE command.family='start' AND json_extract(command.request_json,'$.source')='assistant'
      AND json_extract(command.outcome_json,'$.result.state') IN ('applied','already-applied') AND json_extract(target.value,'$.family')='run'`)
    .all().map(row => z.string().parse(row.run_id))));
}

function heldDuoLeases(
  connection: Pick<ProfileCustodyConnection, "authorityReadSnapshot" | "prepare" | "parseDuoLease" | "nowMs">, workerId: string,
) {
  return connection.authorityReadSnapshot(() => connection.prepare("SELECT * FROM auth_leases WHERE holder_worker_id=? AND state='held'").all(workerId)
    .map(row => connection.parseDuoLease(row))
    .filter(lease => isDuoCeremonyLeaseLive(lease, connection.nowMs())).map(lease => ({ system: lease.holder.system, since: lease.acquiredAt })));
}

function nextDuoLeaseExpiry(
  connection: Pick<ProfileCustodyConnection, "readSnapshot" | "prepare" | "parseDuoLease">, nowMs: number,
): number {
  return connection.readSnapshot(() => {
    let next = Infinity;
    for (const row of connection.prepare("SELECT * FROM auth_leases WHERE state='held'").all()) {
      const lease = connection.parseDuoLease(row);
      const expiry = Date.parse(lease.expiresAt);
      if (expiry > nowMs) next = Math.min(next, expiry);
    }
    return next;
  });
}

export function bindProfileCustodyConnection(session: SessionReader<"activityReadConnection" | "admission" | "assertOpen" | "clock" | "database" | "getMeta" | "nativeRows" | "readApplicationActivity" | "readManagedArtifactReferences" | "readSnapshotConnection" | "repositories" | "withAuthorityReadSnapshot">): ProfileCustodyConnection {
  return {
    ownsAdmission: admission => session().admission === admission,
    nowMs: () => session().clock.now().getTime(),
    prepare: sql => session().database.prepare(sql),
    assertOpen: () => session().assertOpen(),
    readSnapshot: read => withReadSnapshot(session().readSnapshotConnection, read),
    unchangedStateKey: () => custodyStateKey(session().database, session().readSnapshotConnection.transactions.mode),
    authorityReadSnapshot: read => session().withAuthorityReadSnapshot(read),
    readActivity: () => session().readApplicationActivity(),
    failedReadBackAttempts: (activity, unreadable) => failedReadBackWriteAttempts(session().activityReadConnection, activity, unreadable),
    provedAbsentAttempts: ({ writeIntents }) => provedAbsentWriteAttempts(session().activityReadConnection, writeIntents),
    recordedEndingAttempts: ({ writeIntents }, unreadable) => recordedEndingWriteAttempts(session().repositories(), writeIntents, unreadable),
    authorityGeneration: () => session().getMeta().authorityGeneration,
    readUpgrades: () => readAuthorityUpgradeRecords(session().database),
    listSlots: () => session().repositories().workerSlots.list(),
    readSlot: id => session().repositories().workerSlots.get(id),
    readManagedReferences: () => session().readManagedArtifactReferences(),
    readArtifactReferences: candidate => readManagedArtifactReferencesFromDatabase(session().database, session().admission.artifactRoot, candidate),
    parseConfigSnapshot: row => session().nativeRows.parseNativeRow("settings_snapshots", row, ConfigSnapshotRecordSchema),
    parseDuoLease: row => session().nativeRows.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema),
    readRun: id => session().repositories().runs.get(id),
    readResult: id => session().repositories().runResults.get(id),
  };
}

export function bindCustody(session: SessionReader<"admission" | "database" | "nativeRows" | "profileCustodyConnection"
  | "readManagedArtifactReferences" | "repositories" | "transactionConnection" | "assertOpen" | "openedFileIdentity" | "path">) {
  return {
    reclaimShutdownDiagnostics: (owner: RuntimeAdmission, admission: RuntimeAdmission, operation: OfflineMaintenanceOperation) =>
      reclaimShutdownDiagnostics(session(), owner, admission, operation),
    readProfileResourceCustody: () => readProfileResourceCustody(session().profileCustodyConnection),
    readManagedArtifactReferences: (candidate?: ArtifactRef): readonly ArtifactRef[] => readManagedArtifactReferences(session().profileCustodyConnection, candidate),
    sweepOrdinaryDiagnostics: (now: string): Readonly<{ purged: readonly string[]; retainedBytes: number }> => sweepOrdinaryDiagnostics({
      admission: session().admission,
      prepare: sql => session().database.prepare(sql),
      readRun: id => session().repositories().runs.get(id),
      listWriteIntents: runId => session().repositories().writeIntents.listByRun(runId),
      readManagedReferences: ref => session().readManagedArtifactReferences(ref),
      readBundle: bundleId => session().nativeRows.readRecord("diagnostic_snapshots", bundleId, DiagnosticBundleSchema),
      parseBundle: row => session().nativeRows.parseNativeRow("diagnostic_snapshots", row, DiagnosticBundleSchema),
      write: work => authorityWrite(session().transactionConnection, "diagnostic_snapshots", work),
    }, now),
    canonicalPerson: (runId: string) => canonicalPerson(session().profileCustodyConnection, runId),
    assistantStartedRunIds: (): ReadonlySet<string> => assistantStartedRunIds(session().profileCustodyConnection),
    heldDuoLeases: (workerId: string) => heldDuoLeases(session().profileCustodyConnection, workerId),
    nextDuoLeaseExpiry: (nowMs: number): number => nextDuoLeaseExpiry(session().profileCustodyConnection, nowMs),
  } as const;
}
