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
type LifecycleCommandBatch = { byRun: Map<string, LifecycleLookupRow[]>; byManifest: Map<string, LifecycleLookupRow[]> };
type LookupOrder = "commands" | "history";
type LookupConnection = Pick<AuthorityConnection, "prepare"> & Readonly<{
  /** The order a read snapshot lists its commands in; undefined when the journal must use its indexed lookups. */
  projectionOrder(): LookupOrder | undefined;
}>;

function group(index: Map<string, LifecycleLookupRow[]>, key: string, entry: LifecycleLookupRow): void {
  const rows = index.get(key) ?? [];
  rows.push(entry);
  index.set(key, rows);
}

function readBatch(connection: LookupConnection, order: LookupOrder): LifecycleCommandBatch {
  const batch: LifecycleCommandBatch = { byRun: new Map(), byManifest: new Map() };
  const historyOrder = order === "commands" ? "" : " JOIN history_command_order position ON position.command_id=commands.id";
  const commandOrder = order === "commands" ? "commands.rowid" : "position.source,position.ordinal";
  const rows = connection.prepare(`SELECT commands.*, json_object(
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
        FROM commands${historyOrder} WHERE id IN (SELECT json_extract(row_key,'$[0]') FROM ${RUN_REFERENCES_TABLE} WHERE table_name='commands')
        AND family='run-lifecycle' AND json_extract(request_json,'$.operation') IN (
          'create','retry','recover','resume','delegation-retry','worker-transition','transition','terminalize',
          'delegation-refresh','delegation-invocation','delegation-admission') ORDER BY ${commandOrder}`).all();
  for (const stored of rows) {
    const { lookup_json, ...row } = LookupRowSchema.parse(stored);
    const fields = LifecycleLookupSchema.parse(JSON.parse(lookup_json));
    const entry = { ...fields, row };
    for (const id of new Set([fields.requestRunId, fields.resultRunId, fields.continuationOwnerRunId, fields.targetId])) {
      if (id !== null) group(batch.byRun, id, entry);
    }
    if (fields.manifestId !== null) group(batch.byManifest, fields.manifestId, entry);
  }
  return batch;
}

/** One batch of a read snapshot's lifecycle commands, read on first use; `reset` drops it when the snapshot closes. */
export function createLifecycleCommandLookups(connection: LookupConnection) {
  let snapshot: LifecycleCommandBatch | undefined;
  return Object.freeze({
    rows(key: string, index: "run" | "manifest" = "run"): readonly LifecycleLookupRow[] | undefined {
      const order = connection.projectionOrder();
      if (order === undefined) return undefined;
      snapshot ??= readBatch(connection, order);
      return (index === "run" ? snapshot.byRun : snapshot.byManifest).get(key) ?? [];
    },
    reset(): void { snapshot = undefined; },
  });
}
