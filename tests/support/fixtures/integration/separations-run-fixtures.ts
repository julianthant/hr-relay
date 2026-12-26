import assert from "node:assert/strict";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { TransactionOutcomeSchema } from "../../../../src/rules/write-safety/write-safety-primitives.js";
import { taskImplFingerprint } from "../../../../src/workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { separationsDescriptor } from "../../helpers/registered-workflows.js";
import { runSettlementColumns } from "../../../../src/backend/storage/sqlite/run-settlement-row.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { IsoInstantSchema, NodeIdSchema } from "../../../../src/rules/identity/ids.js";
import { ucpathPendingTransactionSetDigest } from "../../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { appendRunStateFact } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { taskSpanPath } from "../../../../src/backend/logs/span-emitter.js";
import { DatabaseSync } from "node:sqlite";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import {
  deriveRunResultDigest,
  deriveTerminalDependencyDigest,
  RunResultRecordSchema,
  type RunResultRecord,
} from "../../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SeparationsResultSchema } from "../../../../src/workflows/separations/workflow.js";
import {
  COMPOSITION_ACTION_ID,
  COMPOSITION_DEPARTMENT_OPTION,
  COMPOSITION_DOCUMENT,
  COMPOSITION_EFFECTIVE_DATE,
  COMPOSITION_EID,
  COMPOSITION_FINALIZATION_FIELDS,
  COMPOSITION_KUALI_LDW,
  COMPOSITION_LAST_DAY_WORKED,
  COMPOSITION_NOW,
  COMPOSITION_RECEIPT,
  COMPOSITION_SCOPE_OUTPUTS,
  COMPOSITION_SEPARATION_DATE,
  COMPOSITION_UCPATH_NAME,
  compositionQueuedRun,
  SWEEP_NODE,
} from "../../helpers/separations-composition-fixtures.js";



export const CURRENT_SEPARATIONS_RESULT = SeparationsResultSchema.parse({
  documentNumber: COMPOSITION_DOCUMENT,
  approved: COMPOSITION_SCOPE_OUTPUTS.approval.approved,
  employment: {
    emplRecord: COMPOSITION_SCOPE_OUTPUTS.employment.emplRecord,
    payrollTitleCode: COMPOSITION_SCOPE_OUTPUTS.employment.payrollTitleCode,
    payrollTitle: COMPOSITION_SCOPE_OUTPUTS.employment.payrollTitle,
  },
  department: {
    option: COMPOSITION_DEPARTMENT_OPTION,
    departmentCode: COMPOSITION_SCOPE_OUTPUTS["department-option"].departmentCode,
  },
  dates: {
    kualiLastDayWorked: COMPOSITION_KUALI_LDW,
    lastDayWorked: COMPOSITION_LAST_DAY_WORKED,
    kualiSeparationDate: COMPOSITION_KUALI_LDW,
    separationDate: COMPOSITION_SEPARATION_DATE,
    terminationEffectiveDate: COMPOSITION_EFFECTIVE_DATE,
    lastDayWorkedChanged: false,
    separationDateChanged: true,
  },
  pendingSweep: {
    disposition: "committed",
    proof: {
      kind: "ucpath-pending-terminations-clear",
      emplId: COMPOSITION_EID,
      scannedRowCount: 0,
      observedAt: COMPOSITION_NOW,
      source: "ss-smart-hr-detail-read",
      version: 2,
      selectedTransactionIds: "none",
      protectedTransactionIds: "none",
      setDigest: ucpathPendingTransactionSetDigest({kind:"ucpath-pending-termination-set",emplId:COMPOSITION_EID,eligible:[],protected:[],source:"ss-smart-hr-detail-read",observedAt:IsoInstantSchema.parse(COMPOSITION_NOW)}),
    },
  },
  termination: {
    transactionNumber: COMPOSITION_RECEIPT,
    approvalStatus: "Pending",
    effectiveDate: COMPOSITION_EFFECTIVE_DATE,
    emplId: COMPOSITION_EID,
    displayedName: COMPOSITION_UCPATH_NAME,
    disposition: "committed",
  },
  finalization: {
    disposition: "committed",
    proof: {
      kind: "kuali-saved-finalization",
      actionId: COMPOSITION_ACTION_ID,
      documentNumber: COMPOSITION_DOCUMENT,
      observedEid: COMPOSITION_EID,
      fields: COMPOSITION_FINALIZATION_FIELDS,
      source: "reload-read-back",
    },
  },
});

export const CURRENT_SEPARATIONS_RESULT_SCHEMA_HASH = deriveSchemaHash(
  SeparationsResultSchema,
  "output",
);

export const TERMINAL_SEPARATIONS_RUN = RunRecordSchema.parse({
  ...compositionQueuedRun(),
  lifecycle: { state: "terminal", outcome: "done", endedAt: COMPOSITION_NOW },
  version: 2, claimGeneration: 1,
  completion: { schemaVersion: 1, kind: "done", expectedVersion: 1,
    claim: { workerId: "fixture-worker", claimGeneration: 1 }, authorizedAt: COMPOSITION_NOW,
    resultDigest: deriveRunResultDigest({ schemaHash: CURRENT_SEPARATIONS_RESULT_SCHEMA_HASH, value: CURRENT_SEPARATIONS_RESULT }) },
  updatedAt: COMPOSITION_NOW,
});

