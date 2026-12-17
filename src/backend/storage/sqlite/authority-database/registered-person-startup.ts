import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { RunStateSchema } from "../../../../models/run/record.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { readIntPragma, readMetaRow } from "../authority-connection.js";
import { AuthorityFormatUnsupportedError, AuthoritySchemaVersionError, isSqliteDamage, type StartupFailureClassification } from "../authority-errors.js";
import { assertPublishedAssistantNumbering, checkInspectionPragmas, expectedNativeSchema, inspectNativeAuthority, nonProjectionFingerprint, normalizedNativeSchema,
  observeReadonlyStartupFile, predecessorRunSearchSources, runSearchDefinitions, startupImageDigest, upgradeInspections } from "../authority-inspection.js";
import { inspectionRunReader } from "../authority-run-evidence.js";
import { readAuthorityUpgradeJournal } from "../authority-upgrades.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS } from "../migrations.js";
import { readonlyAuthorityImage, withAuthorityDatabaseReadOnly, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { createRunSearchIndex } from "../run-search-index.js";
import { admitStartupReceipt, hasStartupLogoutContinuation, noteStartupEvidencePlan, readStartupReceipt, sealStartupEvidencePlan, startupEvidencePlanProved,
  startupReceiptAccepted, writeStartupReceipt } from "./registered-person-startup-receipt.js";
export { issueShutdownStartupReceipt, removeShutdownStartupReceipt, takeShutdownEvidencePlan } from "./registered-person-startup-receipt.js";
import { evidencePlanInputs } from "./evidence-schema-inspection.js";
import { inspectServingOpen, captureStartupReadiness, matchesStartupCheckpoint, startupReadinessCaptured, startupReadinessOf, type StartupInspectionCheckpoint } from "./startup-checkpoints.js";

type StartupCheckpoints = Pick<Map<string, StartupInspectionCheckpoint>, "get" | "set">;

function registeredPersonPath(machine: RuntimeAdmission, profileId: string): string {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const id = z.uuid().parse(profileId);
  if (!machine.machine.readStartupProfileIds().includes(id)) throw new Error("profile-startup-registration-required");
  const path = join(machine.stateRoot, "profiles", id, "state.db");
  machine.checks.assertStateRoot(path);
  return path;
}

function withRegisteredPersonSnapshot<T>(machine: RuntimeAdmission, path: string, work: (database: DatabaseSync, version: number) => T): T {
  try {
    return withReadonlyAuthoritySnapshot(path, database => {
      const version = readIntPragma(database, "user_version");
      if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID) throw new Error("profile-startup-foreign-application");
      assertPublishedAssistantNumbering(database);
      if (version > CURRENT_AUTHORITY_SCHEMA_VERSION) throw new AuthorityFormatUnsupportedError("STORAGE_PROFILE_NEWER_VERSION", { cause: new AuthoritySchemaVersionError(version) });
      if (!OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version)) {
        throw new AuthorityFormatUnsupportedError("STORAGE_PROFILE_FORMAT_UNSUPPORTED", { cause: new AuthoritySchemaVersionError(version) });
      }
      return work(database, version);
    });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { machine.retainSourceClosure(error); throw retainAuthoritySourceClosure([error], { admission: machine }); }
    throw error;
  }
}

export function classifyStartupFailure(machine: RuntimeAdmission, profileId: string): StartupFailureClassification {
  const path = registeredPersonPath(machine, profileId);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return classifyMissingStartupDatabase(path);
  let coreReadable = false;
  try {
    return withRegisteredPersonSnapshot(machine, path, (database, version) => {
      const meta = readMetaRow(database);
      if (meta.installation_id !== machine.locator.installationId || meta.profile_id !== profileId) throw new Error("profile-startup-foreign-binding");
      const schema = normalizedNativeSchema(database);
      coreReadable = true;
      const classification = classifyStartupInspection(database, version, schema);
      if (classification.kind === "confined-run" && stoppedStartupNeedsContinuation(database, machine, profileId))
        throw new Error("checkpoint-damage-continuation-pending");
      return classification;
    });
  } catch (error) {
    if (!coreReadable && !(error instanceof AggregateError) && isSqliteDamage(error)) return { kind: "damaged" };
    throw error;
  }
}

