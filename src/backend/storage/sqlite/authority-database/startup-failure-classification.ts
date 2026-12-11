import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { hasUnprovedSourceClosure } from "../../source-closure.js";
import { readMetaRow } from "../authority-connection.js";
import { AuthorityFormatUnsupportedError, isSqliteDamage, type StartupFailureClassification } from "../authority-errors.js";
import { assertReadLaneDatabase, expectedNativeSchema, inspectNativeAuthority, normalizedNativeSchema } from "../authority-inspection.js";
import { localizedRunDamage, LocalizedRunDamageUnprovedError, storeIntegrityOk } from "../authority-run-damage.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { readAppSettings } from "../settings-storage.js";
import { registeredPersonPath, stoppedStartupNeedsContinuation, withRegisteredPersonSnapshot } from "./registered-person-startup.js";

type OpenedAuthority = Readonly<{ database: DatabaseSync; version: number; missingRunSearch: boolean; requiresContinuation: () => boolean }>;

export function classifyStartupFailure(machine: RuntimeAdmission, profileId: string): StartupFailureClassification {
  const path = registeredPersonPath(machine, profileId);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return { kind: "missing" };
  try {
    return withRegisteredPersonSnapshot(machine, path, (database, version) => {
      const missingRunSearch = readSharedAuthority(database, version, machine, profileId);
      return classifyRunAuthority({ database, version, missingRunSearch, requiresContinuation: () => stoppedStartupNeedsContinuation(database, machine, profileId) });
    });
  } catch (error) {
    if (error instanceof LocalizedRunDamageUnprovedError || !isSqliteDamage(error)) throw error;
    return { kind: "damaged" };
  }
}

function readSharedAuthority(database: DatabaseSync, version: number, machine: RuntimeAdmission, profileId: string): boolean {
  const meta = readMetaRow(database);
  if (meta.installation_id !== machine.locator.installationId || meta.profile_id !== profileId) throw new Error("profile-startup-foreign-binding");
  const missingRunSearch = normalizedNativeSchema(database) === expectedNativeSchema(version, true);
  if (!missingRunSearch) assertSettingsPagesReadable(database);
  return missingRunSearch;
}

function assertSettingsPagesReadable(database: DatabaseSync): void {
  try { readAppSettings(database); }
  catch (error) { if (isSqliteDamage(error)) throw error; }
}

function classifyRunAuthority(opened: OpenedAuthority): StartupFailureClassification {
  try { return classifyOpenedAuthority(opened); }
  catch (error) {
    if (hasUnprovedSourceClosure(error) || error instanceof LocalizedRunDamageUnprovedError) throw error;
    throw new LocalizedRunDamageUnprovedError("not-localized", error);
  }
}

function classifyOpenedAuthority(opened: OpenedAuthority): StartupFailureClassification {
  const { database, version, missingRunSearch } = opened;
  try { inspectNativeAuthority(database, version, false, missingRunSearch); }
  catch (error) { return classifyInspectionFailure(opened, error); }
  return missingRunSearch ? { kind: "missing-run-search-projection" } : { kind: "intact" };
}

function classifyInspectionFailure(opened: OpenedAuthority, failure: unknown): StartupFailureClassification {
  const { database, version, missingRunSearch, requiresContinuation } = opened;
  if (hasUnprovedSourceClosure(failure)) throw failure;
  if (version === CURRENT_AUTHORITY_SCHEMA_VERSION && !missingRunSearch && localizedRunDamage(database, () => assertReadLaneDatabase(database))) {
    if (requiresContinuation()) throw new LocalizedRunDamageUnprovedError("continuation-pending", failure);
    return { kind: "localized-run-damage" };
  }
  if (!storeIntegrityOk(database)) throw new LocalizedRunDamageUnprovedError("not-localized", failure);
  return { kind: "version-skew", error: new AuthorityFormatUnsupportedError("STORAGE_PROFILE_FORMAT_UNSUPPORTED", { cause: failure }) };
}
