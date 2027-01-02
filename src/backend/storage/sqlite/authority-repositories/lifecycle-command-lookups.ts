import { z } from "zod";
import { RUN_REFERENCES_TABLE } from "../../../../models/config/authority.js";
import { PositiveIntSchema } from "../../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { RunResultRecordSchema, refreshedRunSettlement } from "../../../../models/run/result.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { DelegationRetryRequestSchema, DelegationSettlementRequestSchema } from "../delegation-contracts.js";
import { validateDecodedNativeLifecycleRequest } from "../native-lifecycle-request.js";
import { runSettlementContext } from "../run-settlement-row.js";
import type { AuthorityConnection, AuthorityDelegationOperations, LifecycleLookupRow, RunResultRead, SettlementConnection } from "./connection.js";

const LifecycleLookupSchema = z.strictObject({
  commandId: z.string(), operation: z.string(), targetId: z.string().nullable(),
  requestRunId: z.string().nullable(), resultRunId: z.string().nullable(), resultKind: z.string().nullable(),
  version: PositiveIntSchema.nullable(), continuationKind: z.string().nullable(),
  sourceCommandId: z.string().nullable(), continuationOwnerRunId: z.string().nullable(),
  manifestId: z.string().nullable(), cancellationKind: z.string().nullable(),
  lifecycleState: z.string().nullable(), gateId: z.string().nullable(), currentNodeKind: z.string().nullable(),
  claimGeneration: PositiveIntSchema.nullable(), expectedVersion: z.number().int().nonnegative().nullable(),
});
const LookupRowSchema = z.looseObject({ lookup_json: z.string() });
type LookupOrder = "commands" | "history";
type LookupIndex = "run" | "manifest";
type LookupConnection = Pick<AuthorityConnection, "prepare"> & Readonly<{
  projectionOrder(): LookupOrder | undefined;
}>;

function orderedCommands(selection: string, order: LookupOrder): string {
  return order === "commands" ? `${selection} ORDER BY commands.rowid`
    : `WITH candidates AS MATERIALIZED (${selection})
        SELECT candidates.* FROM history_command_order AS position
        CROSS JOIN candidates ON candidates.id=position.command_id
        WHERE position.command_id IN (SELECT id FROM candidates)
        ORDER BY position.source,position.ordinal`;
}

function readRows(connection: Pick<AuthorityConnection, "prepare">, order: LookupOrder, index: LookupIndex | "write", key: string): readonly LifecycleLookupRow[] {
  const references = `FROM ${RUN_REFERENCES_TABLE} WHERE +table_name='commands'`;
  const scope = index === "write"
    ? `family='run-lifecycle' AND json_extract(request_json,'$.request.runId')=?
        AND json_extract(request_json,'$.operation')='transition' AND json_type(request_json,'$.request.writeResolution') IS NOT NULL`
    : index === "run"
    ? `+family='run-lifecycle' AND id IN (SELECT json_extract(row_key,'$[0]') ${references} AND run_id=?)
        AND ? IN (target_id,json_extract(request_json,'$.request.runId'),json_extract(outcome_json,'$.result.runId'),
          json_extract(request_json,'$.request.continuationOwner.runId'))`
    : `family='run-lifecycle' AND json_extract(request_json,'$.request.manifestId')=?
        AND id IN (SELECT json_extract(row_key,'$[0]') FROM ${RUN_REFERENCES_TABLE} WHERE table_name='commands' AND row_key IN (
          SELECT json_array(id) FROM commands WHERE family='run-lifecycle' AND json_extract(request_json,'$.request.manifestId')=?))`;
  const selection = `SELECT commands.*, json_object(
        'commandId', id, 'operation', json_extract(request_json,'$.operation'), 'targetId', target_id,
        'requestRunId', json_extract(request_json,'$.request.runId'),
        'resultRunId', json_extract(outcome_json,'$.result.runId'), 'resultKind', json_extract(outcome_json,'$.result.kind'),
        'version', json_extract(outcome_json,'$.result.appliedVersion'), 'continuationKind', json_type(outcome_json,'$.result.continuation'),
        'sourceCommandId', json_extract(request_json,'$.request.sourceCommandId'),
        'continuationOwnerRunId', json_extract(request_json,'$.request.continuationOwner.runId'),
        'manifestId', json_extract(request_json,'$.request.manifestId'),
        'cancellationKind', json_type(request_json,'$.request.cancellationSource'),
        'lifecycleState', json_extract(request_json,'$.request.lifecycle.state'),
        'gateId', json_extract(request_json,'$.request.lifecycle.gateId'),
        'currentNodeKind', json_type(request_json,'$.request.lifecycle.currentNodeId'),
        'claimGeneration', json_extract(request_json,'$.request.claim.claimGeneration'),
        'expectedVersion', json_extract(request_json,'$.request.expectedVersion')) AS lookup_json
        FROM commands WHERE ${scope} AND json_extract(request_json,'$.operation') IN (
          'create','retry','recover','resume','delegation-retry','worker-transition','transition','terminalize',
          'delegation-refresh','delegation-invocation','delegation-admission')`;
  const sql = orderedCommands(selection, order);
  return connection.prepare(sql).all(...(index === "write" ? [key] : [key, key])).map(stored => {
    const { lookup_json, ...row } = LookupRowSchema.parse(stored);
    return { ...LifecycleLookupSchema.parse(JSON.parse(lookup_json)), row };
  });
}