function classifyMissingStartupDatabase(path: string): StartupFailureClassification {
  requireDatabaseSourcePath(path);
  if (["-wal", "-shm", "-journal"].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }) !== undefined)) {
    throw new Error("profile-startup-missing-database-with-companions");
  }
  return { kind: "missing" };
}

function classifyStartupInspection(database: DatabaseSync, version: number, schema: string): StartupFailureClassification {
  const missingRunSearch = schema === expectedNativeSchema(version, true);
  const integrity = database.prepare("PRAGMA integrity_check(1)").get();
  if (integrity?.integrity_check !== "ok") throw new Error("profile-startup-database-corrupt");
  try {
    const inspect = () => inspectNativeAuthority(database, version, false, missingRunSearch);
    if (missingRunSearch || version !== CURRENT_AUTHORITY_SCHEMA_VERSION) inspect();
    else if (inspectServingOpen(database, inspect).confined) return { kind: "confined-run" };
  }
  catch (error) {
    if (hasUnprovedSourceClosure(error) || isSqliteDamage(error)) throw error;
    return { kind: "version-skew", error: new AuthorityFormatUnsupportedError("STORAGE_PROFILE_FORMAT_UNSUPPORTED", { cause: error }) };
  }
  return missingRunSearch ? { kind: "missing-run-search-projection" } : { kind: "intact" };
}

export function repairMissingRunSearchProjection(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock): void {
  admission.stopped.assertStoppedProfile(operation);
  const path = join(admission.stateRoot, "state.db");
  requireDatabaseSourcePath(path);
  const database = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false, allowExtension: false,
    timeout: 250, readBigInts: false, returnArrays: false, allowBareNamedParameters: false, allowUnknownNamedParameters: false, defensive: true });
  let open = false;
  try {
    database.exec("PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; BEGIN IMMEDIATE"); open = true;
    const version = readIntPragma(database, "user_version");
    if (!OPENABLE_AUTHORITY_SCHEMA_VERSIONS.includes(version) || normalizedNativeSchema(database) !== expectedNativeSchema(version, true)) throw new Error("run-search-projection-repair-shape-changed");
    const before = nonProjectionFingerprint(database);
    for (const statement of runSearchDefinitions(version)) database.exec(statement);
    database.exec("UPDATE database_states SET search_generation=NULL,search_state='invalid' WHERE id=1");
    const index = createRunSearchIndex(database, predecessorRunSearchSources(database, version));
    const generation = readMetaRow(database).authority_generation, now = clock.now().toISOString();
    const readRun = inspectionRunReader(version);
    index.installTracking();
    let published = index.rebuild({ restart: true, limit: 500 }, generation, now, readRun);
    while (published.state === "building") published = index.rebuild({ limit: 500 }, generation, now, readRun);
    index.validateCoverage(readRun);
    if (normalizedNativeSchema(database) !== expectedNativeSchema(version, false) || nonProjectionFingerprint(database) !== before
      || readMetaRow(database).authority_generation !== generation) throw new Error("run-search-projection-repair-mutated-authority");
    database.exec("COMMIT"); open = false;
  } catch (error) {
    if (open) database.exec("ROLLBACK");
    throw error;
  } finally { database.close(); }
}

function inspectStartupEvidence(database: DatabaseSync, version: number, digest: string | undefined, cached: StartupInspectionCheckpoint | undefined) {
  const inspect = () => cached?.inspection === undefined ? inspectNativeAuthority(database, version) : AuthorityCopyInspectionSchema.parse(cached.inspection);
  const read = () => digest !== undefined && !startupReadinessCaptured(cached)
    ? captureStartupReadiness(database, inspect) : { result: inspect(), ...startupReadinessOf(cached ?? {}) };
  if (version !== CURRENT_AUTHORITY_SCHEMA_VERSION) return { ...read(), confined: false };
  const checked = inspectServingOpen(database, read);
  return checked.confined ? { result: checked.result, readinessRows: undefined, confined: true } : { ...checked.result, confined: false };
}

