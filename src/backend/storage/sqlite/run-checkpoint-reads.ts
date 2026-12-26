import type { DatabaseSync, SQLOutputValue, SQLInputValue } from "node:sqlite";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { FingerprintSchema, IsoInstantSchema, ItemIdSchema, NodeIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { checkpointHistoryTable } from "./isolated-history-store.js";

type Reads = Omit<AuthorityRepositories["runCheckpoints"], "insert">;
type DecodeCheckpoint = (row: Record<string, SQLOutputValue>) => RunCheckpointRecord;

function checkpointRowByKey(database: DatabaseSync, { workflowId: workflow, itemId: item, nodeId: node, attempt, claimGeneration: generation, runId }: Parameters<Reads["get"]>[0]) {
  const key = checkpointLookupKey({ workflowId: workflow, itemId: item, nodeId: node, attempt, claimGeneration: generation });
  const owner = runId === undefined ? null : RunIdSchema.parse(runId);
  const [row, duplicate] = database.prepare("SELECT * FROM run_checkpoints WHERE id=? AND (? IS NULL OR run_id=?) LIMIT 2").all(key, owner, owner);
  if (duplicate !== undefined) throw new Error("isolated-history-checkpoint-owner-required");
  return row;
}

function latestCheckpoint(database: DatabaseSync, [workflowId, itemId, nodeId, runId]: Parameters<Reads["latest"]>) {
  return database.prepare(`SELECT * FROM ${checkpointHistoryTable(database, runId)}
    WHERE workflow=? AND item_id=? AND node_id=?
    ORDER BY attempt DESC, claim_generation DESC LIMIT 1`).get(workflowId, itemId, nodeId);
}

function listCheckpoints(database: DatabaseSync, decode: DecodeCheckpoint, sql: string, args: readonly SQLInputValue[]) {
  return Object.freeze(database.prepare(sql).all(...args).map(decode));
}

export function createRunCheckpointReads(database: DatabaseSync, decode: DecodeCheckpoint): Reads {
  const matching = (where: string, args: readonly SQLInputValue[]) =>
    listCheckpoints(database, decode, `SELECT * FROM run_checkpoints WHERE ${where}`, args);
  return {
    get: (key) => {
      const row = checkpointRowByKey(database, key);
      return row === undefined ? undefined : decode(row);
    },
    latest: (...key) => {
      const row = latestCheckpoint(database, key);
      return row === undefined ? undefined : decode(row);
    },
    listByAttempt: (workflow, item, node, attempt) => matching(
      "workflow=? AND item_id=? AND node_id=? AND attempt=? ORDER BY claim_generation",
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item), node, attempt]),
    listByRunNodeAttempt: ({ workflowId, itemId, runId, nodeId, attempt }) => matching(
      "workflow=? AND item_id=? AND run_id=? AND node_id=? AND attempt=? ORDER BY claim_generation",
      [WorkflowIdSchema.parse(workflowId), ItemIdSchema.parse(itemId), RunIdSchema.parse(runId), NodeIdSchema.parse(nodeId), PositiveIntSchema.parse(attempt)]),
    listByRunAttempt: (workflow, item, run, attempt) => matching(
      "workflow=? AND item_id=? AND run_id=? AND attempt=? ORDER BY claim_generation,node_id",
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item), RunIdSchema.parse(run), PositiveIntSchema.parse(attempt)]),
    listObservationsBefore: (hashes, fencedAt) => matching(
      `julianday(created_at)<=julianday(?)
        AND json_extract(payload_json,'$.output.schemaHash') IN (SELECT value FROM json_each(?))`,
      [IsoInstantSchema.parse(fencedAt), JSON.stringify(hashes.map(hash => FingerprintSchema.parse(hash)))]),
    listByItem: (workflow, item, runId) => listCheckpoints(database, decode,
      `SELECT * FROM ${runId === undefined ? "run_checkpoints" : checkpointHistoryTable(database, runId)} WHERE workflow=? AND item_id=? ORDER BY attempt,claim_generation,node_id`,
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item)]),
  };
}
