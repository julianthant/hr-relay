import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AuthorityTableNameSchema, type AuthorityTableName } from "../../../../models/config/authority.js";
import { CommandIdSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { removeArtifactDeletionFile } from "../../artifacts/content-addressed-artifact-writer.js";
import { deletionArtifactReferenceMatcher } from "../artifact-references.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityLifecycleHooks } from "../authority-repositories.js";
import { NativeCommandAuditSchema, commandFromRow, settledRunDeletionIds } from "../command-record-row.js";
import { deletedRunFromRow } from "../deleted-run-row.js";
import { deletionArtifactValues } from "../native-run-deletion.js";
import { nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { authorityWrite } from "./transaction-scope.js";
import { validateAuthorityRecordSchemas } from "../authority-stored-rows.js";
import type { SessionReader } from "./session.js";

export type RunDeletionFileConnection = Readonly<{
  prepare: DatabaseSync["prepare"];
  admission(): RuntimeAdmission;
  transactionDepth(): number;
  validateRecordSchemas(): void;
  artifactValues(table: AuthorityTableName, row: Record<string, unknown>): ReturnType<typeof deletionArtifactValues>;
  afterFileRemoved: NonNullable<AuthorityLifecycleHooks["afterDeletionFileRemoved"]>;
  write<T>(work: () => Readonly<{ result: T; changes: number }>): T;
}>;

type Request = Readonly<{ runId: string; commandId: string }>;
type Deletion = ReturnType<typeof deletedRunFromRow>;

function assertCommittedDeletion(connection: Pick<RunDeletionFileConnection, "transactionDepth" | "admission">): void {
  if (connection.transactionDepth() !== 0) throw new Error("run-deletion-cleanup-requires-committed-receipt");
  connection.admission().assertWritable();
}

function readCommittedDeletion(connection: Pick<RunDeletionFileConnection, "prepare">, request: Request): Deletion {
  const raw = connection.prepare("SELECT * FROM deleted_runs WHERE run_id=?").get(request.runId);
  if (raw === undefined) throw new Error("run-deletion-cleanup-receipt-missing");
  const deletion = deletedRunFromRow(raw);
  if (deletion.receipt.commandId !== request.commandId) throw new Error("run-deletion-cleanup-command-mismatch");
  const commandRaw = connection.prepare("SELECT * FROM commands WHERE id=?").get(request.commandId);
  if (commandRaw === undefined) throw new Error("run-deletion-cleanup-command-missing");
  const command = commandFromRow(commandRaw);
  const auditRows = connection.prepare("SELECT * FROM command_audits WHERE command_id=?").all(request.commandId);
  if (auditRows.length !== 1) throw new Error("run-deletion-cleanup-audit-missing");
  const audit = NativeCommandAuditSchema.parse(nativeOrdinaryRecordFromRow("command_audits", auditRows[0]));
  if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)
    || z.object({ state: z.literal("succeeded"), outcome_json: z.string() }).parse(commandRaw).outcome_json !== canonicalJsonStringify(audit)
    || !settledRunDeletionIds(audit)?.includes(request.runId)) throw new Error("run-deletion-cleanup-settlement-mismatch");
  return deletion;
}

function retainedDeletionDigests(
  connection: Pick<RunDeletionFileConnection, "prepare" | "artifactValues">, pending: readonly Deletion[],
): ReadonlySet<string> {
  const removals = pending.flatMap(deletion => deletion.files.filter(file => file.disposition === "remove").map(file => file.ref));
  const referenced = new Set<string>(), referencesIn = deletionArtifactReferenceMatcher(removals);
  if (removals.length === 0) return referenced;
  for (const table of AuthorityTableNameSchema.options.filter(table => table !== "deleted_runs")) {
    for (const row of connection.prepare(`SELECT * FROM ${table}`).iterate()) {
      for (const value of connection.artifactValues(table, row)) referencesIn(value).forEach(digest => referenced.add(digest));
    }
  }
  return referenced;
}

function removeCommittedDeletionFiles(
  connection: Pick<RunDeletionFileConnection, "prepare" | "admission" | "afterFileRemoved">,
  deletion: Deletion, referenced: ReadonlySet<string>,
): void {
  for (const file of deletion.files.filter(file => file.disposition === "remove")) {
    if (referenced.has(file.ref.sha256)) throw new Error("run-deletion-cleanup-file-still-referenced");
    removeArtifactDeletionFile(connection.admission(), file);
    connection.afterFileRemoved({ runId: deletion.receipt.runId, digest: file.ref.sha256 });
  }
  const changed = connection.prepare("UPDATE deleted_runs SET cleanup_state='complete' WHERE run_id=? AND cleanup_state='pending'").run(deletion.receipt.runId);
  if (sqliteChanges(changed.changes) !== 1) throw new Error("run-deletion-cleanup-cas-lost");
}

function settleCommittedRunDeletionFiles(connection: RunDeletionFileConnection, requests: readonly Request[]): number {
  assertCommittedDeletion(connection);
  if (requests.length === 0) return 0;
  return connection.write(() => {
    const deletions = requests.map(request => readCommittedDeletion(connection, request));
    const pending = deletions.filter(deletion => deletion.cleanupState === "pending");
    if (pending.length > 0) connection.validateRecordSchemas();
    const referenced = retainedDeletionDigests(connection, pending);
    for (const deletion of pending) removeCommittedDeletionFiles(connection, deletion, referenced);
    return { result: deletions.length, changes: pending.length };
  });
}

export function resumeRunDeletionFiles(connection: RunDeletionFileConnection): number {
  assertCommittedDeletion(connection);
  const pending = connection.prepare("SELECT * FROM deleted_runs WHERE cleanup_state='pending' ORDER BY deleted_at,run_id").all()
    .map(row => deletedRunFromRow(row).receipt);
  return settleCommittedRunDeletionFiles(connection, pending.map(receipt => ({ runId: receipt.runId, commandId: receipt.commandId })));
}

export function settleRunDeletionFiles(connection: RunDeletionFileConnection, input: unknown): "complete" {
  const request = z.strictObject({ runIds: z.array(RunIdSchema), commandId: CommandIdSchema }).parse(input);
  settleCommittedRunDeletionFiles(connection, request.runIds.map(runId => ({ runId, commandId: request.commandId })));
  return "complete";
}

export function bindRunDeletionFileConnection(session: SessionReader<"admission" | "database" | "lifecycleHooks" | "transactionConnection" | "transactionState">): RunDeletionFileConnection {
  return {
    prepare: sql => session().database.prepare(sql),
    admission: () => session().admission,
    transactionDepth: () => session().transactionState.depth,
    validateRecordSchemas: () => validateAuthorityRecordSchemas(session().database),
    artifactValues: (table, row) => deletionArtifactValues(session().database, table, row),
    afterFileRemoved: event => { session().lifecycleHooks?.afterDeletionFileRemoved?.(event); },
    write: work => authorityWrite(session().transactionConnection, "deleted_runs", work),
  };
}
