import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AuthorityUpgradeRecordSchema } from "../../../../models/config/authority.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { readIntPragma, readMetaRow } from "../authority-connection.js";
import { AuthoritySchemaVersionError } from "../authority-errors.js";
import { assertPublishedAssistantNumbering } from "../authority-inspection.js";
import { assertAuthorityUpgradeAppend } from "../authority-upgrades.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS, isCurrentAuthoritySchemaVersion } from "../migrations.js";
import { execMigrationStatement } from "../worker-custody-migration.js";

export function admitExistingSchema(database: DatabaseSync): number {
  if (readIntPragma(database, "application_id") !== AUTHORITY_APPLICATION_ID) throw new Error("authority database is not the HR authority store");
  const version = readIntPragma(database, "user_version");
  assertPublishedAssistantNumbering(database);
  if (!isCurrentAuthoritySchemaVersion(version)) throw new AuthoritySchemaVersionError(version);
  if (readMetaRow(database).schema_version !== version) throw new Error("authority schema metadata disagrees with user_version");
  return version;
}

export function runMigrations(database: DatabaseSync, admission: RuntimeAdmission, clock: Clock): void {
  database.exec("BEGIN EXCLUSIVE");
  try {
    for (const migration of SQLITE_MIGRATIONS) for (const statement of migration.statements) execMigrationStatement(database, statement);
    const now = clock.now().toISOString();
    database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id) VALUES(1,?,0,?,0,'ready',?,?)")
      .run(CURRENT_AUTHORITY_SCHEMA_VERSION, now, admission.profileBinding.installationId, admission.profileBinding.profileId);
    const baseline = AuthorityUpgradeRecordSchema.parse({ recordKey: randomUUID(), upgradeId: "fresh", phase: "baseline",
      fromSchemaVersion: 0, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, by: LOCAL_OPERATOR_ACTOR_ID, recordedAt: now });
    assertAuthorityUpgradeAppend(database, { type: "initialize" }, baseline.phase);
    database.prepare("INSERT INTO database_upgrades(id,upgrade_id,phase,backup_digest,payload_json,created_at) VALUES(?,?,?,NULL,?,?)")
      .run(baseline.recordKey, baseline.upgradeId, baseline.phase, canonicalJsonStringify(baseline), now);
    database.exec(`PRAGMA user_version = ${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}`);
    database.exec(`PRAGMA application_id = ${String(AUTHORITY_APPLICATION_ID)}`);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
