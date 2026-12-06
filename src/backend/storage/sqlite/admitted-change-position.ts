import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CHANGE_LOG_TABLE } from "../../../models/config/authority.js";
import { readIntPragma } from "./authority-connection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { storedRowContext, validateStoredRow } from "./authority-stored-rows.js";
import type { ChangeLogReader } from "./authority-change-admission.js";

export const AdmittedChangePositionSchema = z.strictObject({
  changeLogSeq: z.number().int().nonnegative(),
  schemaCookie: z.number().int(),
});
export type AdmittedChangePosition = z.infer<typeof AdmittedChangePositionSchema>;

const admittedImage = new AsyncLocalStorage<AdmittedChangePosition>();

export type AdmittingConnection = Readonly<{ state: Readonly<{ reader?: ChangeLogReader }>; validateChanges(): void; highWater(): number; schemaCookie(): number }>;

export function admittedChangePosition(connection: AdmittingConnection): AdmittedChangePosition | undefined {
  let refusal: unknown;
  try { connection.validateChanges(); }
  catch (error) { refusal = error; }
  const reader = connection.state.reader, high = connection.highWater(), cookie = connection.schemaCookie();
  if (refusal !== undefined || reader === undefined || reader.failed !== undefined || reader.wholeStore
    || reader.cursor !== high || reader.schemaCookie !== cookie) return undefined;
  return Object.freeze({ changeLogSeq: high, schemaCookie: cookie });
}

export function withAdmittedChangePosition<A extends unknown[], T>(position: AdmittedChangePosition | undefined, read: (...args: A) => T, ...args: A): T {
  return position === undefined ? read(...args) : admittedImage.run(position, read, ...args);
}

export function rowsAdmittedAt(database: DatabaseSync, expectedSchemaVersion: number): boolean {
  const position = admittedImage.getStore();
  if (position === undefined || expectedSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION || !database.isTransaction) return false;
  const high = z.object({ seq: z.number().int().nonnegative() }).optional()
    .parse(database.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(CHANGE_LOG_TABLE))?.seq ?? 0;
  return high === position.changeLogSeq && readIntPragma(database, "schema_version") === position.schemaCookie;
}

export function validateUnloggedRows(database: DatabaseSync, expectedSchemaVersion: number): number {
  const row = z.record(z.string(), z.unknown()).parse(database.prepare("SELECT * FROM database_states WHERE id=1").get());
  validateStoredRow(storedRowContext(database, expectedSchemaVersion), "database_states", row);
  return 1;
}