function observeStartupImage(database: DatabaseSync, version: number, path: string) {
  if (version !== CURRENT_AUTHORITY_SCHEMA_VERSION) return undefined;
  const observation = observeReadonlyStartupFile(database, path);
  if (observation.state !== "observed") return undefined;
  const image = startupImageDigest(database);
  return image.state === "observed" ? { file: observation.file, digest: image.digest } : undefined;
}

function reuseStartupReceipt(database: DatabaseSync, owner: Parameters<typeof readStartupReceipt>[0], image: Parameters<typeof readStartupReceipt>[1]) {
  const result = readStartupReceipt(owner, image);
  if (result.state !== "accepted") return undefined;
  const receipt = result.inspection;
  checkInspectionPragmas(database, false);
  const meta = readMetaRow(database);
  if (receipt.installationId !== meta.installation_id || receipt.profileId !== meta.profile_id || receipt.schemaVersion !== meta.schema_version) return undefined;
  return { inspection: receipt, evidencePlan: result.evidencePlan };
}

function stoppedStartupNeedsContinuation(database: DatabaseSync, machine: RuntimeAdmission, id: string): boolean {
  const journal = readAuthorityUpgradeJournal(database);
  return hasStartupLogoutContinuation(machine, id, journal.journal === "settled" ? journal.latestForward?.startupLogout?.operation : undefined);
}

function startupReceiptDecision(database: DatabaseSync, { owner, image, cached }: {
  owner?: Parameters<typeof readStartupReceipt>[0]; image?: Parameters<typeof readStartupReceipt>[1]; cached?: StartupInspectionCheckpoint;
}) {
  if (owner === undefined || image === undefined || cached !== undefined) return undefined;
  const requiresContinuation = stoppedStartupNeedsContinuation(database, owner.machine, owner.profileId);
  const reused = requiresContinuation ? undefined : reuseStartupReceipt(database, owner, image);
  return { image, requiresContinuation, inspection: reused?.inspection, evidencePlan: reused?.evidencePlan };
}

function inspectedImageDigest(database: DatabaseSync): string | undefined {
  const image = readonlyAuthorityImage(database), scope = upgradeInspections.getStore();
  const verified = image === undefined || scope?.active !== true ? undefined : scope.images.get(image.path);
  return verified?.kind === "snapshot" && verified.marker === image?.marker ? verified.digest : undefined;
}

export function registeredPersonEvidencePlans(admission: RuntimeAdmission) {
  const lifetime = admission.lifetime, path = join(admission.stateRoot, "state.db");
  return {
    proved(database: DatabaseSync, descriptors: string): boolean {
      const digest = inspectedImageDigest(database);
      return digest !== undefined && startupEvidencePlanProved(lifetime, path, digest, descriptors);
    },
    note(database: DatabaseSync, descriptors: string): void {
      const digest = inspectedImageDigest(database);
      if (digest !== undefined) noteStartupEvidencePlan(lifetime, path, digest, { descriptors, inputs: evidencePlanInputs(database) });
    },
  };
}

const RecoveryRunRowsSchema = z.array(z.strictObject({ state: RunStateSchema,
  claim_generation: z.number().int().nonnegative(), enqueued_at: z.string().min(1) }));

function runNeedsStartupRecovery(run: z.infer<typeof RecoveryRunRowsSchema>[number], today: string): boolean {
  if (run.state === "queued") return run.claim_generation === 0 && searchPartitionDay(new Date(run.enqueued_at)) < today;
  return run.state !== "parked-gate" && run.state !== "parked-write";
}

function startupRecoveryPending(database: DatabaseSync, today: string): boolean {
  const runs = RecoveryRunRowsSchema.parse(database.prepare(`SELECT state,claim_generation,enqueued_at FROM runs INDEXED BY runs_nonterminal_idx
    WHERE state<>'terminal' OR json_extract(lifecycle_json,'$.lifecycle.state') IS NOT 'terminal'`).all());
  return runs.some(run => runNeedsStartupRecovery(run, today))
    || database.prepare("SELECT 1 FROM auth_leases WHERE state='held' LIMIT 1").get() !== undefined
    || database.prepare("SELECT 1 FROM exclusive_session_leases WHERE released_at IS NULL LIMIT 1").get() !== undefined;
}

