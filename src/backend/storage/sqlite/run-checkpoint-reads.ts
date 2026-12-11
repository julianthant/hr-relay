import type { DatabaseSync, SQLOutputValue, SQLInputValue } from "node:sqlite";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { ItemIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { assertCheckpointItemReadable } from "./authority-run-damage.js";
import { checkpointHistoryTable } from "./isolated-history-store.js";

type Reads = Omit<AuthorityRepositories["runCheckpoints"], "insert">;
type DecodeCheckpoint = (row: Record<string, SQLOutputValue>) => RunCheckpointRecord;

function checkpointRowByKey(database: DatabaseSync, ...[workflow, item, node, attempt, generation, runId]: Parameters<Reads["get"]>) {
  assertCheckpointItemReadable(database, workflow, item);
  const key = checkpointLookupKey(workflow, item, node, attempt, generation);
  const owner = runId === undefined ? null : RunIdSchema.parse(runId);
  const [row, duplicate] = database.prepare("SELECT * FROM run_checkpoints WHERE id=? AND (? IS NULL OR run_id=?) LIMIT 2").all(key, owner, owner);
  if (duplicate !== undefined) throw new Error("isolated-history-checkpoint-owner-required");
  return row;
}

function latestCheckpoint(database: DatabaseSync, [workflowId, itemId, nodeId, runId]: Parameters<Reads["latest"]>) {
  assertCheckpointItemReadable(database, workflowId, itemId);
  return database.prepare(`SELECT * FROM ${checkpointHistoryTable(database, runId)}
    WHERE workflow=? AND item_id=? AND node_id=?
    ORDER BY attempt DESC, claim_generation DESC LIMIT 1`).get(workflowId, itemId, nodeId);
}

function listCheckpoints(database: DatabaseSync, decode: DecodeCheckpoint, sql: string, [workflow, item, ...args]: readonly [string, string, ...SQLInputValue[]]) {
  assertCheckpointItemReadable(database, workflow, item);
  return Object.freeze(database.prepare(sql).all(workflow, item, ...args).map(decode));
}

export function createRunCheckpointReads(database: DatabaseSync, decode: DecodeCheckpoint): Reads {
  return {
    get: (...key) => {
      const row = checkpointRowByKey(database, ...key);
      return row === undefined ? undefined : decode(row);
    },
    latest: (...key) => {
      const row = latestCheckpoint(database, key);
      return row === undefined ? undefined : decode(row);
    },
    listByAttempt: (workflow, item, node, attempt) => listCheckpoints(database, decode,
      "SELECT * FROM run_checkpoints WHERE workflow=? AND item_id=? AND node_id=? AND attempt=? ORDER BY claim_generation",
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item), node, attempt]),
    listByRunAttempt: (workflow, item, run, attempt) => listCheckpoints(database, decode,
      "SELECT * FROM run_checkpoints WHERE workflow=? AND item_id=? AND run_id=? AND attempt=? ORDER BY claim_generation,node_id",
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item), RunIdSchema.parse(run), PositiveIntSchema.parse(attempt)]),
    listByItem: (workflow, item, runId) => listCheckpoints(database, decode,
      `SELECT * FROM ${runId === undefined ? "run_checkpoints" : checkpointHistoryTable(database, runId)} WHERE workflow=? AND item_id=? ORDER BY attempt,claim_generation,node_id`,
      [WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(item)]),
  };
}
