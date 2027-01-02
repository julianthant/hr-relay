import { z } from "zod";
import { AuthorityCommandAuditRecordSchema, AuthorityCommandRecordSchema, CommandIdReusedError, RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { GateIdSchema, PositiveIntSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { authorityIntegrityError } from "../authority-errors.js";
import { sqliteChanges } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { matchesStoredLifecycleOutcome, RunInterruptAuditProofError } from "../native-lifecycle-request.js";
import { bindRunReceipts, lifecycleCommandFromRow, onlyLifecycleCommand, pauseAcknowledgment } from "../lifecycle-receipt-rows.js";
import { CanonicalPauseRequestSchema } from "../run-store-contracts.js";
import type { JournalConnection, LifecycleLookupRow, RunResultRead } from "./connection.js";
type LifecycleCommand = z.infer<typeof RunLifecycleCommandRecordSchema>;
type LifecycleAudit = z.infer<typeof RunLifecycleCommandAuditRecordSchema>;
const InvocationMatchRowSchema = z.looseObject({ ambiguous: z.literal([0, 1]) });
const lifecycleCommandOrder = (left: LifecycleLookupRow, right: LifecycleLookupRow) => left.commandId < right.commandId ? -1 : left.commandId > right.commandId ? 1 : 0;
const lifecycleVersionOrder = (left: LifecycleLookupRow, right: LifecycleLookupRow) => (right.version ?? 0) - (left.version ?? 0);
function getCommand(connection: JournalConnection, commandId: string) {
  return connection.readProjectedCommand(commandId, () => connection.readRecord("commands", commandId, AuthorityCommandRecordSchema));
}
function commandAuditRows(connection: JournalConnection, scope: "point" | "batch", value: string) {
  const index = connection.runQueries.historyOwned() ? "" : " INDEXED BY command_audits_command_idx", predicate = scope === "point" ? "command_id = ?" : "command_id IN (SELECT value FROM json_each(?))";
  return connection.prepare(`SELECT * FROM command_audits${index} WHERE ${predicate} ORDER BY id`).all(value);
}
function commandReceiptRows(connection: JournalConnection, selection: "ids" | "source" | "hold", ...values: string[]) {
  const index = selection === "source" && !connection.runQueries.historyOwned() ? " INDEXED BY commands_source_command_idx" : "", source = "family='run-lifecycle' AND json_extract(request_json,'$.request.sourceCommandId')=?";
  const where = selection === "ids" ? "id IN (SELECT value FROM json_each(?))"
    : selection === "source" ? `${source} AND json_extract(request_json,'$.operation') IN ('recover','delegation-retry')`
    : `${source} AND json_extract(request_json,'$.operation')='delegation-retry' AND json_extract(request_json,'$.request.continuationOwner.runId')=?`;
  return connection.prepare(`SELECT * FROM commands${index} WHERE ${where}`).all(...values);
}
function findAuditByCommand(connection: JournalConnection, commandId: string) {
  return connection.readProjectedAudit(commandId, () => {
    const rows = commandAuditRows(connection, "point", commandId);
    if (rows.length > 1) throw authorityIntegrityError(`command ${commandId} has ${String(rows.length)} recorded audits; exactly one outcome may exist`);
    const row = rows[0];
    return row === undefined ? undefined : connection.parseNativeRow("command_audits", row, AuthorityCommandAuditRecordSchema);
  });
}
function auditOfCommand(connection: JournalConnection, command: LifecycleCommand): LifecycleAudit | undefined {
  const audit = findAuditByCommand(connection, command.commandId);
  return audit !== undefined && "kind" in audit && audit.kind === "run-lifecycle"
    && canonicalJsonStringify(audit.request) === canonicalJsonStringify(command) ? audit : undefined;
}
const outcomeJson = (row: unknown) => z.object({ outcome_json: z.string() }).parse(row).outcome_json;
const interruptResult = (row: unknown) => RunLifecycleCommandAuditRecordSchema.parse(JSON.parse(outcomeJson(row))).result;
function tiedInterrupts(left: LifecycleAudit["result"], right: LifecycleAudit["result"]) {
  return left.kind === "run" && right.kind === "run" && left.appliedVersion === right.appliedVersion;
}
function assertInterruptUnambiguous(connection: JournalConnection, audit: LifecycleAudit, previousRow: unknown): void {
  const other = findAuditByCommand(connection, lifecycleCommandFromRow(previousRow).commandId);
  if (other !== undefined && "kind" in other && other.kind === "run-lifecycle"
    && tiedInterrupts(other.result, audit.result)) throw new Error(`run-${audit.request.operation}-audit-ambiguous`);
}
function findInterrupt(connection: JournalConnection, operation: "pause" | "resume", runId: string, throughVersion = Number.MAX_SAFE_INTEGER) {
  const id = RunIdSchema.parse(runId), projected = operation === "pause" ? undefined : connection.projectedLifecycleRows(id);
  const [row, previous] = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND json_extract(request_json,'$.operation')=?
            AND (?='resume' OR json_extract(request_json,'$.request.expectedVersion')=json_extract(outcome_json,'$.result.appliedVersion')-1)
            AND json_extract(outcome_json,'$.result.kind')='run' AND json_extract(outcome_json,'$.result.runId')=? AND json_extract(outcome_json,'$.result.appliedVersion')<=?
            ORDER BY CAST(json_extract(outcome_json,'$.result.appliedVersion') AS INTEGER) DESC LIMIT 2`).all(operation, operation, id, throughVersion)
    : projected.filter(entry => entry.operation === operation && entry.resultKind === "run" && entry.resultRunId === id
      && entry.version !== null && entry.version <= throughVersion).sort(lifecycleVersionOrder).slice(0, 2).map(entry => entry.row);
  if (row === undefined) return undefined;
  if (previous !== undefined && tiedInterrupts(interruptResult(row), interruptResult(previous))) throw new Error(`run-${operation}-audit-ambiguous`);
  const audit = auditOfCommand(connection, lifecycleCommandFromRow(row));
  if (audit !== undefined && previous !== undefined) assertInterruptUnambiguous(connection, audit, previous);
  if (audit === undefined || !matchesStoredLifecycleOutcome(row, audit)) throw new RunInterruptAuditProofError(id, operation);
  return audit;
}
function findContinuationIssue(connection: JournalConnection, runId: string, appliedVersion?: number) {
  const version = z.number().int().positive().optional().parse(appliedVersion) ?? null, id = RunIdSchema.parse(runId), projected = connection.projectedLifecycleRows(id);
  const row = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle'
            AND json_extract(request_json,'$.operation') IN ('create','retry','resume','recover')
            AND json_extract(outcome_json,'$.result.kind')='run' AND json_extract(outcome_json,'$.result.runId')=?
            AND json_type(outcome_json,'$.result.continuation')='object'
            AND (? IS NULL OR json_extract(outcome_json,'$.result.appliedVersion')=?)
            ORDER BY CAST(json_extract(outcome_json,'$.result.appliedVersion') AS INTEGER) DESC LIMIT 1`).get(id, version, version)
    : projected.filter(entry => ["create", "retry", "resume", "recover"].includes(entry.operation)
      && entry.resultKind === "run" && entry.resultRunId === id && entry.continuationKind === "object"
      && (version === null || entry.version === version)).sort(lifecycleVersionOrder)[0]?.row;
  if (row === undefined) return undefined;
  const command = lifecycleCommandFromRow(row), audit = auditOfCommand(connection, command);
  if (command.operation === "resume" && (audit === undefined || !matchesStoredLifecycleOutcome(row, audit)))
    throw new RunInterruptAuditProofError(CanonicalPauseRequestSchema.parse(command.request).runId, "resume");
  if (audit === undefined) throw new Error("run-continuation-issue-unavailable");
  return audit;
}
type ParentHold = Readonly<{ runId: string; sourceCommandId: string; appliedVersion: number }>;
function findDelegationParentHold(connection: JournalConnection, hold: ParentHold) {
  const { runId, sourceCommandId, appliedVersion } = hold;
  const projected = connection.projectedLifecycleRows(runId);
  const retries = projected === undefined ? commandReceiptRows(connection, "hold", sourceCommandId, runId)
    : projected.filter(entry => entry.operation === "delegation-retry" && entry.sourceCommandId === sourceCommandId
      && entry.continuationOwnerRunId === runId).map(entry => entry.row);
  for (const row of retries) {
    const retry = lifecycleCommandFromRow(row);
    const command = getCommand(connection, lifecycleCommandId("delegation-manual-pause",retry.commandId));
    if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "pause") continue;
    const request = CanonicalPauseRequestSchema.parse(command.request);
    const result = auditOfCommand(connection, command)?.result;
    if (request.runId === runId && request.expectedVersion + 1 === appliedVersion && result?.kind === "run" && result.runId === runId && result.appliedVersion === appliedVersion) return command;
  }
  return undefined;
}
function runResultRows(connection: JournalConnection, runId: string): RunResultRead {
  const id = RunIdSchema.parse(runId);
  return ({ columns, clause, values = [] }) => connection.prepare(`SELECT ${columns} FROM commands WHERE family='run-lifecycle'
            AND json_extract(outcome_json,'$.result.kind')='run' AND json_extract(outcome_json,'$.result.runId')=? ${clause}`).all(id, ...values);
}
function findRunOrigin(connection: JournalConnection, runId: string) {
  const id = RunIdSchema.parse(runId), projected = connection.projectedLifecycleRows(id);
  const rows = projected === undefined ? runResultRows(connection, id)({ columns: "*",
    clause: "AND json_extract(request_json,'$.operation') IN ('create','retry','recover') ORDER BY id LIMIT 2" })
    : projected.filter(entry => ["create", "retry", "recover"].includes(entry.operation) && entry.resultKind === "run" && entry.resultRunId === id)
      .sort(lifecycleCommandOrder).slice(0, 2).map(entry => entry.row);
  return onlyLifecycleCommand(rows, "delegation-root-origin-ambiguous");
}
const revisionsOf = (connection: JournalConnection, runId: string) => connection.runRevisions(runResultRows(connection, runId), connection.runQueries.historyOwned(), connection);
function pausedAtRevision(connection: JournalConnection, runId: string, version: number) {
  const pause = findInterrupt(connection, "pause", runId, version)?.result;
  const resume = findInterrupt(connection, "resume", runId, version)?.result;
  return pause?.kind === "run" && (resume === undefined || resume.kind === "run" && resume.appliedVersion < pause.appliedVersion);
}
function ownsRevision(command: LifecycleCommand, version: number) {
  return command.operation !== "pause" || command.fence.kind !== "version" || command.fence.expectedVersion !== version;
}
function findRunRevision(connection: JournalConnection, runId: string, version: number, pausedBefore?: boolean) {
  let owner: LifecycleCommand | undefined, acknowledged: string | undefined;
  for (const row of connection.revisionRows(runResultRows(connection, runId), runId, version)) {
    const command = lifecycleCommandFromRow(row);
    if (ownsRevision(command, version)) {
      if (owner !== undefined) return undefined;
      owner = command;
      continue;
    }
    const result = pauseAcknowledgment(command.commandId, auditOfCommand(connection, command), row);
    if (result === undefined || (acknowledged !== undefined && acknowledged !== result)) return undefined;
    acknowledged = result;
  }
  if (owner === undefined || acknowledged === undefined) return owner;
  if (owner.operation === "pause" ? pausedBefore === true : pausedBefore === false) return undefined;
  if (!pausedAtRevision(connection, runId, version)) return undefined;
  return canonicalJsonStringify(auditOfCommand(connection, owner)?.result ?? null) === acknowledged ? owner : undefined;
}
function findGatePark(connection: JournalConnection, runId: string, gateId: string, throughVersion: number) {
  const id = RunIdSchema.parse(runId), gate = GateIdSchema.parse(gateId), version = PositiveIntSchema.parse(throughVersion);
  const projected = connection.projectedLifecycleRows(id);
  const rows = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle'
            AND json_extract(request_json,'$.operation')='worker-transition'
            AND json_extract(request_json,'$.request.runId')=?
            AND json_extract(request_json,'$.request.lifecycle.state')='parked-gate'
            AND json_extract(request_json,'$.request.lifecycle.gateId')=?
            AND json_extract(outcome_json,'$.result.kind')='run' AND json_extract(outcome_json,'$.result.runId')=?
            AND CAST(json_extract(outcome_json,'$.result.appliedVersion') AS INTEGER)<=? ORDER BY id`)
    .all(id, gate, id, version)
    : projected.filter(entry => entry.operation === "worker-transition" && entry.requestRunId === id
      && entry.lifecycleState === "parked-gate" && entry.gateId === gate && entry.resultKind === "run"
      && entry.resultRunId === id && entry.version !== null && entry.version <= version)
      .sort(lifecycleCommandOrder).map(entry => entry.row);
  return onlyLifecycleCommand(rows, "delegation-gate-park-ambiguous");
}
function findCancellation(connection: JournalConnection, runId: string) {
  const projected = connection.projectedLifecycleRows(runId);
  const rows = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle'
            AND json_extract(request_json,'$.operation') IN ('transition','terminalize')
            AND json_extract(request_json,'$.request.runId')=?
            AND json_type(request_json,'$.request.cancellationSource')='object' ORDER BY id`).all(runId)
    : projected.filter(entry => ["transition", "terminalize"].includes(entry.operation) && entry.requestRunId === runId
      && entry.cancellationKind === "object").sort(lifecycleCommandOrder).map(entry => entry.row);
  return onlyLifecycleCommand(rows, "delegation-cancellation-source-ambiguous");
}
function listDelegationRefreshes(connection: JournalConnection, runId: string) {
  const id = RunIdSchema.parse(runId), projected = connection.projectedLifecycleRows(id);
  return projected === undefined ? connection.nativeOperations.readDelegationRefreshCommands(id)
    : projected.filter(entry => entry.operation === "delegation-refresh" && entry.requestRunId === id)
      .sort(lifecycleCommandOrder).map(entry => lifecycleCommandFromRow(entry.row));
}
function listDelegationInvocations(connection: JournalConnection, parentRunId: string, checked = false) {
  return connection.readDelegationInvocations(`${checked ? "checked" : "parent"}:${parentRunId}`, () => {
    const projected = connection.projectedLifecycleRows(parentRunId);
    if (projected !== undefined) return projected.filter(entry => entry.operation === "delegation-invocation" && entry.requestRunId === parentRunId)
      .sort(lifecycleCommandOrder).map(entry => {
        if (checked && (entry.manifestId === null || connection.projectedLifecycleRows(entry.manifestId, "manifest")
          ?.filter(other => other.operation === "delegation-invocation").length !== 1)) throw new Error("delegation-invocation-ambiguous");
        return lifecycleCommandFromRow(entry.row);
      });
    const rows = connection.prepare(`WITH invocations AS NOT MATERIALIZED (SELECT * FROM commands
          WHERE family='run-lifecycle' AND json_extract(request_json,'$.operation')='delegation-invocation')
        SELECT candidate.*, CASE WHEN ? THEN EXISTS (SELECT 1 FROM invocations other WHERE other.id<>candidate.id
          AND json_extract(other.request_json,'$.request.manifestId')=json_extract(candidate.request_json,'$.request.manifestId')
        ) ELSE 0 END AS ambiguous FROM invocations candidate
        WHERE json_extract(candidate.request_json,'$.request.runId')=? ORDER BY candidate.id`).all(Number(checked), parentRunId);
    return rows.map(row => {
      const { ambiguous, ...candidate } = InvocationMatchRowSchema.parse(row);
      if (ambiguous === 1) throw new Error("delegation-invocation-ambiguous");
      return lifecycleCommandFromRow(candidate);
    });
  });
}
function findDelegationInvocation(connection: JournalConnection, manifestId: string) {
  return connection.readDelegationInvocations(`manifest:${manifestId}`, () => {
    const projected = connection.projectedLifecycleRows(manifestId, "manifest");
    const rows = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle'
            AND json_extract(request_json,'$.operation')='delegation-invocation'
            AND json_extract(request_json,'$.request.manifestId')=? ORDER BY id`).all(manifestId)
      : projected.filter(entry => entry.operation === "delegation-invocation" && entry.manifestId === manifestId)
        .sort(lifecycleCommandOrder).map(entry => entry.row);
    const command = onlyLifecycleCommand(rows, "delegation-invocation-ambiguous");
    return command === undefined ? [] : [command];
  })[0];
}
function listDelegationAdmissions(connection: JournalConnection, runId: string, claimGeneration: number) {
  const projected = connection.projectedLifecycleRows(runId);
  const rows = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND target_id=?
            AND json_extract(request_json,'$.operation')='delegation-admission'
            AND json_extract(request_json,'$.request.claim.claimGeneration')=?
            ORDER BY json_extract(request_json,'$.request.expectedVersion') DESC,id`).all(runId, claimGeneration)
    : projected.filter(entry => entry.operation === "delegation-admission" && entry.targetId === runId
      && entry.claimGeneration === claimGeneration)
      .sort((left, right) => (right.expectedVersion ?? 0) - (left.expectedVersion ?? 0) || lifecycleCommandOrder(left, right))
      .map(entry => entry.row);
  return rows.map(row => lifecycleCommandFromRow(row));
}
function findDelegationOwner(connection: JournalConnection, owner: Readonly<{ runId: string; claimGeneration: number; throughVersion: number }>) {
  const { runId, claimGeneration, throughVersion } = owner;
  const projected = connection.projectedLifecycleRows(runId);
  const row = projected === undefined ? connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND target_id=?
            AND json_extract(request_json,'$.operation')='worker-transition'
            AND json_extract(request_json,'$.request.claim.claimGeneration')=?
            AND json_extract(request_json,'$.request.lifecycle.state')='running'
            AND json_type(request_json,'$.request.lifecycle.currentNodeId')='text'
            AND json_extract(outcome_json,'$.result.appliedVersion')<=?
            ORDER BY json_extract(outcome_json,'$.result.appliedVersion') DESC LIMIT 1`).get(runId, claimGeneration, throughVersion)
    : projected.filter(entry => entry.operation === "worker-transition" && entry.targetId === runId
      && entry.claimGeneration === claimGeneration && entry.lifecycleState === "running" && entry.currentNodeKind === "text"
      && entry.version !== null && entry.version <= throughVersion).sort(lifecycleVersionOrder)[0]?.row;
  return row === undefined ? undefined : lifecycleCommandFromRow(row);
}
function insertCommand(connection: JournalConnection, input: unknown) {
  const record = RunLifecycleCommandRecordSchema.parse(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("commands", () => {
    connection.assertCommandIdentity(record);
    const existing = connection.readRecord("commands", record.commandId, AuthorityCommandRecordSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new CommandIdReusedError(record.commandId);
      return { result: Object.freeze({ state: "existing" as const, record }), changes: 0 };
    }
    const result = { changes: connection.nativeOperations.insertNativeCommand(record) };
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}
function insertAudit(connection: JournalConnection, input: unknown) {
  const record = RunLifecycleCommandAuditRecordSchema.parse(input);
  const json = canonicalJsonStringify(record);
  return connection.authorityWrite("command_audits", () => {
    const existing = connection.readRecord("command_audits", record.auditId, AuthorityCommandAuditRecordSchema);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) throw new Error(`command audit ${record.auditId} already exists with different content`);
      return { result: Object.freeze({ state: "existing" as const, record }), changes: 0 };
    }
    const result = connection.prepare(`
              INSERT INTO command_audits (id, command_id, code, payload_json, created_at) VALUES (?, ?, ?, ?, ?)
            `).run(record.auditId, record.request.commandId, null, json, record.completedAt);
    connection.nativeOperations.settleNativeCommand(record);
    return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
  });
}
export function createLifecycleJournalRepository(connection: JournalConnection): AuthorityRepositories["lifecycleJournal"] {
  return Object.freeze({
    readRunReceipts: bindRunReceipts({
      commands: (scope, value) => commandReceiptRows(connection, scope, value),
      audits: ids => commandAuditRows(connection, "batch", JSON.stringify(ids)).map(row =>
        connection.parseNativeRow("command_audits", row, RunLifecycleCommandAuditRecordSchema)),
    }),
    findRunPause: (runId: string, version: number) => findInterrupt(connection, "pause", runId, version),
    findRunResume: (runId: string, throughVersion?: number) => findInterrupt(connection, "resume", runId, throughVersion),
    findContinuationIssue: (runId: string, appliedVersion?: number) => findContinuationIssue(connection, runId, appliedVersion),
    findDelegationParentHold: (runId: string, sourceCommandId: string, appliedVersion: number) => findDelegationParentHold(connection, { runId, sourceCommandId, appliedVersion }),
    findRunOrigin: (runId: string) => findRunOrigin(connection, runId),
    claimVersions: (runId: string) => revisionsOf(connection, runId).filter(row => row.operation === "claim-next").map(row => row.version),
    runRevisions: (runId: string) => revisionsOf(connection, runId),
    hasCompetingWriteTransition: connection.hasCompetingWriteTransition,
    findRunRevision: (runId: string, version: number, pausedBefore?: boolean) => findRunRevision(connection, runId, PositiveIntSchema.parse(version), pausedBefore),
    findGatePark: (runId: string, gateId: string, throughVersion: number) => findGatePark(connection, runId, gateId, throughVersion),
    findCancellation: (runId: string) => findCancellation(connection, runId),
    listDelegationRefreshes: (runId: string) => listDelegationRefreshes(connection, runId),
    listDelegationInvocations: (parentRunId: string) => listDelegationInvocations(connection, parentRunId),
    listCheckedDelegationInvocations: (parentRunId: string) => listDelegationInvocations(connection, parentRunId, true),
    findDelegationInvocation: (manifestId: string) => findDelegationInvocation(connection, manifestId),
    listDelegationAdmissions: (runId: string, claimGeneration: number) => listDelegationAdmissions(connection, runId, claimGeneration),
    findDelegationOwner: (runId: string, claimGeneration: number, throughVersion: number) => findDelegationOwner(connection, { runId, claimGeneration, throughVersion }),
    insertCommand: (input: unknown) => insertCommand(connection, input), getCommand: (commandId: string) => getCommand(connection, commandId),
    insertAudit: (input: unknown) => insertAudit(connection, input),
    findAuditByCommand: (commandId: string) => findAuditByCommand(connection, commandId),
    matchesOutcome: (audit: LifecycleAudit) => matchesStoredLifecycleOutcome(connection.readCommandRow(audit.request.commandId), audit),
  });
}
