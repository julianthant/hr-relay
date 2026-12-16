import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { deriveStableUuid } from "../../../rules/identity/stable-uuid.js";
import { checkpointLookupKey } from "../../../models/workflow/checkpoint.js";

const checkpointCollision = z.strictObject({
  id: z.string(), workflow: z.string(), item_id: z.string(), node_id: z.string(),
  attempt: z.number().int().positive(), claim_generation: z.number().int().positive(),
});
const checkpointFields = {
  workflow: "workflowId", item_id: "itemId", node_id: "nodeId",
  attempt: "attempt", claim_generation: "claimGeneration",
};
const checkpointColumns = Object.keys(checkpointFields);
const distinctOwners = `l.run_id <> h.run_id
  AND EXISTS(SELECT 1 FROM main.runs WHERE id=l.run_id)
  AND EXISTS(SELECT 1 FROM history.runs WHERE id=h.run_id)`;

function referenceField(side: "l" | "h", field: string): string {
  return `json_extract(${side}.payload_json,'$.payload.checkpoint.${field}')`;
}

function matchedCheckpoint(database: DatabaseSync, table: string, collisions: string): boolean {
  const recorded = table !== "run_checkpoints";
  const columns = recorded
    ? Object.entries(checkpointFields).map(([column, field]) => `${referenceField("l", field)} AS ${column}`).join(",")
    : checkpointColumns.map(name => `l.${name}`).join(",");
  for (const row of database.prepare(`SELECT l.id, ${columns} ${collisions}`).iterate()) {
    const detail = checkpointCollision.safeParse(row);
    if (!detail.success) return false;
    const { id, workflow, item_id, node_id, attempt, claim_generation } = detail.data;
    const key = checkpointLookupKey({ workflowId: workflow, itemId: item_id, nodeId: node_id, attempt, claimGeneration: claim_generation });
    if (id !== (recorded ? deriveStableUuid("timeline-checkpoint-recorded", key) : key)) return false;
  }
  return true;
}

function refersToOwnCheckpoint(side: "l" | "h", source: "main" | "history"): string {
  const matches = Object.entries(checkpointFields).map(([column, field]) => `checkpoint.${column}=${referenceField(side, field)}`);
  return `EXISTS(SELECT 1 FROM ${source}.run_checkpoints checkpoint
    WHERE checkpoint.run_id=${side}.run_id AND ${matches.join(" AND ")})`;
}

function allCheckpointCollisionsAreSourceLocal(database: DatabaseSync, table: string, collisions: string): boolean {
  const sameFields = table === "run_checkpoints"
    ? checkpointColumns.map(name => `l.${name} = h.${name}`).join(" AND ")
    : `l.kind='checkpoint-recorded' AND h.kind='checkpoint-recorded'
      AND ${referenceField("l", "runId")} = l.run_id AND ${referenceField("h", "runId")} = h.run_id
      AND ${refersToOwnCheckpoint("l", "main")} AND ${refersToOwnCheckpoint("h", "history")}
      AND ${Object.values(checkpointFields).map(field => `${referenceField("l", field)} = ${referenceField("h", field)}`).join(" AND ")}`;
  if (database.prepare(`SELECT 1 ${collisions} WHERE (${distinctOwners} AND ${sameFields}) IS NOT TRUE LIMIT 1`).get()) return false;
  return matchedCheckpoint(database, table, collisions);
}

export function checkHistoryIdentities(database: DatabaseSync, tables: readonly string[], allowSourceLocal: boolean): void {
  for (const table of tables) {
    if (!database.prepare(`SELECT * FROM history.${table} LIMIT 0`).columns().some(column => column.name === "id")) continue;
    const collisions = `FROM history.${table} h JOIN main.${table} l USING(id)`;
    if (!database.prepare(`SELECT 1 ${collisions} LIMIT 1`).get()) continue;
    const checkpointTable = table === "run_checkpoints" || table === "run_evidence" || table === "timeline_events";
    if (!allowSourceLocal || !checkpointTable || !allCheckpointCollisionsAreSourceLocal(database, table, collisions)) {
      throw new Error(`isolated-history-local-id-collision: ${table}`);
    }
  }
  if (database.prepare(`SELECT run_id FROM history.deleted_runs INTERSECT SELECT run_id FROM main.deleted_runs`).get()
    || database.prepare("SELECT 1 FROM history.deleted_runs h JOIN main.runs l ON l.id=h.run_id LIMIT 1").get()
    || database.prepare("SELECT 1 FROM history.runs h JOIN main.deleted_runs l ON l.run_id=h.id LIMIT 1").get()) {
    throw new Error("isolated-history-local-id-collision: deleted_runs");
  }
  const mismatchedKeys = allowSourceLocal ? " WHERE l.id IS NOT h.id" : "";
  if (database.prepare(`SELECT 1 FROM history.run_checkpoints h JOIN main.run_checkpoints l
    USING(workflow,item_id,node_id,attempt,claim_generation)${mismatchedKeys} LIMIT 1`).get()) {
    throw new Error("isolated-history-local-checkpoint-collision");
  }
}
