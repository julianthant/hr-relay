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

function readRows(connection: LookupConnection, order: LookupOrder, index: LookupIndex, key: string): readonly LifecycleLookupRow[] {
  const references = `FROM ${RUN_REFERENCES_TABLE} WHERE +table_name='commands'`;
  const scope = index === "run"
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
          'create','retry','recover','requeue','recover-crash','pause','resume','delegation-retry','worker-transition','transition','terminalize',
          'claim-next','renew-claim','acknowledge-pause','delegation-refresh','delegation-invocation','delegation-admission')`;
  const sql = order === "commands" ? `${selection} ORDER BY commands.rowid`
    : `WITH candidates AS MATERIALIZED (${selection})
        SELECT candidates.* FROM history_command_order AS position
        CROSS JOIN candidates ON candidates.id=position.command_id
        WHERE position.command_id IN (SELECT id FROM candidates)
        ORDER BY position.source,position.ordinal`;
  return connection.prepare(sql).all(key, key).map(stored => {
    const { lookup_json, ...row } = LookupRowSchema.parse(stored);
    return { ...LifecycleLookupSchema.parse(JSON.parse(lookup_json)), row };
  });
}

type RevisionConnection = Pick<AuthorityConnection, "prepare"> & Readonly<{ runQueries: Pick<AuthorityConnection["runQueries"], "historyOwned"> }>;
const RevisionSchema = z.strictObject({ commandId: z.string(), operation: z.string(), state: z.string().nullable(),
  version: PositiveIntSchema, position: PositiveIntSchema.nullable() });

export function runRevisions(connection: RevisionConnection, runId: string) {
  const position = connection.runQueries.historyOwned() ? "NULL" : "commands.rowid";
  return connection.prepare(`SELECT id AS commandId, json_extract(request_json,'$.operation') AS operation,
    json_extract(request_json,'$.request.lifecycle.state') AS state, json_extract(outcome_json,'$.result.appliedVersion') AS version,
    ${position} AS position FROM commands WHERE family='run-lifecycle'
    AND json_extract(outcome_json,'$.result.kind')='run' AND json_extract(outcome_json,'$.result.runId')=? ORDER BY version`)
    .all(runId).map(row => RevisionSchema.parse(row));
}

export function claimVersions(connection: RevisionConnection & Pick<AuthorityConnection, "projectedLifecycleRows">, runId: string) {
  const projected = connection.projectedLifecycleRows(runId);
  if (projected !== undefined) return projected.filter(row => row.operation === "claim-next" && row.resultKind === "run" && row.resultRunId === runId)
    .map(row => PositiveIntSchema.parse(row.version)).sort((left, right) => left - right);
  return runRevisions(connection, runId).filter(row => row.operation === "claim-next").map(row => row.version);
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
