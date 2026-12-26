import type { DatabaseSync, SQLTagStore, StatementSync } from "node:sqlite";
import { z } from "zod";
import type { AuthorityTableName, TableName } from "../../../../models/config/authority.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { RunRecordSchema } from "../../../../models/run/record.js";
import { RunEvidenceReceiptSchema } from "../../../../models/trust/evidence.js";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import { GateResultRecordSchema } from "../../../../models/workflow/gates.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { DelegationManifestSchema } from "../../../../rules/workflow/dependencies.js";
import { authorityIntegrityError } from "../authority-errors.js";
import { sqliteChanges } from "../authority-connection.js";
import type { ImmutableInsertResult } from "../authority-repositories.js";
import { assertConfirmationPublication, assertRefreshedReceiptSettlement, authenticateStoredResolutionAudit, authenticateStoredWriteResolution } from "../authority-run-evidence.js";
import { commandFromRow } from "../command-record-row.js";
import { deletedRunFromRow } from "../deleted-run-row.js";
import { extractedArtifactFromRow } from "../extracted-artifact-row.js";
import { generatedArtifactFromRow } from "../generated-artifacts.js";
import { importedArtifactFromRow } from "../imported-artifacts.js";
import { isNativeOrdinaryTable, nativeOrdinaryRecordFromRow, type NativeOrdinaryTable } from "../native-record-row.js";
import { runRecordFromRow } from "../run-record-row.js";
import { readRunSettlementRow } from "../run-settlement-row.js";
import { StoredArtifactKindSchema } from "../../../../models/storage/storage-vocabulary.js";

type NativeWrite = <Outcome extends Readonly<{ result: unknown; changes: number }>>(
  table: AuthorityTableName, operation: () => Outcome,
) => Outcome["result"];

type NativeRowsContext = {
  database: DatabaseSync;
  statements: SQLTagStore;
  tableReadStatements: Map<TableName, StatementSync>;
  write: NativeWrite;
};

type ImmutableRowInput<Schema extends z.ZodType> = {
  key: string;
  input: unknown;
  schema: Schema;
  createdAt: string;
};

function readCommandRow(context: NativeRowsContext, commandId: string) {
  return context.statements.get`SELECT * FROM commands WHERE id = ${commandId}`;
}

