import assert from "node:assert/strict";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { rejectCheckDamage } from "./held-check-replays.js";

export function requireRetryHistory(input: { database: AuthorityDatabase; clock: Clock }, descriptor: AnyWorkflowDescriptor,
  runId: string, stop: "done" | "backoff" | "cancelled") {
  const { database } = input;
  const { runs, runStateFacts } = database.authority;
  const paused = runs.get(runId);
  assert.ok(paused?.pause?.state === "paused");
  const rows = runStateFacts.list(runId);
  const prefix = `${paused.envelope.traceId}/eligible#${paused.claimGeneration}.`;
  const ends = rows.flatMap(({ fact }) => fact.kind === "step-finished" && fact.execution.startsWith(prefix) ? [[fact.execution, fact.outcome]] : []);
  assert.deepEqual(ends, stop === "backoff" ? [[prefix + "1", "failed"]] : [[prefix + "1", "failed"], [prefix + "2", stop]]);
  if (stop === "cancelled") {
    const exhausted = rows.map(row => row.fact.kind === "step-finished" && row.fact.execution === prefix + "2"
      ? { ...row, fact: { ...row.fact, outcome: "failed" as const, notRunReason: null } } : row);
    rejectCheckDamage(input, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => exhausted } });
  }
  const damaged = rows.filter(({ fact }) => fact.kind !== "step-finished" || fact.execution !== prefix + "1");
  rejectCheckDamage(input, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => damaged } });
  const wrong = rows.map(row => "execution" in row.fact && row.fact.execution === prefix + "1"
    ? { ...row, fact: { ...row.fact, execution: prefix + "3" } } : row);
  rejectCheckDamage(input, descriptor, runId, { runStateFacts: { ...runStateFacts, list: () => wrong } });
}
