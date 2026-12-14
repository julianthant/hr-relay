import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { taskImplFingerprint } from "../../../src/workflow-kit/fingerprints.js";
import type { WriteSequencerContext } from "../../../src/backend/runtime/execution/run-execution-write.js";
import { UcpathReadJobSummary } from "../../../src/models/systems/ucpath/read-job-summary.js";
import { SeparationsMatchIdentity } from "../../../src/models/workflows/separations/match-identity.js";
import { buildIdentityEvidencePacket, deriveIdentityEvidenceDigest, noSeparationWritePlan } from "../../../src/rules/separations/index.js";
import { SearchPersonOrgOutputSchema } from "../../../src/models/systems/ucpath/search-person-org.js";
import { UcpathVerifyTerminationFilingPresent } from "../../../src/models/systems/ucpath/verify-termination-filing-present.js";
import { SeparationsMatchDepartmentOption } from "../../../src/models/workflows/separations/match-department-option.js";
import { SeparationsVerifyIdentityApproval } from "../../../src/models/workflows/separations/verify-identity-approval.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import type { FinalizationHarness } from "./kuali-finalization-harness.js";
import type { RuntimeFlowNode } from "../../../src/models/workflow/graph.js";
import { separationsKualiFinalizationDescriptor } from "./registered-workflows.js";
import {
  FINALIZATION_DOCUMENT, FINALIZATION_EID, FINALIZATION_WORKFLOW_ID, FINALIZATION_NODE,
  FINALIZATION_DEPARTMENT_NODE, FINALIZATION_ITEM_ID, FINALIZATION_NOW, FINALIZATION_RUN_INPUT,
  FINALIZATION_NAME_SEARCH_OUTPUT, FINALIZATION_JOB_SUMMARY_READ, FINALIZATION_IDEMPOTENCY_KEY,
  FINALIZATION_SCOPE_OUTPUTS,
} from "./kuali-finalization-data.js";

export {
  FINALIZATION_ACTION_ID,
  FINALIZATION_DOCUMENT,
  FINALIZATION_EID,
  FINALIZATION_EMPL_RECORD,
  FINALIZATION_WORKFLOW_ID,
  FINALIZATION_NODE,
  FINALIZATION_WORKER_ID,
  FINALIZATION_RUN_ID,
  FINALIZATION_ITEM_ID,
  FINALIZATION_NOW,
  FINALIZATION_VARIABLES,
  FINALIZATION_FIELDS,
  FINALIZATION_RUN_INPUT,
  FINALIZATION_NAME_SEARCH_OUTPUT,
  FINALIZATION_JOB_SUMMARY_READ,
  FINALIZATION_SCOPE_OUTPUTS,
  finalizationQueuedRun
} from "./kuali-finalization-data.js";

export {
  type FinalizationHarness,
  finalizationHarness,
  finalizationClaimRunning
} from "./kuali-finalization-harness.js";

function finalizationNode(): Extract<
  RuntimeFlowNode,
  { kind: "transaction" }
> {
  const node = descriptorRuntimeNodes(
    separationsKualiFinalizationDescriptor,
  ).find(
    (
      candidate,
    ): candidate is Extract<RuntimeFlowNode, { kind: "transaction" }> =>
      candidate.kind === "transaction",
  );
  if (node === undefined)
    throw new Error("the finalization descriptor lost its transaction node");
  return node;
}

export function finalizationContext(
  run: RunRecord,
  claim: { workerId: string; claimGeneration: number },
  dryRun = false,
): WriteSequencerContext {
  return {
    descriptor: separationsKualiFinalizationDescriptor,
    node: finalizationNode(),
    run,
    claim: {
      workerId: claim.workerId,
      claimGeneration: claim.claimGeneration,
    } as WriteSequencerContext["claim"],
    scope: {
      input: { ...FINALIZATION_RUN_INPUT },
      outputs: { ...FINALIZATION_SCOPE_OUTPUTS },
    },
    dryRun,
    signal: new AbortController().signal,
  };
}

