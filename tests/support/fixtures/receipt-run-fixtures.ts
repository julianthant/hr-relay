import { currentBuildId } from "../../../src/backend/runtime/build-id.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { buildRunResult } from "../../../src/backend/runs/lifecycle/run-result.js";
import type { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import {
  RunRecordSchema,
  type RunRecord,
} from "../../../src/models/run/record.js";
import { SeparationsIdentityCheckCanonicalInput } from "../../../src/workflows/separations/steps/identity-check/step.js";
import { SeparationsVerifyIdentityApproval } from "../../../src/models/workflows/separations/verify-identity-approval.js";
import { IdentityApprovalResultSchema } from "../../../src/rules/separations/identity-approval.js";
import { GateResultRecordSchema } from "../../../src/models/workflow/gates.js";
import { personLookupDescriptor, separationsIdentityCheckDescriptor } from "../helpers/registered-workflows.js";
import { EXIT_RUN_ID, seedExitRunClaims, storeExitRunCheckpoints } from "./receipt-run-person-lookup.js";
import { CONFIG_FINGERPRINT, CONFIG_SNAPSHOT_ID, IMPL_FINGERPRINT, INGRESS_SCHEMA_HASH, provenance } from "./receipt-run-provenance.js";

export { EXIT_CRM_RECORD_ID, EXIT_EID, EXIT_RUN_ID, EXIT_TRACE_ID } from "./receipt-run-person-lookup.js";
export const EXIT_TERMINAL_AT = "2026-08-04T00:11:13.500Z";

interface SeededExitRun {
  readonly run: RunRecord;
  readonly checkpoints: readonly unknown[];
}

export function seedPersonLookupExitRun(
  database: AuthorityDatabase,
  options: { readonly dryRun?: boolean } = {},
): SeededExitRun {
  const { run, claim } = seedExitRunClaims(database, options.dryRun ?? false);
  const { identityCheckpoints, activeStatus } = storeExitRunCheckpoints(database, claim.claimGeneration);
  const built = buildRunResult(
    personLookupDescriptor,
    run,
    [
      ...identityCheckpoints.map(value => ({ state: "resolved" as const, nodeId: RunCheckpointRecordSchema.parse(value).nodeId, checkpoint: value })),
      { state: "not-run", nodeId: "matching", reason: "condition-false" },
      { state: "not-run", nodeId: "crm-results", reason: "condition-false" },
      { state: "resolved", nodeId: "active-status", checkpoint: activeStatus },
      { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
    ],
    { clock: manualClock(new Date(EXIT_TERMINAL_AT)) },
  );
  database.runLifecycle.terminalizeSuccess(
    {
      result: built.record,
      authorization: {
        kind: "done",
        runId: built.record.runId,
        workflowId: built.record.workflowId,
        attempt: built.record.attempt,
        descriptorVersion: built.record.descriptorVersion,
        contractFingerprint: built.record.contractFingerprint,
        expectedVersion: run.version,
        claim,
        authorizedAt: EXIT_TERMINAL_AT,
        resultDigest: built.record.resultDigest,
      },
    },
    built.authorization,
  );

  const terminal = database.authority.runs.get(EXIT_RUN_ID);
  if (terminal === undefined)
    throw new Error("exit run vanished after terminalization");
  return { run: terminal, checkpoints: database.authority.runCheckpoints.listByItem(terminal.envelope.workflow, terminal.envelope.itemId) };
}

const GATE_RUN_ID = "774cb34c-c684-44d7-9c43-b4d460c8a51c";
const GATE_TRACE_ID = "si-161551-774c";
const GATE_ITEM_ID = "45104510-4510-4510-8510-451045104510";
const GATE_COMMAND_ID = "4928fee1-d93c-43f7-bb25-e225f4e5aca5";
export const GATE_RESOLVED_BY = "local-operator";
export const GATE_RESOLVED_AT = "2026-08-12T23:16:43.985Z";
const GATE_APPROVAL_AT = "2026-08-12T23:16:44.500Z";
const GATE_TERMINAL_AT = "2026-08-12T23:16:45.000Z";

interface IdentityGateReceiptEvidence {
  readonly run: unknown;
  readonly result: unknown;
  readonly checkpoints: readonly unknown[];
  readonly gateResults: readonly unknown[];

  readonly evidenceDigest: string;
}

const descriptor = separationsIdentityCheckDescriptor;
const approvalOutput = SeparationsVerifyIdentityApproval.example;

function identityGateApproval() {
  const evidenceDigest = approvalOutput.approved.evidenceDigest;

  const approvalCheckpoint = RunCheckpointRecordSchema.parse({
    workflowId: descriptor.id,
    itemId: GATE_ITEM_ID,
    nodeId: "approval",
    attempt: 1,
    claimGeneration: 1,
    runId: GATE_RUN_ID,
    output: {
      schemaHash: deriveSchemaHash(SeparationsVerifyIdentityApproval.output, "output"),
      value: approvalOutput,
    },
    descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: IMPL_FINGERPRINT,
    provenance: provenance(
      ["documentNumber", "approved", "jobs"],
      "derived",
      GATE_APPROVAL_AT,
    ),
    writtenAt: GATE_APPROVAL_AT,
  });

  if (!("chosenFrom" in approvalOutput.approved)) {
    throw new Error(
      "the gate fixture requires an operator-approved identity subject",
    );
  }

  const gateResult = GateResultRecordSchema.parse({
    runId: GATE_RUN_ID,
    gateId: "identity-approval",
    nodeId: "identity-approval",
    commandId: GATE_COMMAND_ID,
    expectedVersion: 17,
    resolvedBy: GATE_RESOLVED_BY,
    resolvedAt: GATE_RESOLVED_AT,
    checkpointFingerprint: IMPL_FINGERPRINT,
    result: {
      schemaHash: deriveSchemaHash(IdentityApprovalResultSchema, "output"),
      value: {
        decision: "approved",
        eid: approvalOutput.approved.emplId,
        chosenFrom: approvalOutput.approved.chosenFrom,
        evidenceDigest,
      },
    },
  });
  return { approvalCheckpoint, gateResult, evidenceDigest };
}

function identityGateRunInput() {
  const canonicalInput = {
    documentNumber: approvalOutput.documentNumber,
    employeeName: approvalOutput.approved.ucpathName,
    emplId: approvalOutput.approved.emplId,
    emplIdSource: "document-eid",
    documentEid: { state: "present", value: approvalOutput.approved.emplId },
  };
  return {
    envelope: {
      runId: GATE_RUN_ID,
      workflow: descriptor.id,
      itemId: GATE_ITEM_ID,
      traceId: GATE_TRACE_ID,
      descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint, buildId: currentBuildId(),
      resolvedInstance: { ucpath: "prod" },
      configFingerprint: CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT_ID,
      shape: "single",
      priority: "interactive",
      dryRun: false,
      attempt: 1,
      enqueuedAt: GATE_RESOLVED_AT,
    },
    input: {
      raw: canonicalInput,
      parsed: {
        protectedBindings: [],
        schemaHash: deriveSchemaHash(
          SeparationsIdentityCheckCanonicalInput,
          "output",
        ),
        value: canonicalInput,
      },
      ingressSchemaHash: INGRESS_SCHEMA_HASH,
    },
    lifecycle: {
      state: "terminal",
      outcome: "done",
      endedAt: GATE_TERMINAL_AT,
    },
    claimGeneration: 1,
    version: 18,
    createdAt: GATE_RESOLVED_AT,
    updatedAt: GATE_TERMINAL_AT,
  };
}

export function identityGateReceiptEvidence(): IdentityGateReceiptEvidence {
  const { approvalCheckpoint, gateResult, evidenceDigest } = identityGateApproval();
  const run = identityGateRunInput();
  const built = buildRunResult(
    descriptor,
    {
      ...run,
      lifecycle: {
        state: "running",
        workerId: "identity-check-worker-1",
        claimedAt: GATE_RESOLVED_AT,
        heartbeatAt: GATE_APPROVAL_AT,
        currentNodeId: "approval",
      },
      version: 17,
    },
    [{ state: "resolved", nodeId: "approval", checkpoint: approvalCheckpoint }],
    { clock: manualClock(new Date(GATE_TERMINAL_AT)) },
  );

  return {
    run: RunRecordSchema.parse({
      ...run,
      completion: {
        schemaVersion: 1,
        kind: "done",
        expectedVersion: 17,
        claim: { workerId: "identity-check-worker-1", claimGeneration: 1 },
        authorizedAt: GATE_TERMINAL_AT,
        resultDigest: built.record.resultDigest,
      },
    }),
    result: built.record,
    checkpoints: [approvalCheckpoint],
    gateResults: [gateResult],
    evidenceDigest,
  };
}
