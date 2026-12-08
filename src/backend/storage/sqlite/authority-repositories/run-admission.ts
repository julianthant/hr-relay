import { z } from "zod";
import { RunRecordSchema } from "../../../../models/run/record.js";
import { RunSessionRecordSchema } from "../../../../models/run/session.js";
import { RunLifecycleCommandRecordSchema } from "../../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { unreleasedQuitHoldSql } from "../authority-stored-rows.js";
import { ApplicationAdmissionHoldSchema, ApplicationAdmissionReleaseSchema, type ApplicationAdmissionRequestSchema } from "../run-store-contracts.js";
import type { AuthorityConnection, AuthorityDelegationOperations } from "./connection.js";

type RunAdmissionConnection = Pick<AuthorityConnection, "admissionHoldsIndexed" | "now" | "prepare" | "readProjectedAdmission" | "readRecord"
  | "runtimeConfigGeneration" | "withAuthorityTransaction"> & Readonly<{
  runRows: Pick<AuthorityConnection["runRows"], "nextItemAttempt" | "nextWorkflowRunNumber" | "read" | "write">;
  delegation: Readonly<{ lifecycleJournal: Pick<AuthorityDelegationOperations["lifecycleJournal"], "insertAudit" | "insertCommand"> }>;
}>;
type Runs = AuthorityRepositories["runs"];
type RunAdmissionRepository = Pick<Runs, "admission" | "enqueue" | "holdAdmission" | "quitAdmission" | "releaseQuitAdmission">;

function runAdmission(connection: RunAdmissionConnection): ReturnType<Runs["admission"]> {
  const generation = connection.runtimeConfigGeneration() ?? 0;
  return connection.readProjectedAdmission(generation, () => {
    const indexed = connection.admissionHoldsIndexed();
    const row = z.strictObject({ commandId: z.uuid(), hold: z.enum(["quit", ...ApplicationAdmissionHoldSchema.shape.reason.options]) }).optional().parse(connection.prepare(`SELECT id AS commandId,
        CASE family WHEN 'application' THEN 'quit' ELSE json_extract(request_json,'$.request.reason') END AS hold FROM commands held
        WHERE state='succeeded' AND ((${unreleasedQuitHoldSql(indexed)}) OR (family='run-lifecycle'
        ${indexed ? "AND json_extract(request_json,'$.family') IS NULL" : ""}
        AND json_extract(request_json,'$.operation')='application-admission'
        AND json_type(request_json,'$.request.reason')='text'
        AND json_extract(request_json,'$.request.runtimeGeneration')=?)) ORDER BY created_at,id LIMIT 1`).get(generation, generation, generation));
    return row === undefined ? { state: "open" } : { state: "draining", commandId: row.commandId, hold: row.hold };
  });
}

function quitAdmission(connection: RunAdmissionConnection): string | undefined {
  const generation = connection.runtimeConfigGeneration() ?? 0;
  return z.strictObject({ commandId: z.uuid() }).optional().parse(connection.prepare(`SELECT id AS commandId FROM commands held
      WHERE state='succeeded' AND ${unreleasedQuitHoldSql()} ORDER BY created_at,id LIMIT 1`).get(generation, generation))?.commandId;
}