function finalizationNodeImplFingerprint(nodeId: string) {
  const node = descriptorRuntimeNodes(separationsKualiFinalizationDescriptor).find(candidate => String(candidate.id) === nodeId);
  if (node?.kind === "task") return taskImplFingerprint(node.uses);
  if (node?.kind === "transaction") return taskImplFingerprint(node.commit.uses);
  throw new Error(`finalization fixture has no task node ${nodeId}`);
}

const rowFor = (
  run: RunRecord,
  nodeId: string,
  schema: Parameters<typeof deriveSchemaHash>[0],
  value: unknown,
) =>
  RunCheckpointRecordSchema.parse({
    workflowId: FINALIZATION_WORKFLOW_ID,
    itemId: run.envelope.itemId,
    nodeId,
    attempt: run.envelope.attempt,
    claimGeneration: run.claimGeneration,
    runId: run.envelope.runId,
    output: {
      schemaHash: deriveSchemaHash(schema, "output"),
      value: schema.parse(value),
    },
    descriptorVersion: separationsKualiFinalizationDescriptor.version,
    contractFingerprint:
      separationsKualiFinalizationDescriptor.contractFingerprint,
    implFingerprint: finalizationNodeImplFingerprint(nodeId),
    provenance: [],
    writtenAt: FINALIZATION_NOW,
  });

function identityPacket() {
  if (FINALIZATION_JOB_SUMMARY_READ.state !== "read") {
    throw new Error("finalization fixture requires a read job summary");
  }
  const jobSummary = FINALIZATION_JOB_SUMMARY_READ.summary;
  const packet = buildIdentityEvidencePacket({
    documentNumber: FINALIZATION_DOCUMENT,
    documentName: FINALIZATION_RUN_INPUT.employeeName,
    documentEidText: FINALIZATION_EID,
    emplIdSource: "document-eid",
    documentEidConflicts: false,
    jobSummary,
    nameSelection: FINALIZATION_NAME_SEARCH_OUTPUT.selection,
    plan: noSeparationWritePlan(
      "this chunk finalizes the Kuali document alone; the composed `separations` graph is where the whole write plan — the UCPath termination included — exists to show",
    ),
  });
  return { jobSummary, packet };
}

export function finalizationPreviewDependencies(
  run: RunRecord,
): readonly unknown[] {
  const { jobSummary, packet } = identityPacket();
  const resolved = (nodeId: string, schema: Parameters<typeof deriveSchemaHash>[0], value: unknown) => ({
    state: "resolved",
    nodeId,
    checkpoint: rowFor(run, nodeId, schema, value),
  });
  return [
    resolved("job-summary", UcpathReadJobSummary.output, jobSummary),
    resolved("name-search", SearchPersonOrgOutputSchema, FINALIZATION_NAME_SEARCH_OUTPUT),
    resolved("comparison", SeparationsMatchIdentity.output, {
      packet,
      approvalRequired: false,
      evidenceDigest: deriveIdentityEvidenceDigest(packet),
    }),
    resolved("approval", SeparationsVerifyIdentityApproval.output, FINALIZATION_SCOPE_OUTPUTS.approval),
    resolved(FINALIZATION_DEPARTMENT_NODE, SeparationsMatchDepartmentOption.output, FINALIZATION_SCOPE_OUTPUTS[FINALIZATION_DEPARTMENT_NODE]),
    resolved("filing-presence", UcpathVerifyTerminationFilingPresent.output, FINALIZATION_SCOPE_OUTPUTS["filing-presence"]),
  ];
}

export function finalizationDurableFootprint(
  harness: FinalizationHarness,
): Readonly<{
  intent: unknown;
  checkpoint: unknown;
  outboxes: readonly unknown[];
}> {
  const intent = harness.database.authority.writeIntents.findByPermanentKey(
    "kuali",
    FINALIZATION_IDEMPOTENCY_KEY,
  );
  const checkpoint = harness.database.authority.runCheckpoints.latest(
    FINALIZATION_WORKFLOW_ID,
    FINALIZATION_ITEM_ID,
    FINALIZATION_NODE,
  );
  const outboxes = harness.database.authority.timelineEvents
    .page({})
    .filter(
      (event) =>
        event.payload.kind === "operation-confirmed" &&
        event.payload.facts.writeIntentId === intent?.writeIntentId,
    );
  return { intent, checkpoint, outboxes };
}