function tableReadStatement(context: NativeRowsContext, table: TableName): StatementSync {
  let statement = context.tableReadStatements.get(table);
  if (statement === undefined) {
    const key = table === "deleted_runs" ? "run_id"
      : table === "worker_pools" ? "workflow"
        : table === "auth_leases" ? "credential_key" : "id";
    statement = context.database.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`);
    context.tableReadStatements.set(table, statement);
  }
  return statement;
}

function parseNativeRow<Schema extends z.ZodType>(
  context: NativeRowsContext, table: NativeOrdinaryTable, row: unknown, schema: Schema,
): z.output<Schema> {
  return parseNativeRecord(context.database, row, { table, schema });
}

function readCheckpointRow(row: unknown) {
  try {
    return nativeOrdinaryRecordFromRow("run_checkpoints", row);
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw authorityIntegrityError("run-checkpoint-payload-invalid");
    throw error;
  }
}

function parseNativeRecord<Schema extends z.ZodType>(
  database: DatabaseSync, row: unknown, input: { table: NativeOrdinaryTable; schema: Schema; recordKey?: string },
): z.output<Schema> {
  const { table, schema, recordKey } = input;
  const record = table === "run_checkpoints" ? readCheckpointRow(row) : nativeOrdinaryRecordFromRow(table, row);
  if (table === "run_receipts") assertRefreshedReceiptSettlement(database, RunEvidenceReceiptSchema.parse(record), row);
  if (table === "write_intents") {
    authenticateStoredWriteResolution(database, record);
    assertConfirmationPublication(database, recordKey ?? z.object({ writeIntentId: z.string() }).parse(record).writeIntentId);
  }
  if (table === "command_audits") authenticateStoredResolutionAudit(database, record);
  return table === "run_checkpoints" && Object.is(schema, RunCheckpointRecordSchema)
    ? structuredClone(record) as z.output<Schema> : schema.parse(record);
}

function readArtifact(row: unknown) {
  const kind = z.object({ kind: StoredArtifactKindSchema }).parse(row).kind;
  return kind === "imported" ? importedArtifactFromRow(row) : kind === "generated" ? generatedArtifactFromRow(row) : extractedArtifactFromRow(row);
}

function readRecord<Schema extends z.ZodType>(
  context: NativeRowsContext, table: TableName, recordKey: string, schema: Schema,
): z.output<Schema> | undefined {
  if (table === "commands") {
    const row = readCommandRow(context, recordKey);
    return row === undefined ? undefined : schema.parse(commandFromRow(row));
  }
  if (table === "runs") {
    const row = context.statements.get`SELECT * FROM runs WHERE id = ${recordKey}`;
    if (row === undefined) return undefined;
    const record = runRecordFromRow(row);
    return Object.is(schema, RunRecordSchema) ? structuredClone(record) as z.output<Schema> : schema.parse(record);
  }
  if (table === "run_results") {
    const row = readRunSettlementRow(context.database, recordKey);
    return row === undefined ? undefined : schema.parse(nativeOrdinaryRecordFromRow("run_results", row));
  }
  const row = tableReadStatement(context, table).get(recordKey);
  if (row === undefined) return undefined;
  if (table === "deleted_runs") return schema.parse(deletedRunFromRow(row).receipt);
  if (table === "artifacts") return schema.parse(readArtifact(row));
  if (isNativeOrdinaryTable(table)) return parseNativeRecord(context.database, row, { table, schema, recordKey });
  throw new Error(`native reader is undefined for ${table}`);
}

function immutableColumns(
  table: Exclude<AuthorityTableName, "database_states">, record: unknown, key: string, payload: { json: string; createdAt: string },
): Record<string, string | number | null> {
  const { json, createdAt } = payload;
  if (table === "settings_snapshots") {
    const snapshot = ConfigSnapshotRecordSchema.parse(record);
    return { id: key, revision: snapshot.revision, fingerprint: snapshot.fingerprint, payload_json: json, captured_at: snapshot.capturedAt };
  }
  if (table === "run_delegations") {
    const delegation = DelegationManifestSchema.parse(record);
    return { id: key, parent_run_id: delegation.parentRunId, payload_json: json, created_at: createdAt };
  }
  if (table === "gate_results") {
    const gate = GateResultRecordSchema.parse(record);
    return { id: key, run_id: gate.runId, node_id: gate.nodeId, gate_id: gate.gateId, payload_json: json, created_at: createdAt };
  }
  throw new Error(`native immutable writer is undefined for ${table}`);
}

function insertSimpleRecord<Schema extends z.ZodType>(
  context: NativeRowsContext, table: Exclude<AuthorityTableName, "database_states">, input: ImmutableRowInput<Schema>,
): ImmutableInsertResult<z.output<Schema>> {
  const { key, schema, createdAt } = input;
  const record = schema.parse(input.input);
  const json = canonicalJsonStringify(record);
  return context.write(table, () => {
    const existing = readRecord(context, table, key, schema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new Error(`${table} key ${key} already exists with different content`);
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const columns = immutableColumns(table, record, key, { json, createdAt });
    const result = context.database.prepare(`INSERT INTO ${table} (${Object.keys(columns).join(",")})
        VALUES (${Object.keys(columns).map(() => "?").join(",")})`).run(...Object.values(columns));
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}

export function createNativeRows(database: DatabaseSync, write: NativeWrite) {
  const context = { database, statements: database.createTagStore(2), tableReadStatements: new Map<TableName, StatementSync>(), write };
  return {
    readCommandRow: (id: string) => readCommandRow(context, id),
    readRecord: <Schema extends z.ZodType>(table: TableName, key: string, schema: Schema) => readRecord(context, table, key, schema),
    parseNativeRow: <Schema extends z.ZodType>(table: NativeOrdinaryTable, row: unknown, schema: Schema) => parseNativeRow(context, table, row, schema),
    insertSimpleRecord: <Schema extends z.ZodType>(table: Exclude<AuthorityTableName, "database_states">, input: ImmutableRowInput<Schema>) =>
      insertSimpleRecord(context, table, input),
    clear: (): void => {
      context.statements.clear();
      context.tableReadStatements.clear();
    },
  };
}
