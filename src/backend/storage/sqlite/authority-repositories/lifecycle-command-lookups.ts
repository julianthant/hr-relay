import { z } from "zod";
import { RUN_REFERENCES_TABLE } from "../../../../models/config/authority.js";
import { PositiveIntSchema } from "../../../../rules/identity/ids.js";
import type { AuthorityConnection, LifecycleLookupRow } from "./connection.js";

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

type Connection = Pick<AuthorityConnection, "prepare" | "saveDecisionScope">;
type Select = (where: string, columns?: string) => string;
type AttemptCommands = Map<string, string[]>;
const commandsByScope = new WeakMap<object, AttemptCommands>();
const DecisionKey = z.strictObject({ id: z.string(), attempt: z.string() });
const decisions = `family IN ('run','worker-browser')
  AND json_extract(request_json,'$.type') IN ('recheck-write','resolve-write-absent','fail-read-back','check-parked-write')`;

function commandsByAttempt(connection: Connection, select: Select): AttemptCommands {
  const scope = connection.saveDecisionScope();
  const cached = scope === undefined ? undefined : commandsByScope.get(scope);
  if (cached !== undefined) return cached;
  const commands: AttemptCommands = new Map();
  const rows = connection.prepare(select(decisions, "id, json_extract(request_json,'$.target.writeAttemptId') AS attempt")).all();
  for (const row of rows) {
    const { id, attempt } = DecisionKey.parse(row);
    const ids = commands.get(attempt) ?? [];
    ids.push(id);
    commands.set(attempt, ids);
  }
  if (scope !== undefined) commandsByScope.set(scope, commands);
  return commands;
}

export function saveDecisionRows(connection: Connection, order: LookupOrder, select: Select, target: Readonly<{ runId: string; attemptId: string | undefined }>) {
  const { runId, attemptId } = target;
  const ids = attemptId === undefined ? [] : commandsByAttempt(connection, select).get(attemptId) ?? [];
  const owned = select(`${decisions} AND json_extract(request_json,'$.target.runId')=?`, "id");
  const selection = select(`id IN (${owned} UNION ALL SELECT value FROM json_each(?))`);
  return connection.prepare(orderedCommands(selection, order)).all(runId, JSON.stringify(ids));
}
