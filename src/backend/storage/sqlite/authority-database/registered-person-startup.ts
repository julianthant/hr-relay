import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { LogoutOperationSchema } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { readFixedLayoutIntent } from "../../maintenance/fixed-layout.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import { readIntPragma, readMetaRow } from "../authority-connection.js";
import { AuthorityFormatUnsupportedError, AuthoritySchemaVersionError, isSqliteDamage, type StartupFailureClassification } from "../authority-errors.js";
import { assertPublishedAssistantNumbering, checkInspectionPragmas, expectedNativeSchema, inspectNativeAuthority, nonProjectionFingerprint, normalizedNativeSchema,
  observeReadonlyStartupFile, predecessorRunSearchSources, runSearchDefinitions, startupImageDigest, upgradeInspections } from "../authority-inspection.js";
import { inspectionRunReader } from "../authority-run-evidence.js";
import { readAuthorityUpgradeJournal } from "../authority-upgrades.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS } from "../migrations.js";
import { readonlyAuthorityImage, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { createRunSearchIndex } from "../run-search-index.js";
import { readStartupReceipt, writeStartupReceipt } from "./registered-person-startup-receipt.js";
import { captureStartupReadiness, matchesStartupCheckpoint, type StartupInspectionCheckpoint } from "./startup-checkpoints.js";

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
  if (!existsSync(path)) throw new Error("profile-startup-database-missing");
  try {
    return withRegisteredPersonSnapshot(machine, path, (database, version): StartupFailureClassification => {
      const integrity = z.array(z.strictObject({ integrity_check: z.string() })).parse(database.prepare("PRAGMA integrity_check").all());
      if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") return { kind: "damaged" };
      const meta = readMetaRow(database);
      if (meta.installation_id !== machine.locator.installationId || meta.profile_id !== profileId) throw new Error("profile-startup-foreign-binding");
      const missingRunSearch = normalizedNativeSchema(database) === expectedNativeSchema(version, true);
      try { inspectNativeAuthority(database, version, false, missingRunSearch); }
      catch (error) {
        if (hasUnprovedSourceClosure(error)) throw error;
        return { kind: "version-skew", error: new AuthorityFormatUnsupportedError("STORAGE_PROFILE_FORMAT_UNSUPPORTED", { cause: error }) };
      }
      return missingRunSearch ? { kind: "missing-run-search-projection" } : { kind: "intact" };
    });
  } catch (error) {
    if (isSqliteDamage(error)) return { kind: "damaged" };
    throw error;
  }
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

function stoppedStartupNeedsContinuation(database: DatabaseSync, machine: RuntimeAdmission, id: string): boolean {
  const journal = readAuthorityUpgradeJournal(database);
  const continuation = journal.journal === "settled" ? journal.latestForward?.startupLogout : undefined;
  const file = continuation === undefined ? undefined : readPrivateFile(join(machine.stateRoot, "machine", "operations", `${continuation.operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
  const nativeContinuation = file !== undefined && canonicalJsonStringify(LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)))) === canonicalJsonStringify(continuation?.operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-startup-installation-required");
  const layout = readFixedLayoutIntent(context.workspace);
  const layoutLogout = layout?.phase === "complete" ? layout.profiles.find(plan => plan.profileId === id)?.logout : undefined;
  const layoutFile = layoutLogout?.settlement === undefined ? undefined : readPrivateFile(join(machine.stateRoot, "machine", "operations", `${layoutLogout.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
  const layoutContinuation = layoutFile !== undefined && canonicalJsonStringify(LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(layoutFile.bytes)))) === canonicalJsonStringify(layoutLogout);
  return nativeContinuation || layoutContinuation;
}

function inspectStartupEvidence(database: DatabaseSync, version: number, digest: string | undefined, cached: StartupInspectionCheckpoint | undefined) {
  const inspect = () => cached?.inspection === undefined ? inspectNativeAuthority(database, version) : AuthorityCopyInspectionSchema.parse(cached.inspection);
  return digest !== undefined && cached?.readinessRows === undefined
    ? captureStartupReadiness(database, inspect) : { result: inspect(), rows: cached?.readinessRows };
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
  return receipt;
}

function startupReceiptDecision(database: DatabaseSync, { owner, image, cached }: {
  owner?: Parameters<typeof readStartupReceipt>[0]; image?: Parameters<typeof readStartupReceipt>[1]; cached?: StartupInspectionCheckpoint;
}) {
  if (owner === undefined || image === undefined || cached !== undefined) return undefined;
  const requiresContinuation = stoppedStartupNeedsContinuation(database, owner.machine, owner.profileId);
  return { image, requiresContinuation, inspection: requiresContinuation ? undefined : reuseStartupReceipt(database, owner, image) };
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
  const result = withRegisteredPersonSnapshot(machine, path, (database, version) => {
    const image = observeStartupImage(database, version, path);
    const cached = matchesStartupCheckpoint(prior, image?.file, image?.digest) ? prior : undefined;
    const receipt = startupReceiptDecision(database, { owner, image, cached });
    const proved = receipt?.inspection === undefined ? cached : { ...receipt.image, inspection: receipt.inspection };
    const { result: inspection, rows } = inspectStartupEvidence(database, version, image?.digest, proved);
    machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
    if (inspection.installationId !== machine.locator.installationId || inspection.profileId !== id) throw new Error("profile-startup-foreign-binding");
    const requiresContinuation = receipt?.requiresContinuation ?? stoppedStartupNeedsContinuation(database, machine, id);
    if (image !== undefined) {
      checkpoint = { ...image, inspection: AuthorityCopyInspectionSchema.parse(inspection), readinessRows: rows };
      guarded = readonlyAuthorityImage(database);
      publishReceipt = receipt?.requiresContinuation === false && receipt.inspection === undefined;
    }
    return { ...inspection, requiresContinuation };
  });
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
