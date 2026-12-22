import { z } from "zod";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import type { DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { DailyRecordsRunUnreadableError } from "../../../runs/commands/refusals.js";
import { runRecordFromRow } from "../run-record-row.js";
import { dailyRecordsGroupSql } from "../run-summaries.js";
import type { ActivityReadConnection } from "./activity-reads.js";

export type ActivityPage = Readonly<{ workflow: string; limit: number; after?: readonly [string, string]; dailyGroup?: { workflow: string | null; edges: string } }>;

function namedRead<T>(daily: boolean, runId: string, workflow: string, read: () => T): T {
  try { return read(); }
  catch (error) {
    if (!daily) throw error;
    throw new DailyRecordsRunUnreadableError({ runId, workflow }, error);
  }
}

function readActivityPageRows(connection: Pick<ActivityReadConnection, "prepare" | "runIndex">, from: string, to: string, page?: ActivityPage) {
  const { after, dailyGroup } = page ?? {};
  const group = dailyGroup === undefined ? "" : `AND (${dailyRecordsGroupSql}) ${dailyGroup.workflow === null ? "<>''" : "IN (?, '!')"}`;
  const groupArgs = dailyGroup === undefined ? [] : [dailyGroup.edges, ...(dailyGroup.workflow === null ? [] : [dailyGroup.workflow])];
  return (page === undefined
    ? connection.prepare(`SELECT * FROM runs ${connection.runIndex("runs_day_idx")}
            WHERE local_day BETWEEN ? AND ? ORDER BY workflow,local_day,id`).all(from, to)
    : connection.prepare(`SELECT r.* FROM runs AS r ${connection.runIndex("runs_workflow_day_idx")}
            WHERE workflow=? AND local_day<=? AND ${after === undefined ? "local_day>=?" : "(local_day,id)>(?,?)"}
            ${group} ORDER BY local_day,id LIMIT ?`).all(page.workflow, to, ...after ?? [from], ...groupArgs, page.limit))
    .map(row => namedRead(dailyGroup !== undefined, String(row.id), String(row.workflow),
      () => ({ run: runRecordFromRow(row), localDay: z.iso.date().parse(row.local_day) })));
}

function unresolvedActivityParents(
  connection: Pick<ActivityReadConnection, "readRun" | "retainedManifests">,
  runs: ReturnType<typeof readActivityPageRows>, daily: boolean,
) {
  const bindings = new Map<string, { traceId: string; manifests: readonly DelegationManifest[] }>();
  return runs.flatMap(({ run: { envelope } }) => namedRead(daily, envelope.runId, envelope.workflow, () => {
    const parent = envelope.parent;
    if (parent === undefined) return [];
    let binding = bindings.get(parent.runId);
    if (binding === undefined) {
      const owner = connection.readRun(parent.runId);
      if (owner === undefined) throw new Error("activity-run-parent-unavailable");
      binding = { traceId: owner.envelope.traceId, manifests: connection.retainedManifests(parent.runId) };
      bindings.set(parent.runId, binding);
    }
    if (binding.traceId !== parent.tracePrefix) throw new Error("activity-run-parent-trace-mismatch");
    const edge = binding.manifests.filter(manifest => manifest.edgeId === parent.edgeId);
    const admitted = edge.some(manifest => manifest.children.some(child => child.childRunId === envelope.runId && child.childItemId === envelope.itemId));
    return admitted && edge.every(manifest => manifest.policy.visibility !== "linked") ? [] : [envelope];
  }));
}

export function readActivityRuns(
  connection: Pick<ActivityReadConnection, "state" | "authorityReadSnapshot" | "validateSources" | "prepare" | "runIndex" | "readRun" | "retainedManifests" | "readParents" | "waitState">,
  from: string, to: string, page?: ActivityPage,
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const prior = connection.state.runPage;
    connection.state.runPage = page !== undefined;
    try {
      const runs = readActivityPageRows(connection, from, to, page);
      const unresolved = unresolvedActivityParents(connection, runs, page?.dailyGroup !== undefined);
      const parents = connection.readParents(unresolved);
      for (const { runId, workflow } of unresolved) if (!parents.has(runId)) namedRead(page?.dailyGroup !== undefined, runId, workflow, () => {
        throw new Error("activity-run-parent-unavailable");
      });
      return runs.map(({ run, localDay }) => {
        const parent = parents.get(run.envelope.runId);
        const topLevel = run.envelope.parent === undefined || (parent !== undefined && isQueueTopLevel({ parent }));
        const delegationWait = run.lifecycle.state === "queued" && topLevel ? connection.waitState(run) : null;
        return { run, localDay, topLevel, delegationWait };
      });
    } finally { connection.state.runPage = prior; }
  });
}
