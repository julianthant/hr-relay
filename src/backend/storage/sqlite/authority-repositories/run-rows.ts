import { z } from "zod";
import { RunRecordSchema, runClaim, runTransitionViolation, type RunRecord } from "../../../../models/run/record.js";
import { ItemIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { sqliteChanges } from "../authority-connection.js";
import { runRecordColumns, transitionRunRecord } from "../run-record-row.js";
import { RunUpdateOutcomeSchema } from "../run-store-contracts.js";
import type { AuthorityConnection, AuthorityRunRows, RunMutationTarget } from "./connection.js";

type RunRowConnection = Pick<AuthorityConnection, "authorityWrite" | "prepare" | "readRecord" | "withAuthorityTransaction"> & Readonly<{
  /** Reads one run through the projection snapshot's row memo when one is open. */
  readProjected(runId: string, read: () => RunRecord | undefined): RunRecord | undefined;
  /** Replaces the stored row with `record` and returns the changed row count. */
  updateRecord(record: RunRecord): number;
  afterWrite(record: RunRecord): void;
}>;

// SQL max over no rows is NULL, meaning the item has no run attempt.
const MaxAttemptRowSchema = z.strictObject({ attempt: z.number().int().positive().nullable() });
const MaxRunNumberRowSchema = z.strictObject({ run_number: z.number().int().positive().nullable() });

function readRun(connection: RunRowConnection, runId: string): RunRecord | undefined {
  return connection.readProjected(runId,
    () => connection.readRecord("runs", runId, RunRecordSchema));
}

function nextItemAttempt(connection: RunRowConnection, workflow: string, itemId: string): number {
  const row = MaxAttemptRowSchema.parse(connection.prepare(`
      SELECT max(attempt) AS attempt FROM (
        SELECT attempt FROM runs WHERE workflow = ? AND item_id = ?
        UNION ALL
        SELECT attempt FROM deleted_runs WHERE workflow = ? AND item_id = ?
      )
    `).get(WorkflowIdSchema.parse(workflow), ItemIdSchema.parse(itemId), workflow, itemId));
  const highest = row.attempt;
  if (highest === null) return 1;
  return highest + 1;
}

function nextWorkflowRunNumber(connection: RunRowConnection, workflow: string): number {
  const row = MaxRunNumberRowSchema.parse(connection.prepare(`
      SELECT max(run_number) AS run_number FROM (
        SELECT max(run_number) AS run_number FROM runs WHERE workflow = ?
        UNION ALL
        SELECT max(run_number) FROM deleted_runs WHERE workflow = ?
      )
    `).get(WorkflowIdSchema.parse(workflow), workflow));
  const highest = row.run_number;
  if (highest === null) return 1;
  return highest + 1;
}

/** The one run-row write; an update is refused unless the run transition table allows it from the stored row. */
function writeRun(connection: RunRowConnection, record: RunRecord, mode: "insert" | "update"): void {
  if (mode === "update") {
    const current = readRun(connection, record.envelope.runId);
    const violation = current === undefined ? undefined : runTransitionViolation(current.lifecycle, record.lifecycle, record);
    if (violation !== undefined) throw new Error(`run ${record.envelope.runId}: ${violation}`);
  }
  const columns = runRecordColumns(record);
  const entries = Object.entries(columns).filter(([key]) => mode === "insert" || key !== "id");
  const keys = entries.map(([key]) => key);
  const values = entries.map(([, value]) => value);
  connection.authorityWrite("runs", () => {
    const result = mode === "insert"
      ? connection.prepare(`INSERT INTO runs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...values)
      : { changes: connection.updateRecord(record) };
    const changes = sqliteChanges(result.changes);
    if (changes !== 1) throw new Error(`run ${record.envelope.runId} ${mode} affected ${String(changes)} rows`);
    connection.afterWrite(record);
    return { result: undefined, changes };
  });
}

function mutateRun(connection: RunRowConnection, { runId, expectedVersion, now, claim }: RunMutationTarget, next: (current: RunRecord) => RunRecord) {
  return connection.withAuthorityTransaction(() => {
    const current = readRun(connection, runId);
    if (current === undefined) throw new Error(`run ${runId} does not exist`);
    if (current.version !== expectedVersion) {
      return RunUpdateOutcomeSchema.parse({
        state: "conflict",
        currentVersion: current.version,
        currentState: current.lifecycle.state,
        message: `run ${runId} is at version ${String(current.version)}, not ${String(expectedVersion)}`,
      });
    }
    if (claim !== undefined) {
      const held = runClaim(current);
      if (held === undefined
        || held.workerId !== claim.workerId
        || held.claimGeneration !== claim.claimGeneration) {
        return RunUpdateOutcomeSchema.parse({
          state: "conflict",
          currentVersion: current.version,
          currentState: current.lifecycle.state,
          message: `run ${runId} is no longer claimed by ${claim.workerId} at generation ${String(claim.claimGeneration)}`,
        });
      }
    }
    const candidate = next(current);
    const updated = transitionRunRecord(current, candidate, now);
    writeRun(connection, updated, "update");
    return RunUpdateOutcomeSchema.parse({ state: "applied", run: updated });
  });
}

/** Run row reads, the one run-row write and the guarded mutation, over the coordinator's connection. */
export function createRunRows(connection: RunRowConnection): AuthorityRunRows {
  // Typed before freezing so each arrow takes its parameter types from the contract.
  const rows: AuthorityRunRows = {
    read: (runId) => readRun(connection, runId),
    write: (record, mode) => { writeRun(connection, record, mode); },
    mutate: (target, next) => mutateRun(connection, target, next),
    nextItemAttempt: (workflow, itemId) => nextItemAttempt(connection, workflow, itemId),
    nextWorkflowRunNumber: (workflow) => nextWorkflowRunNumber(connection, workflow),
  };
  return Object.freeze(rows);
}