export function separationsRunResultRecord(
  run: RunRecord = TERMINAL_SEPARATIONS_RUN,
  value: unknown = CURRENT_SEPARATIONS_RESULT,
): RunResultRecord {
  const result = { schemaHash: CURRENT_SEPARATIONS_RESULT_SCHEMA_HASH, value };
  return RunResultRecordSchema.parse({
    runId: run.envelope.runId,
    attempt: run.envelope.attempt,
    workflowId: run.envelope.workflow,
    descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint,
    configSnapshotId: run.envelope.configSnapshotId,
    resultSchemaHash: CURRENT_SEPARATIONS_RESULT_SCHEMA_HASH,
    result,
    resultDigest: deriveRunResultDigest(result),
    dependencies: [],
    dependencyDigest: deriveTerminalDependencyDigest([]),
    createdAt: COMPOSITION_NOW,
  });
}

export const TERMINAL_SEPARATIONS_RESULT = separationsRunResultRecord();

export function seedSeparationsRunAuthority(
  database: AuthorityDatabase,
  path: string,
  run: RunRecord,
  result: RunResultRecord | undefined,
): void {
  const baseline = compositionQueuedRun();
  const { completion: _completion, ...unsettled } = run;
  const queued = RunRecordSchema.parse({
    ...unsettled,
    lifecycle: baseline.lifecycle,
    claimGeneration: 0,
    version: baseline.version,
    updatedAt: run.envelope.enqueuedAt,
  });
  database.authority.runs.enqueue(queued);
  const raw = new DatabaseSync(path);
  const triggerNames = ["runs_completion_immutable", "runs_completion_update"];
  const triggers = triggerNames.map(name => {
    const sql = raw.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql;
    if (typeof sql !== "string") throw new Error(`fixture completion trigger missing: ${name}`);
    return { name, sql };
  });
  try {
    const search = createRunSearchIndex(raw);
    search.installTracking();
    raw.exec("BEGIN IMMEDIATE");
    for (const trigger of triggers) raw.exec(`DROP TRIGGER ${trigger.name}`);
    const row = runRecordColumns(run);
    const keys = Object.keys(row).filter(key => key !== "id");
    raw.prepare(`UPDATE runs SET ${keys.map(key => `${key}=?`).join(",")} WHERE id=?`)
      .run(...keys.map(key => row[key as keyof typeof row]), run.envelope.runId);
    if (result !== undefined) {
      const settlement = runSettlementColumns(run, result);
      raw.prepare(`INSERT INTO run_results (${Object.keys(settlement).join(",")}) VALUES (${Object.keys(settlement).map(() => "?").join(",")})`)
        .run(...Object.values(settlement));
    }
    for (const trigger of triggers) raw.exec(trigger.sql);
    let publication = search.rebuild({ restart: true, limit: 500 }, database.getMeta().authorityGeneration, run.updatedAt);
    while (publication.state === "building") publication = search.rebuild({ restart: false, limit: 500 }, database.getMeta().authorityGeneration, run.updatedAt);
    raw.exec("COMMIT");
  } catch (error) {
    if (raw.isTransaction) raw.exec("ROLLBACK");
    throw error;
  } finally {
    raw.close();
  }
}

export function seedTerminalSeparationsResult(
  database: AuthorityDatabase,
  path: string,
  run: RunRecord = TERMINAL_SEPARATIONS_RUN,
  result: RunResultRecord = separationsRunResultRecord(run),
): void {
  seedSeparationsRunAuthority(database, path, run, result);
}

export function seedFilingJobSkip(path: string, { envelope, claimGeneration, createdAt }: RunRecord) {
  using raw = new DatabaseSync(path);
  const execution = taskSpanPath(envelope.traceId, NodeIdSchema.parse("filing-job"), 1, claimGeneration);
  appendRunStateFact(raw, envelope.runId, { kind: "step-finished", attempt: envelope.attempt, at: createdAt,
    execution, outcome: "skipped", notRunReason: "condition-false" });
}

export function seedTerminationDependencies(repositories: Pick<AuthorityRepositories, "runCheckpoints">, run: RunRecord,
  sweep: "matching" | "mismatching" | "omitted") {
  const { envelope, claimGeneration } = run;
  for (const node of descriptorRuntimeNodes(separationsDescriptor)) {
    const id = String(node.id);
    const base = { workflowId: envelope.workflow, itemId: envelope.itemId, nodeId: id, attempt: envelope.attempt,
      claimGeneration, runId: envelope.runId, descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
      provenance: [], writtenAt: run.createdAt };
    if (node.kind === "task" && (id === "approval" || id === "termination-type" || id === "employment" || id === "dates")) {
      repositories.runCheckpoints.insert({ ...base, implFingerprint: taskImplFingerprint(node.uses),
        output: { schemaHash: deriveSchemaHash(node.uses.output, "output"), value: COMPOSITION_SCOPE_OUTPUTS[id] } });
    }
    if (node.kind !== "transaction" || id !== SWEEP_NODE || sweep === "omitted") continue;
    const sweepResult = CURRENT_SEPARATIONS_RESULT.pendingSweep;
    assert.ok("proof" in sweepResult);
    const { proof } = sweepResult;
    repositories.runCheckpoints.insert({ ...base, implFingerprint: taskImplFingerprint(node.commit.uses),
      output: { schemaHash: deriveSchemaHash(TransactionOutcomeSchema, "output"), value: TransactionOutcomeSchema.parse({
        disposition: "committed", proofSource: "normal-output", confirmedAt: run.createdAt,
        proof: { schemaHash: deriveSchemaHash(node.commit.uses.writeSafety.completion.proofSchema, "output"), value: proof },
        output: { schemaHash: sweep === "mismatching" ? "a".repeat(64) : deriveSchemaHash(node.commit.uses.output, "output"),
          value: { cleared: proof } },
      }) } });
  }
}