function insertAdmissionCommand(connection: RunAdmissionConnection, request: z.infer<typeof ApplicationAdmissionRequestSchema>): void {
  const command = RunLifecycleCommandRecordSchema.parse({ kind: "run-lifecycle", operation: "application-admission",
    commandId: request.commandId, request,
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0application-admission\0${canonicalJsonStringify(request)}`),
    fence: { kind: "none" }, recordedAt: connection.now().toISOString() });
  connection.delegation.lifecycleJournal.insertCommand(command);
  connection.delegation.lifecycleJournal.insertAudit({ kind: "run-lifecycle", auditId: request.commandId, request: command,
    result: { kind: "application", runtimeGeneration: request.runtimeGeneration }, completedAt: command.recordedAt });
}

function holdAdmission(connection: RunAdmissionConnection, input: unknown): void {
  connection.withAuthorityTransaction(() => {
    const request = ApplicationAdmissionHoldSchema.parse(input);
    if (connection.runtimeConfigGeneration() !== request.runtimeGeneration) throw new Error("application-runtime-stale");
    const current = runAdmission(connection);
    if (current.state !== "open" && current.commandId !== request.commandId) throw new Error("application-admission-held");
    insertAdmissionCommand(connection, request);
  });
}

function releaseQuitAdmission(connection: RunAdmissionConnection, input: unknown): void {
  connection.withAuthorityTransaction(() => {
    const request = ApplicationAdmissionReleaseSchema.parse(input);
    if (connection.runtimeConfigGeneration() !== request.runtimeGeneration) throw new Error("application-runtime-stale");
    const current = runAdmission(connection);
    if (current.state !== "draining" || current.hold !== "quit" || current.commandId !== request.releases) throw new Error("application-quit-admission-not-held");
    insertAdmissionCommand(connection, request);
  });
}

/** Refuses a session authority never wrote, or one that groups another workflow. */
function assertEnqueueSession(connection: RunAdmissionConnection, record: z.infer<typeof RunRecordSchema>): void {
  if (record.sessionId !== undefined) {
    const session = connection.readRecord("run_batches", record.sessionId, RunSessionRecordSchema);
    if (session === undefined) {
      throw new Error(
        `run ${record.envelope.runId} names session ${record.sessionId}, which authority never wrote; `
        + "a session row is inserted before its first member, never after",
      );
    }
    if (session.workflow !== record.envelope.workflow) {
      throw new Error(
        `run ${record.envelope.runId} of ${record.envelope.workflow} names session ${record.sessionId}, `
        + `which groups ${session.workflow}; a session groups runs of one workflow`,
      );
    }
  }
}

/** Refuses an item attempt that is already spent. */
function assertUnspentAttempt(connection: RunAdmissionConnection, record: z.infer<typeof RunRecordSchema>): void {
  const next = connection.runRows.nextItemAttempt(record.envelope.workflow, record.envelope.itemId);
  if (record.envelope.attempt < next) {
    throw new Error(
      `run ${record.envelope.runId} is enqueued for ${record.envelope.workflow} item `
      + `${record.envelope.itemId} at attempt ${String(record.envelope.attempt)}, which that item has `
      + `already spent (its next unspent attempt is ${String(next)}); an attempt is the item's, not `
      + "the run's, and no two runs of one item may hold the same one",
    );
  }
}

/** Refuses a workflow run number that is already spent. */
function assertUnspentRunNumber(connection: RunAdmissionConnection, record: z.infer<typeof RunRecordSchema>): void {
  if (record.runNumber !== undefined) {
    const nextNumber = connection.runRows.nextWorkflowRunNumber(record.envelope.workflow);
    if (record.runNumber < nextNumber) {
      throw new Error(
        `run ${record.envelope.runId} is enqueued for ${record.envelope.workflow} at run number `
        + `#${String(record.runNumber)}, which that workflow has already spent (its next unspent `
        + `number is #${String(nextNumber)}); an ordinal names one run of a workflow forever, so no `
        + "two runs of one workflow may hold the same one",
      );
    }
  }
}

function enqueue(connection: RunAdmissionConnection, input: unknown) {
  const record = RunRecordSchema.parse(input);
  if (record.lifecycle.state !== "queued") {
    throw new Error(`run ${record.envelope.runId} must be enqueued in the queued state, not ${record.lifecycle.state}`);
  }
  const json = canonicalJsonStringify(record);
  return connection.withAuthorityTransaction(() => {
    const existing = connection.runRows.read(record.envelope.runId);
    if (existing !== undefined) {
      if (canonicalJsonStringify(existing) !== json) {
        throw new Error(`run id ${record.envelope.runId} already exists with different content`);
      }
      return Object.freeze({ state: "existing" as const, record: existing });
    }
    if (runAdmission(connection).state !== "open") throw new Error("application-admission-draining");
    assertUnspentAttempt(connection, record);
    assertEnqueueSession(connection, record);
    assertUnspentRunNumber(connection, record);
    connection.runRows.write(record, "insert");
    return Object.freeze({ state: "inserted" as const, record });
  });
}

/** Application admission holds and the enqueue that honours them. */
export function createRunAdmissionRepository(connection: RunAdmissionConnection): RunAdmissionRepository {
  return Object.freeze({
    holdAdmission: (input: unknown) => { holdAdmission(connection, input); },
    releaseQuitAdmission: (input: unknown) => { releaseQuitAdmission(connection, input); },
    admission: () => runAdmission(connection),
    quitAdmission: () => quitAdmission(connection),
    enqueue: (input: unknown) => enqueue(connection, input),
  });
}
