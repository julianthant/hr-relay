import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { transactionCheckpointProvenance } from "../../../src/backend/runs/provenance/task-provenance.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { KualiSaveSeparationFinalization } from "../../../src/models/systems/kuali/save-separation-finalization.js";
import { RunCheckpointRecordSchema, type FactProvenance, type RunCheckpointRecord } from "../../../src/models/workflow/checkpoint.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety.js";
import { buildRunResult } from "../../../src/backend/runs/lifecycle/run-result.js";
import type { ReceiptWriteEvidence } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import {
  RunResultRecordSchema,
  type RunResultRecord,
  deriveTerminalDependencyDigest,
} from "../../../src/models/run/result.js";
import { SeparationsKualiFinalizationCanonicalInput } from "../../../src/workflows/separations/steps/kuali-finalization/step.js";
import { separationsKualiFinalizationDescriptor } from "../helpers/registered-workflows.js";
import { SeparationsVerifyIdentityApproval } from "../../../src/models/workflows/separations/verify-identity-approval.js";
import { SeparationsMatchDepartmentOption } from "../../../src/models/workflows/separations/match-department-option.js";
import { FINALIZATION_RUN_INPUT, FINALIZATION_SCOPE_OUTPUTS } from "../helpers/kuali-finalization-fixtures.js";
import { KUALI_CONFIRMED_AT, KUALI_FENCED_AT, KUALI_ITEM_ID, KUALI_RUN_ID, KUALI_SAVED_PROOF, KUALI_TRACE_ID, kualiReceiptWrite } from "./kuali-receipt-write.js";
import { CONFIG_FINGERPRINT, CONFIG_SNAPSHOT_ID, IMPL_FINGERPRINT, INGRESS_SCHEMA_HASH, provenance } from "./receipt-run-provenance.js";

export { KUALI_CONFIRMED_AT, KUALI_DOCUMENT_NUMBER, KUALI_EID, KUALI_IDEMPOTENCY_KEY, KUALI_INTENT_ID, KUALI_RUN_ID, KUALI_VALUE } from "./kuali-receipt-write.js";

const descriptor = separationsKualiFinalizationDescriptor;
const RUNNING_LIFECYCLE = Object.freeze({
  state: "running",
  workerId: "kuali-receipt-worker-1",
  claimedAt: KUALI_FENCED_AT,
  heartbeatAt: KUALI_CONFIRMED_AT,
  currentNodeId: "finalize-kuali",
});

interface KualiReceiptEvidence {
  readonly run: unknown;
  readonly result: unknown;
  readonly checkpoints: readonly unknown[];
  readonly writes: readonly ReceiptWriteEvidence[];
}

export function kualiReceiptEvidence(
  input?: Readonly<{ readonly contractFingerprint?: string; readonly transactionProvenance?: readonly FactProvenance[] }>,
): KualiReceiptEvidence {
  const storedContractFingerprint = input?.contractFingerprint ?? descriptor.contractFingerprint;
  const proofSchemaHash = deriveSchemaHash(
    KualiSaveSeparationFinalization.writeSafety.completion.proofSchema,
    "output",
  );
  const transactionCheckpoint = committedKualiCheckpoint(proofSchemaHash, input?.transactionProvenance);
  const [approvalCheckpoint, departmentCheckpoint] = dependencyCheckpoints();
  const checkpoints = [approvalCheckpoint, departmentCheckpoint, transactionCheckpoint];
  const { run, result } = terminalKualiRun({ approvalCheckpoint, departmentCheckpoint, transactionCheckpoint });
  const writes = [kualiReceiptWrite(proofSchemaHash)];
  if (storedContractFingerprint === descriptor.contractFingerprint) {
    return { run, result, checkpoints, writes };
  }
  return retainKualiContract({ run, checkpoints, result, writes, storedContractFingerprint });
}

function committedKualiCheckpoint(
  proofSchemaHash: string,
  transactionProvenance: readonly FactProvenance[] | undefined,
) {
  const outputSchemaHash = deriveSchemaHash(
    KualiSaveSeparationFinalization.output,
    "output",
  );
  const outcome = TransactionOutcomeSchema.parse({
    disposition: "committed",
    proofSource: "normal-output",
    proof: { schemaHash: proofSchemaHash, value: KUALI_SAVED_PROOF },
    output: {
      schemaHash: outputSchemaHash,
      value: { savedState: KUALI_SAVED_PROOF },
    },
    confirmedAt: KUALI_CONFIRMED_AT,
  });
  return RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: KUALI_ITEM_ID,
    nodeId: "finalize-kuali",
    attempt: 1,
    claimGeneration: 1,
    runId: KUALI_RUN_ID,
    output: {
      schemaHash: deriveSchemaHash(TransactionOutcomeSchema, "output"),
      value: outcome,
    },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: IMPL_FINGERPRINT,
    provenance: transactionProvenance === undefined
      ? transactionCheckpointProvenance(outcome, KUALI_CONFIRMED_AT) : transactionProvenance,
    writtenAt: KUALI_CONFIRMED_AT,
  });
}

function dependencyCheckpoint(
  input: Readonly<{
    nodeId: "approval" | "department-option";
    schema: Parameters<typeof deriveSchemaHash>[0];
    value: unknown;
    paths: readonly string[];
  }>,
) {
  return RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: KUALI_ITEM_ID,
    nodeId: input.nodeId,
    attempt: 1,
    claimGeneration: 1,
    runId: KUALI_RUN_ID,
    output: {
      schemaHash: deriveSchemaHash(input.schema, "output"),
      value: input.value,
    },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: IMPL_FINGERPRINT,
    provenance: provenance(input.paths, "derived", KUALI_FENCED_AT),
    writtenAt: KUALI_FENCED_AT,
  });
}

