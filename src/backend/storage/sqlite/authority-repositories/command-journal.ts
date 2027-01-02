import type { OperatorGateResultRecord } from "../../../../models/workflow/gates.js";
import { matchesGateTransition } from "../../../../rules/runs/gate-settlement.js";
import { z } from "zod";
import { deriveBulkChildCommand, deriveBulkChildCommandId } from "../../../../rules/commands/command-groups.js";
import { CommandRowStateSchema } from "../../../../rules/commands/command-lifecycle.js";
import {
  AuthorityCommandRecordSchema, BulkParentCommandRecordSchema, BulkRunCommandAcceptanceRecordSchema, CommandAuditRecordSchema,
  StartCommandRequestSchema, CommandIdReusedError, CommandIdentityConflictError, CommandRequestSchema, type StoredAuthorityCommandRecordSchema,
} from "../../../../rules/commands/commands.js";
import { parseCommand } from "../../../../rules/commands/parse-command.js";
import { CommandIdSchema, RunIdSchema, WriteAttemptIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { authorityIntegrityError } from "../authority-errors.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { JsonRowSchema } from "../authority-run-evidence.js";
import { commandFromRow } from "../command-record-row.js";
import type { AuthorityConnection, AuthorityNativeOperations } from "./connection.js";
type IdentityConnection = Pick<AuthorityConnection, "bulkReservations" | "ownsCredentialCommandId" | "prepare" | "readCommandRow" | "transactionMode">;
type CommandConnection = IdentityConnection & Pick<AuthorityConnection, "authorityWrite" | "saveDecisionRows" | "saveDecisionScope" | "parseNativeRow" | "readRecord"> & Readonly<{
  delegation: Pick<AuthorityConnection["delegation"], "isOwnAuthority">;
  nativeOperations: Pick<AuthorityNativeOperations, "insertNativeCommand" | "settleNativeCommand">;
}>;
type CommandJournalRepositories = Pick<AuthorityRepositories, "commandAudits" | "commands">;
type StoredCommand = z.infer<typeof StoredAuthorityCommandRecordSchema>;
const RecordKeyRowSchema = z.strictObject({ id: z.string() });
const ProtectedSettingsWriteIdLookupSchema = z.strictObject({ writeId: z.uuid(), excludingCommandId: CommandIdSchema });
function readParentId(connection: IdentityConnection, commandId: string) {
  const row = connection.prepare("SELECT parent_id AS parent_id FROM commands WHERE id = ?").get(commandId);
  return row === undefined ? undefined : z.strictObject({ parent_id: z.string().nullable() }).parse(row).parent_id;
}
function getBulk(connection: IdentityConnection, commandId: string) {
  const row = connection.readCommandRow(commandId);
  if (row === undefined) return undefined;
  const stored = commandFromRow(row);
  if (!("kind" in stored) || stored.kind !== "bulk-parent") throw new CommandIdentityConflictError();
  return BulkParentCommandRecordSchema.parse(stored).acceptance;
}
function assertParentMembership(connection: IdentityConnection, record: StoredCommand, parentCommandId: string): void {
  const acceptance = getBulk(connection, parentCommandId);
  if (acceptance === undefined || !("family" in record) || record.family !== "run"
    || !acceptance.request.targets.some((target) => canonicalJsonStringify(deriveBulkChildCommand(acceptance.request, target)) === canonicalJsonStringify(record))) {
    throw new CommandIdentityConflictError("command-group invalid parent membership");
  }
}
type ReservationConnection = Pick<AuthorityConnection, "prepare"> & Readonly<{ savepointRollbacks(): number }>;
function readBulkReservations(connection: ReservationConnection): ReadonlyMap<string, readonly string[]> {
  const parents = new Map<string, string[]>();
  for (const row of connection.prepare("SELECT request_json AS payload_json FROM commands WHERE family = 'bulk-parent'").all()) {
    const { bulkCommandId, request } = BulkParentCommandRecordSchema.parse(JSON.parse(JsonRowSchema.parse(row).payload_json)).acceptance;
    for (const target of request.targets) {
      const childId = deriveBulkChildCommandId(bulkCommandId, target.runId);
      parents.set(childId, [...parents.get(childId) ?? [], bulkCommandId]);
    }
  }
  return parents;
}
export function createBulkReservationReads(connection: ReservationConnection): AuthorityConnection["bulkReservations"] {
  let held: Readonly<{ rollbacks: number; parents: ReadonlyMap<string, readonly string[]> }> | undefined;
  return Object.freeze({
    parentsOf(childId: string): readonly string[] {
      const rollbacks = connection.savepointRollbacks();
      if (held?.rollbacks !== rollbacks) held = { rollbacks, parents: readBulkReservations(connection) };
      return held.parents.get(childId) ?? [];
    },
    forget(): void { held = undefined; },
  });
}
function assertReservedChildHasParent(connection: IdentityConnection, record: StoredCommand, parentCommandId?: string): void {
  if (connection.bulkReservations.parentsOf(record.commandId).some(parentId => parentId !== parentCommandId))
    throw new CommandIdentityConflictError("command-group child identity requires its parent");
}
function assertParentReservesNewIdentities(connection: IdentityConnection, record: StoredCommand): void {
  if (!("kind" in record) || record.kind !== "bulk-parent" || readParentId(connection, record.commandId) !== undefined) return;
  for (const target of record.acceptance.request.targets) {
    const childId = deriveBulkChildCommandId(record.commandId, target.runId);
    if (childId === record.commandId || connection.ownsCredentialCommandId(childId)
      || readParentId(connection, childId) !== undefined) throw new CommandIdentityConflictError("command-group parent reserves an existing command identity");
  }
}
function assertStoredRequestMatches(connection: IdentityConnection, record: StoredCommand): void {
  const row = connection.prepare("SELECT request_json AS payload_json FROM commands WHERE id = ?").get(record.commandId);
  if (row === undefined || canonicalJsonStringify(JSON.parse(JsonRowSchema.parse(row).payload_json) as unknown) === canonicalJsonStringify(record)) return;
  if ("family" in record && record.family === "intake") throw new CommandIdentityConflictError("Cannot replay a changed spreadsheet request");
  if ("family" in record && (record.family === "settings" || record.family === "failure-resolution"
    || record.family === "assistant-model-preference" || record.family === "ocr-review")) throw new CommandIdentityConflictError();
  throw new CommandIdReusedError(record.commandId);
}
export function assertCommandIdentity(connection: IdentityConnection, record: StoredCommand, parentCommandId?: string): void {
  if (connection.transactionMode() !== "authority") throw new Error("command identity admission requires an authority transaction");
  if (parentCommandId !== undefined) assertParentMembership(connection, record, parentCommandId);
  const existingParentId = readParentId(connection, record.commandId);
  if (existingParentId !== undefined && existingParentId !== (parentCommandId ?? null)) throw new CommandIdentityConflictError("command-group different-parent replay");
  assertReservedChildHasParent(connection, record, parentCommandId);
  assertParentReservesNewIdentities(connection, record);
  const protectedCommand = "family" in record && record.family === "settings" && record.type === "apply-protected-settings";
  if (!protectedCommand && connection.ownsCredentialCommandId(record.commandId)) throw new CommandIdentityConflictError();
  assertStoredRequestMatches(connection, record);
}
export function listStarts(connection: Pick<CommandConnection, "prepare">, state: "admitted" | "refused", ids?: readonly string[]) {
  const filter = ids === undefined ? "" : "AND id IN (SELECT value FROM json_each(?))";
  return connection.prepare(`SELECT * FROM commands WHERE family='start' AND state=?
    AND (outcome_json IS NULL OR json_extract(outcome_json,'$.result.code')='RUN_START_FAILED') ${filter} ORDER BY id`)
    .all(state, ...(ids === undefined ? [] : [JSON.stringify(ids)])).map(row => StartCommandRequestSchema.parse(commandFromRow(row)));
}
const WRITE_ANSWERS = ["recheck-write", "resolve-write-absent", "fail-read-back"] as const;
type RunCommandKind = Readonly<{ family: "run"; type: "resume" | "rename" | "bump" | "pause" | (typeof WRITE_ANSWERS)[number] }>
  | Readonly<{ family: "worker-browser"; type: "check-parked-write" }>;
type RunCommandRead = RunCommandKind & Readonly<{ appliedOnly?: boolean }>;
function runCommandFilter({ family, type, appliedOnly }: RunCommandRead, id: string, version?: number) {
  if (type === "pause" && appliedOnly === false && version !== undefined) return { values: [id, version],
    filter: `family='application' AND json_extract(request_json,'$.type')='pause-all-and-quit'
      AND EXISTS (SELECT 1 FROM json_each(request_json,'$.payload.targets') WHERE json_extract(value,'$.runId')=? AND json_extract(value,'$.expectedVersion')=?)` };
  const kinds = type === "pause" ? ["pause", "pause-all", "pause-all-and-quit", "pause-worker"] : ["resume", "resume-worker"];
  if ((type === "pause" || appliedOnly) && version !== undefined) return { values: [JSON.stringify(kinds), id, version, version + 1],
    filter: `family IN ('run','application','worker-browser') AND json_extract(request_json,'$.type') IN (SELECT value FROM json_each(?))
       AND outcome_json=(SELECT payload_json FROM command_audits WHERE command_id=commands.id)
       AND EXISTS (SELECT 1 FROM json_each(outcome_json,'$.versionChanges') WHERE json_extract(value,'$.target.runId')=?
       AND json_extract(value,'$.before')=? AND json_extract(value,'$.after')=?)` };
  return { values: [family, type, id, version ?? null, version ?? null],
    filter: `family=? AND json_extract(request_json,'$.type')=? AND json_extract(request_json,'$.target.runId')=?
       AND (? IS NULL OR json_extract(request_json,'$.target.expectedVersion')=?)` };
}
function selectCommands(where: string, columns = "*") {
  return `SELECT ${columns} FROM commands WHERE ${where}`;
}
function listRunCommands(connection: CommandConnection, kind: RunCommandRead, runId: string, version?: number) {
  const { filter, values } = runCommandFilter(kind, RunIdSchema.parse(runId), version);
  return connection.prepare(selectCommands(`${filter} ORDER BY id`)).all(...values).map(row => parseCommand(commandFromRow(row)));
}
function listSaveDecisions(connection: CommandConnection, runId: string, attemptId?: string) {
  return connection.saveDecisionRows(selectCommands, RunIdSchema.parse(runId), WriteAttemptIdSchema.optional().parse(attemptId)).map(row => {
    const command = parseCommand(commandFromRow(row)), audit = findAuditByCommand(connection, command.commandId);
    const { outcome_json } = z.object({ outcome_json: z.string().nullable() }).parse(row);
    if (outcome_json !== (audit === undefined ? null : canonicalJsonStringify(audit))) throw authorityIntegrityError("command-audit-settlement-mismatch");
    return { command, audit };
  });
}
function listUnsettledParkedChecks(connection: CommandConnection, runId: string) {
  return listRunCommands(connection, { family: "worker-browser", type: "check-parked-write" }, runId)
    .filter(check => findAuditByCommand(connection, check.commandId) === undefined);
}

function insertCommand(connection: CommandConnection, input: unknown, parentCommandId?: string) {
  const record = parseCommand(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("commands", () => {
    assertCommandIdentity(connection, record, parentCommandId);
    const existing = connection.readRecord("commands", record.commandId, CommandRequestSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new CommandIdReusedError(record.commandId);
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = { changes: connection.nativeOperations.insertNativeCommand(record, parentCommandId) };
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}

function getCommand(connection: CommandConnection, commandId: string) {
  const record = connection.readRecord("commands", commandId, z.union([CommandRequestSchema, BulkParentCommandRecordSchema]));
  if (record !== undefined && "kind" in record) throw new CommandIdentityConflictError();
  return record;
}
function findProtectedSettingsCommandIdByWriteId(connection: CommandConnection, input: unknown) {
  const { writeId, excludingCommandId } = ProtectedSettingsWriteIdLookupSchema.parse(input);
  const row = connection.prepare(`SELECT id FROM commands WHERE family = 'settings' AND id <> ?
              AND json_extract(request_json, '$.type') = 'apply-protected-settings'
              AND json_extract(request_json, '$.payload.writeId') = ?
            ORDER BY id LIMIT 1`).get(excludingCommandId, writeId);
  return row === undefined ? undefined : CommandIdSchema.parse(RecordKeyRowSchema.parse(row).id);
}

function acceptBulk(connection: CommandConnection, input: unknown) {
  const acceptance = BulkRunCommandAcceptanceRecordSchema.parse(input);
  const parent = BulkParentCommandRecordSchema.parse({ kind: "bulk-parent", commandId: acceptance.bulkCommandId, acceptance });
  return connection.authorityWrite("commands", () => {
    assertCommandIdentity(connection, parent);
    const existing = getBulk(connection, parent.commandId);
    if (existing !== undefined) return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    const result = { changes: connection.nativeOperations.insertNativeCommand(parent) };
    connection.bulkReservations.forget();
    return { result: Object.freeze({ state: "inserted" as const, record: acceptance }), changes: sqliteChanges(result.changes) };
  });
}

function readAudit(connection: CommandConnection, commandId: string, duplicateMessage: (count: number) => string) {
  const rows = connection.prepare("SELECT * FROM command_audits WHERE command_id=? ORDER BY id").all(commandId);
  if (rows.length > 1) throw authorityIntegrityError(duplicateMessage(rows.length));
  return rows[0] === undefined ? undefined : connection.parseNativeRow("command_audits", rows[0], CommandAuditRecordSchema);
}
function findAuditByCommand(connection: CommandConnection, id: string) {
  return readAudit(connection, id, count => `command ${id} has ${String(count)} recorded audits; exactly one outcome may exist`);
}
function appliedGateCommand(connection: CommandConnection, command: z.infer<typeof CommandRequestSchema>, gate: OperatorGateResultRecord) {
  const audit = findAuditByCommand(connection, gate.commandId);
  return audit !== undefined && matchesGateTransition(gate, audit)
    && canonicalJsonStringify(audit.request) === canonicalJsonStringify(command);
}

function matchesGateApproval(connection: CommandConnection, gate: OperatorGateResultRecord): boolean {
  const command = getCommand(connection, gate.commandId);
  if (command?.family !== "gate" || command.type !== "resolve-gate") return false;
  return command.commandId === gate.commandId && command.target.runId === gate.runId && command.target.gateId === gate.gateId
    && command.target.expectedVersion === gate.expectedVersion && command.requestedBy === gate.resolvedBy
    && appliedGateCommand(connection, command, gate)
    && canonicalJsonStringify(command.payload.result) === canonicalJsonStringify(gate.result);
}

function readForNotice(connection: CommandConnection, commandId: string) {
  const row = connection.readCommandRow(CommandIdSchema.parse(commandId));
  if (row === undefined) return undefined;
  const stored = commandFromRow(row);
  if (!("family" in stored)) return undefined;
  const request = parseCommand(stored);
  const state = CommandRowStateSchema.parse(z.object({ state: z.string() }).parse(row).state);
  const audit = findAuditByCommand(connection, request.commandId);
  return audit === undefined ? { request, state } : { request, state, result: audit.result };
}
function listBulkChildren(connection: CommandConnection, bulkCommandId: string) {
  return connection.prepare("SELECT id FROM commands WHERE parent_id = ? ORDER BY id").all(CommandIdSchema.parse(bulkCommandId)).map(row => {
    const child = readForNotice(connection, RecordKeyRowSchema.parse(row).id);
    if (child === undefined) throw new Error("bulk-child-notice-missing");
    return child;
  });
}

function insertAudit(connection: CommandConnection, input: unknown) {
  const record = CommandAuditRecordSchema.parse(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("command_audits", () => {
    const existing = connection.readRecord("command_audits", record.auditId, CommandAuditRecordSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new Error(`command audit ${record.auditId} already exists with different content`);
      return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO command_audits (id, command_id, code, payload_json, created_at) VALUES (?, ?, ?, ?, ?)
            `).run(record.auditId, record.request.commandId, "code" in record.result ? record.result.code : null, json, record.completedAt);
    connection.nativeOperations.settleNativeCommand(record);
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}
function parkedWriteChecks(connection: CommandConnection, runId: string) {
  return connection.prepare(`SELECT * FROM command_audits WHERE json_extract(payload_json,'$.request.type')='check-parked-write'
          AND json_extract(payload_json,'$.request.target.runId')=? ORDER BY created_at, id`).all(RunIdSchema.parse(runId))
    .map(row => connection.parseNativeRow("command_audits", row, CommandAuditRecordSchema));
}
function parkedWriteSelections(connection: CommandConnection, runId: string, writeAttemptId: string) {
  return connection.prepare(`SELECT * FROM command_audits
          WHERE json_extract(payload_json,'$.request.type')='recheck-write' AND json_extract(payload_json,'$.request.source')='run-detail'
            AND json_extract(payload_json,'$.result.state')='applied' AND json_type(payload_json,'$.request.payload.transactionId')='text'
            AND json_extract(payload_json,'$.request.target.runId')=? AND json_extract(payload_json,'$.request.target.writeAttemptId')=? ORDER BY id`)
    .all(RunIdSchema.parse(runId), WriteAttemptIdSchema.parse(writeAttemptId)).map(row => connection.parseNativeRow("command_audits", row, CommandAuditRecordSchema));
}

export function createCommandJournalRepositories(connection: CommandConnection): CommandJournalRepositories {
  return {
    commands: Object.freeze({
      listStarts: (state: "admitted" | "refused") => listStarts(connection, state),
      listRunRenames: (runId: string, expectedVersion: number) => listRunCommands(connection, { family: "run", type: "rename" }, runId, expectedVersion),
      listRunResumes: (runId: string, expectedVersion: number, appliedOnly = false) => listRunCommands(connection, { family: "run", type: "resume", appliedOnly }, runId, expectedVersion),
      listRunBumpCommands: (runId: string) => listRunCommands(connection, { family: "run", type: "bump" }, runId),
      listRunPauses: (runId: string, version?: number, appliedOnly = true) => listRunCommands(connection, { family: "run", type: "pause", appliedOnly }, runId, version),
      listRunWriteAnswers: (runId: string) => WRITE_ANSWERS.flatMap(type => listRunCommands(connection, { family: "run", type }, runId)),
      saveDecisionScope: (repositories: AuthorityRepositories) => connection.delegation.isOwnAuthority(repositories) ? connection.saveDecisionScope() : undefined,
      listSaveDecisions: (runId: string, attemptId?: string) => listSaveDecisions(connection, runId, attemptId),
      listUnsettledParkedChecks: (runId: string) => listUnsettledParkedChecks(connection, runId),
      assertIdentity: (input: unknown, parentCommandId?: string) => { assertCommandIdentity(connection, AuthorityCommandRecordSchema.parse(input), parentCommandId); },
      insert: (input: unknown, parentCommandId?: string) => insertCommand(connection, input, parentCommandId),
      get: (commandId: string) => getCommand(connection, commandId),
      getWithSettlement: (commandId: string) => {
        const row = connection.readCommandRow(CommandIdSchema.parse(commandId));
        if (row === undefined) return undefined;
        const request = commandFromRow(row);
        if ("kind" in request) throw new CommandIdentityConflictError();
        return { request, outcome: z.object({ outcome_json: z.string().nullable() }).parse(row).outcome_json };
      },
      getSettingsHistory: (commandId: string) => connection.readRecord("commands", commandId, CommandRequestSchema),
      findProtectedSettingsCommandIdByWriteId: (input: unknown) => findProtectedSettingsCommandIdByWriteId(connection, input),
      parentId: (commandId: string) => readParentId(connection, commandId),
      acceptBulk: (input: unknown) => acceptBulk(connection, input),
      getBulk: (commandId: string) => getBulk(connection, commandId),
      matchesOutcome: (id: string, audit: z.infer<typeof CommandAuditRecordSchema>, state: "refused" | "succeeded") => {
        const row = z.object({ state: CommandRowStateSchema, outcome_json: z.string().nullable() }).parse(connection.readCommandRow(id));
        return row.state === state && row.outcome_json === canonicalJsonStringify(audit);
      },
      matchesGateApproval: (gate: OperatorGateResultRecord) => matchesGateApproval(connection, gate),
      readForNotice: (commandId: string) => readForNotice(connection, commandId),
      listBulkChildren: (bulkCommandId: string) => listBulkChildren(connection, bulkCommandId),
    }),
    commandAudits: Object.freeze({
      insert: (input: unknown) => insertAudit(connection, input),
      get: (auditId: string) => connection.readRecord("command_audits", auditId, CommandAuditRecordSchema),
      parkedWriteChecks: (runId: string) => parkedWriteChecks(connection, runId),
      parkedWriteSelections: (runId: string, writeAttemptId: string) => parkedWriteSelections(connection, runId, writeAttemptId),
      findSettingsHistory: (id: string) => readAudit(connection, id, () => "historical settings command has ambiguous audits"),
      findByCommand: (id: string) => findAuditByCommand(connection, id),
    }),
  };
}