export function startupRecoveryIdle(admission: RuntimeAdmission, clock: Clock): boolean {
  const path = join(admission.stateRoot, "state.db");
  return withAuthorityDatabaseReadOnly(admission, path, database => {
    if (inspectServingOpen(database, () => inspectNativeAuthority(database)).confined) return false;
    const digest = inspectedImageDigest(database);
    return digest !== undefined && startupReceiptAccepted(admission.lifetime, path, digest)
      && !startupRecoveryPending(database, searchPartitionDay(clock.now()));
  });
}

export function sealRegisteredPersonEvidencePlan(machine: RuntimeAdmission, profileId: string, build: string): void {
  const id = z.uuid().parse(profileId);
  sealStartupEvidencePlan({ machine, databasePath: registeredPersonPath(machine, id), profileId: id, build });
}

function acceptedStartupReceipt(receipt: ReturnType<typeof startupReceiptDecision>, digest: string) {
  return receipt?.inspection === undefined ? undefined : { digest, claim: receipt.evidencePlan, accepted: true as const };
}

function inspectStartupSnapshot(database: DatabaseSync, version: number, { owner, image, prior }: {
  owner?: Parameters<typeof readStartupReceipt>[0]; image?: ReturnType<typeof observeStartupImage>; prior?: StartupInspectionCheckpoint;
}) {
  const cached = matchesStartupCheckpoint(prior, image?.file, image?.digest) ? prior : undefined;
  const receipt = startupReceiptDecision(database, { owner, image, cached });
  const proved = receipt?.inspection === undefined ? cached : { ...receipt.image, inspection: receipt.inspection };
  return { receipt, ...inspectStartupEvidence(database, version, image?.digest, proved) };
}

export function inspectRegisteredPersonAtStartup(machine: RuntimeAdmission, profileId: string, loadCheckpoints: () => StartupCheckpoints,
  startupBuild?: string) {
  const id = z.uuid().parse(profileId);
  const path = registeredPersonPath(machine, id);
  if (!existsSync(path)) throw new Error("profile-startup-database-missing");
  const checkpoints = loadCheckpoints();
  const prior = checkpoints.get(path);
  const owner = startupBuild === undefined ? undefined : { machine, databasePath: path, profileId: id, build: startupBuild };
  let checkpoint: (StartupInspectionCheckpoint & { inspection: AuthorityCopyInspection }) | undefined;
  let guarded: ReturnType<typeof readonlyAuthorityImage>;
  let publishReceipt = false;
  let accepted: ReturnType<typeof acceptedStartupReceipt>;
  const result = withRegisteredPersonSnapshot(machine, path, (database, version) => {
    const image = observeStartupImage(database, version, path);
    const { receipt, result: inspection, confined, ...readiness } = inspectStartupSnapshot(database, version, { owner, image, prior });
    machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
    if (inspection.installationId !== machine.locator.installationId || inspection.profileId !== id) throw new Error("profile-startup-foreign-binding");
    const requiresContinuation = receipt?.requiresContinuation ?? stoppedStartupNeedsContinuation(database, machine, id);
    if (confined && requiresContinuation) throw new Error("checkpoint-damage-continuation-pending");
    if (image !== undefined && !confined) {
      checkpoint = { ...image, inspection: AuthorityCopyInspectionSchema.parse(inspection), ...startupReadinessOf(readiness) };
      guarded = readonlyAuthorityImage(database);
      publishReceipt = receipt?.requiresContinuation === false && receipt.inspection === undefined;
      accepted = acceptedStartupReceipt(receipt, image.digest);
    }
    return { ...inspection, requiresContinuation };
  });
  if (owner !== undefined) admitStartupReceipt(machine.lifetime, path, accepted);
  if (checkpoint !== undefined) {
    if (publishReceipt && owner !== undefined) writeStartupReceipt(owner, checkpoint, checkpoint.inspection);
    checkpoints.set(path, checkpoint);
    const scope = upgradeInspections.getStore();
    if (scope?.active && guarded !== undefined) {
      scope.images.set(guarded.path, { kind: "snapshot", marker: guarded.marker, digest: checkpoint.digest, source: checkpoint.file,
        inspection: structuredClone(checkpoint.inspection) });
    }
  }
  return result;
}