const REVISION_OPERATIONS = JSON.stringify(["worker-transition", "transition", "pause", "resume", "requeue", "recover-crash", "claim-next", "renew-claim", "acknowledge-pause"]);
const RevisionSchema = z.strictObject({ commandId: z.string(), operation: z.string(), state: z.string().nullable(),
  version: PositiveIntSchema, position: PositiveIntSchema.nullable() });
const RevisionOutcomeSchema = RevisionSchema.extend({ outcome: z.string().nullable() });

export function* revisionRows(read: RunResultRead, runId: string, version: number) {
  for (let offset = 0; ; offset += 2) {
    const rows = read({ columns: "*", clause: `AND json_extract(request_json,'$.operation') IN (SELECT value FROM json_each(?))
      AND (target_id=? OR json_extract(request_json,'$.operation')='claim-next')
      AND json_extract(outcome_json,'$.result.appliedVersion')=? ORDER BY id LIMIT 2 OFFSET ?`,
    values: [REVISION_OPERATIONS, runId, version, offset] });
    yield* rows;
    if (rows.length < 2) return;
  }
}

function settlementCommand(connection: SettlementConnection, row: z.infer<typeof RevisionSchema>, outcome: string | null) {
  const journal = connection.delegation.lifecycleJournal;
  const command = journal.getCommand(row.commandId);
  if (!command || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-settlement") {
    throw new Error("delegation-settlement-authority-unavailable");
  }
  validateDecodedNativeLifecycleRequest(command);
  const request = DelegationSettlementRequestSchema.parse(command.request);
  const audit = journal.findAuditByCommand(row.commandId);
  if (!audit || !("kind" in audit) || audit.kind !== "run-lifecycle" || String(audit.auditId) !== row.commandId
    || audit.result.kind !== "run" || audit.result.appliedVersion !== row.version
    || canonicalJsonStringify(audit) !== outcome || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) {
    throw new Error("delegation-settlement-authority-unavailable");
  }
  return { command, request, audit, applied: audit.result };
}

type SettlementProof = ReturnType<typeof settlementCommand> & Readonly<{
  member: ReturnType<AuthorityDelegationOperations["authenticateDelegationDependency"]>;
  child: RunRecord;
  result: z.infer<typeof RunResultRecordSchema>;
}>;

function matchesSettlementRequest({ command, request, audit, applied, child, result }: SettlementProof) {
  const settlement = refreshedRunSettlement(child, result);
  const expectedId = lifecycleCommandId("delegation-settlement", { dependencyId: request.dependencyId,
    childRunId: request.runId, childAttempt: request.childAttempt, resultDigest: request.resultDigest,
    ...(settlement === undefined ? {} : { settlement }) });
  if (request.commandId !== expectedId || command.recordedAt !== request.now || audit.completedAt !== request.now
    || request.runId !== applied.runId || request.childAttempt !== child.envelope.attempt
    || request.resultDigest !== result.resultDigest || child.lifecycle.state !== "terminal") return false;
  const state = child.lifecycle.outcome === "done" ? "satisfied" : child.lifecycle.outcome;
  return request.state === state && canonicalJsonStringify(request.settlement ?? null) === canonicalJsonStringify(settlement ?? null)
    && canonicalJsonStringify(applied) === canonicalJsonStringify({ kind: "run", runId: request.runId, appliedVersion: child.version });
}

