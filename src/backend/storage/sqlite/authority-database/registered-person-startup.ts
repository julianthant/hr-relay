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
import { assertPublishedAssistantNumbering, expectedNativeSchema, inspectNativeAuthority, nonProjectionFingerprint, normalizedNativeSchema,
  observeReadonlyStartupFile, predecessorRunSearchSources, runSearchDefinitions, sameStartupFile, startupImageDigest, upgradeInspections } from "../authority-inspection.js";
import { inspectionRunReader } from "../authority-run-evidence.js";
import { readAuthorityUpgradeJournal } from "../authority-upgrades.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS } from "../migrations.js";
import { readonlyAuthorityImage, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { requireDatabaseSourcePath } from "../recovery-admission.js";
import { createRunSearchIndex } from "../run-search-index.js";
import type { StartupFile } from "../startup-file-proof.js";

type StartupInspectionCheckpoint = Readonly<{ file: StartupFile; digest: string; inspection?: AuthorityCopyInspection }>;
type StartupCheckpoints = Pick<Map<string, StartupInspectionCheckpoint>, "get" | "set">;

export function matchesStartupCheckpoint<T extends StartupInspectionCheckpoint>(prior: T | undefined, file: StartupFile | undefined,
  digest: string | undefined): prior is T {
  return prior !== undefined && file !== undefined && prior.digest === digest && sameStartupFile(prior.file, file);
}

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

/**
 * Classifies a person database that failed startup inspection. Only SQLite's own damage verdict admits a restore;
 * a missing run-search projection is rebuilt in place; strict-parse or layout failures over intact SQLite are version skew.
 */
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

/** Recreates the exact source schema’s run_search table and rebuilds it in one stopped transaction; nothing else may change. */
export function repairMissingRunSearchProjection(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock): void {
  admission.assertStoppedProfile(operation);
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

export function inspectRegisteredPersonAtStartup(machine: RuntimeAdmission, profileId: string, loadCheckpoints: () => StartupCheckpoints) {
  const id = z.uuid().parse(profileId);
  const path = registeredPersonPath(machine, id);
  if (!existsSync(path)) throw new Error("profile-startup-database-missing");
  const checkpoints = loadCheckpoints();
  const prior = checkpoints.get(path);
  let checkpoint: (StartupInspectionCheckpoint & { inspection: AuthorityCopyInspection }) | undefined;
  let guarded: ReturnType<typeof readonlyAuthorityImage>;
  const result = withRegisteredPersonSnapshot(machine, path, (database, version) => {
    const observation = version === CURRENT_AUTHORITY_SCHEMA_VERSION ? observeReadonlyStartupFile(database, path) : undefined;
    const source = observation?.state === "observed" ? observation.file : undefined;
    const image = source === undefined ? undefined : startupImageDigest(database);
    const digest = image?.state === "observed" ? image.digest : undefined;
    const cached = matchesStartupCheckpoint(prior, source, digest) ? prior.inspection : undefined;
    const inspection = cached === undefined ? inspectNativeAuthority(database, version) : AuthorityCopyInspectionSchema.parse(cached);
    machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
    if (inspection.installationId !== machine.locator.installationId || inspection.profileId !== id) throw new Error("profile-startup-foreign-binding");
    const requiresContinuation = stoppedStartupNeedsContinuation(database, machine, id);
    if (source !== undefined && digest !== undefined) {
      checkpoint = { file: source, digest, inspection: AuthorityCopyInspectionSchema.parse(inspection) };
      guarded = readonlyAuthorityImage(database);
    }
    return { ...inspection, requiresContinuation };
  });
  if (checkpoint !== undefined) {
    checkpoints.set(path, checkpoint);
    const scope = upgradeInspections.getStore();
    if (scope?.active && guarded !== undefined) {
      scope.images.set(guarded.path, { kind: "snapshot", marker: guarded.marker, digest: checkpoint.digest, source: checkpoint.file,
        inspection: structuredClone(checkpoint.inspection) });
    }
  }
  return result;
}