function dependencyCheckpoints() {
  const approvalCheckpoint = dependencyCheckpoint({
    nodeId: "approval",
    schema: SeparationsVerifyIdentityApproval.output,
    value: FINALIZATION_SCOPE_OUTPUTS.approval,
    paths: [
      "documentNumber",
      "approved.emplId",
      "approved.chosenFrom",
      "approved.evidenceDigest",
      "approved.ucpathName",
      "approved.nameTier",
      "approved.approvalShape",
      "jobs.disposition",
      "jobs.rowCount",
      "jobs.activeRowCount",
      "jobs.inactiveRowCount",
      "jobs.unknownRowCount",
      "jobs.rows",
      "jobs.unreadableCells",
    ],
  });
  const departmentCheckpoint = dependencyCheckpoint({
    nodeId: "department-option",
    schema: SeparationsMatchDepartmentOption.output,
    value: FINALIZATION_SCOPE_OUTPUTS["department-option"],
    paths: [
      "option",
      "departmentCode",
      "optionDescription",
      "ucpathDepartment",
      "observedOptionCount",
    ],
  });
  return [approvalCheckpoint, departmentCheckpoint] as const;
}

function kualiRunInput() {
  const canonicalInput = { ...FINALIZATION_RUN_INPUT };
  return {
    envelope: {
      runId: KUALI_RUN_ID,
      workflow: descriptor.id,
      itemId: KUALI_ITEM_ID,
      traceId: KUALI_TRACE_ID,
      descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint, buildId: currentBuildId(),
      resolvedInstance: { kuali: "prod" },
      configFingerprint: CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT_ID,
      shape: "single",
      priority: "interactive",
      dryRun: false,
      attempt: 1,
      enqueuedAt: KUALI_FENCED_AT,
    },
    input: {
      raw: canonicalInput,
      parsed: {
        protectedBindings: [{ kind: "protected-store", inputPath: "timekeeperName", name: "timekeeperName", valueId: "11111111-1111-4111-8111-111111111111" }],
        schemaHash: deriveSchemaHash(
          SeparationsKualiFinalizationCanonicalInput,
          "output",
        ),
        value: canonicalInput,
      },
      ingressSchemaHash: INGRESS_SCHEMA_HASH,
    },
    lifecycle: {
      state: "terminal",
      outcome: "done",
      endedAt: KUALI_CONFIRMED_AT,
    },
    claimGeneration: 1,
    version: 5,
    createdAt: KUALI_FENCED_AT,
    updatedAt: KUALI_CONFIRMED_AT,
  };
}

function terminalKualiRun({ approvalCheckpoint, departmentCheckpoint, transactionCheckpoint }: Readonly<{
  approvalCheckpoint: RunCheckpointRecord;
  departmentCheckpoint: RunCheckpointRecord;
  transactionCheckpoint: RunCheckpointRecord;
}>) {
  const run = kualiRunInput();
  const built = buildRunResult(
    descriptor,
    { ...run, lifecycle: RUNNING_LIFECYCLE, version: 4 },
    [
      { state: "resolved", nodeId: "approval", checkpoint: approvalCheckpoint },
      {
        state: "resolved",
        nodeId: "department-option",
        checkpoint: departmentCheckpoint,
      },
      {
        state: "resolved",
        nodeId: "finalize-kuali",
        checkpoint: transactionCheckpoint,
      },
    ],
    { clock: manualClock(new Date(KUALI_CONFIRMED_AT)) },
  );
  const result = built.record;
  const completedRun = RunRecordSchema.parse({
    ...run,
    completion: {
      schemaVersion: 1,
      kind: "done",
      expectedVersion: 4,
      claim: { workerId: RUNNING_LIFECYCLE.workerId, claimGeneration: 1 },
      authorizedAt: KUALI_CONFIRMED_AT,
      resultDigest: result.resultDigest,
    },
  });
  return { run: completedRun, result };
}

function retainKualiContract({ run, checkpoints, result, writes, storedContractFingerprint }: Readonly<{
  run: RunRecord;
  checkpoints: readonly RunCheckpointRecord[];
  result: RunResultRecord;
  writes: readonly ReceiptWriteEvidence[];
  storedContractFingerprint: string;
}>) {
  const storedRun = RunRecordSchema.parse({
    ...run,
    envelope: {
      ...run.envelope,
      contractFingerprint: storedContractFingerprint,
    },
  });
  const storedCheckpoints = checkpoints.map((record) =>
    RunCheckpointRecordSchema.parse({
      ...record,
      contractFingerprint: storedContractFingerprint,
    }),
  );
  const storedDependencies = result.dependencies.map((dependency) =>
    dependency.state === "resolved"
      ? { ...dependency, contractFingerprint: storedContractFingerprint }
      : dependency,
  );
  const storedResult = RunResultRecordSchema.parse({
    ...result,
    contractFingerprint: storedContractFingerprint,
    dependencies: storedDependencies,
    dependencyDigest: deriveTerminalDependencyDigest(storedDependencies),
  });
  return {
    run: storedRun,
    result: storedResult,
    checkpoints: storedCheckpoints,
    writes,
  };
}