function matchesPriorSettlement(connection: SettlementConnection, { request }: SettlementProof) {
  const retryId = lifecycleCommandId("delegation-retry", { dependencyId: request.dependencyId, previousRunId: request.runId });
  const command = connection.delegation.lifecycleJournal.getCommand(retryId);
  if (!command || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-retry") return false;
  const retry = DelegationRetryRequestSchema.parse(command.request);
  return retry.dependencyId === request.dependencyId && retry.previousRunId === request.runId && retry.previousAttempt === request.childAttempt
    && retry.resultDigest === request.resultDigest && retry.expectedVersion === request.expectedVersion + 1;
}

function matchesSettlementDependency(connection: SettlementConnection, proof: SettlementProof) {
  const { member, request, child, result } = proof;
  const index = member.history.indexOf(child.envelope.runId);
  if (index < 0 || request.expectedVersion !== 1 + 2 * index) return false;
  if (index !== member.history.length - 1) return matchesPriorSettlement(connection, proof);
  return member.dependency.state === request.state && member.dependency.version === request.expectedVersion + 1
    && member.dependency.updatedAt === request.now
    && canonicalJsonStringify(member.dependency.settlement ?? null) === canonicalJsonStringify(request.settlement ?? null)
    && member.terminal?.run.version === child.version && member.terminal.result.resultDigest === result.resultDigest;
}

function authenticateSettlement(connection: SettlementConnection, row: z.infer<typeof RevisionSchema>, outcome: string | null) {
  const entry = settlementCommand(connection, row, outcome);
  const member = connection.delegation.authenticateDelegationDependency(entry.request.dependencyId);
  const stored = connection.nativeOperations.readRunSettlementRow(entry.request.runId, row.version);
  if (stored === undefined) throw new Error("delegation-settlement-evidence-unavailable");
  const proof = { ...entry, member, child: runSettlementContext(stored), result: connection.parseNativeRow("run_results", stored, RunResultRecordSchema) };
  if (!matchesSettlementRequest(proof) || !matchesSettlementDependency(connection, proof)) throw new Error("delegation-settlement-binding-mismatch");
}

export function runRevisions(read: RunResultRead, historyOwned: boolean, connection: SettlementConnection) {
  return read({ columns: `id AS commandId, json_extract(request_json,'$.operation') AS operation,
    json_extract(request_json,'$.request.lifecycle.state') AS state, json_extract(outcome_json,'$.result.appliedVersion') AS version,
    ${historyOwned ? "NULL" : "commands.rowid"} AS position,
    CASE WHEN json_extract(request_json,'$.operation')='delegation-settlement' THEN outcome_json END AS outcome`, clause: "ORDER BY version" }).flatMap(stored => {
    const { outcome, ...row } = RevisionOutcomeSchema.parse(stored);
    if (row.operation !== "delegation-settlement") return [row];
    authenticateSettlement(connection, row, outcome);
    return [];
  });
}

export function createLifecycleCommandLookups(connection: LookupConnection) {
  const byRun = new Map<string, readonly LifecycleLookupRow[]>();
  const byManifest = new Map<string, readonly LifecycleLookupRow[]>();
  return Object.freeze({
    rows(key: string, index: LookupIndex = "run"): readonly LifecycleLookupRow[] | undefined {
      const order = connection.projectionOrder();
      if (order === undefined) return undefined;
      const cache = index === "run" ? byRun : byManifest;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const rows = readRows(connection, order, index, key);
      cache.set(key, rows);
      return rows;
    },
    reset(): void {
      byRun.clear();
      byManifest.clear();
    },
  });
}

export function hasCompetingWriteTransition(connection: Pick<AuthorityConnection, "prepare">, order: LookupOrder,
  runId: string, current: Readonly<{ commandId: string; version: number }>): boolean {
  const rows = readRows(connection, order, "write", runId);
  return rows.some(row => row.commandId !== current.commandId && (row.version === null || row.expectedVersion === null
    || row.version >= current.version || row.expectedVersion >= current.version - 1));
}

type Connection = Pick<AuthorityConnection, "prepare">;
type Select = (where: string, columns?: string) => string;
const decisions = `family IN ('run','worker-browser')
  AND json_extract(request_json,'$.type') IN ('recheck-write','resolve-write-absent','fail-read-back','check-parked-write')`;

export function saveDecisionRows(connection: Connection, order: LookupOrder, select: Select, target: Readonly<{ runId: string; attemptId: string | undefined }>) {
  const { runId, attemptId } = target;
  const owned = select(`${decisions} AND json_extract(request_json,'$.target.runId')=?`, "id");
  const matching = select(`${decisions} AND json_extract(request_json,'$.target.writeAttemptId')=?`, "id");
  const ids = attemptId === undefined ? owned : `${owned} UNION ALL ${matching}`;
  const selection = select(`id IN (${ids})`);
  return connection.prepare(orderedCommands(selection, order)).all(...(attemptId === undefined ? [runId] : [runId, attemptId]));
}
