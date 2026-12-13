import { createPersonLookupProvenanceCheckpoint } from "../../../support/helpers/backend/person-lookup-provenance-checkpoint.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import type { RecordedDataBatch } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { createTaskProvenanceCollector } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { SearchPersonOrg, SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { ContractFieldPathSchema } from "../../../../src/models/task/task-contract.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import type { RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import { FactProvenanceSchema, RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { MatchIdentityOutputSchema } from "../../../../src/models/workflows/separations/match-identity.js";
import { SeparationsVerifyIdentityApproval } from "../../../../src/models/workflows/separations/verify-identity-approval.js";
import { buildIdentityEvidencePacket, deriveIdentityEvidenceDigest, noSeparationWritePlan } from "../../../../src/rules/separations/index.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { descriptorRuntimeNodes, defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { personLookupDescriptor, separationsIdentityCheckDescriptor } from "../../../support/helpers/registered-workflows.js";

const NOW = "2026-08-02T18:00:00.000Z";
const EARLIER = "2026-08-02T16:00:00.000Z";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const RUN_ID = "aaaaaaaa-0001-4000-8000-000100000000";
const ITEM_ID = "33333333-3333-4333-8333-333333333333";

const candidate = UcpathCandidateSchema.parse({
  emplId: "10873698",
  name: "Sampleworker, Casefixture",
  department: "Housing Dining Hospitality",
  jobTitle: "Dining Assistant",
  employeeStatus: "active",
  hrStatus: 'Active', startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
  hdh: true,
});

function execution(nodeId: string, taskId: string) {
  return {
    runId: RUN_ID,
    traceId: "pl-180000-aaaa",
    attempt: 1,
    workflowId: "person-lookup",
    nodeId,
    taskId,
  };
}

const person = SearchPersonOrgOutputSchema.parse({
  results: [candidate],
  selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] },
});

const IDENTITY_PACKET = buildIdentityEvidencePacket({
  documentNumber: "4510",
  documentName: "Sampleworker, Casefixture",
  documentEidText: "10873698",
  emplIdSource: "document-eid",
  documentEidConflicts: false,
  jobSummary: {
    pageStateId: "ucpath.workforce-job-summary.detail-ready",
    emplId: candidate.emplId,
    displayedName: "Sampleworker, Casefixture",
    jobRows: [{
      rowIndex: 0,
      emplRecord: "0",
      hrStatus: { state: "present", value: "Active" },
      businessUnit: "SDCMP",
      effectiveDate: { state: "present", value: "07/01/2025" },
      positionNumber: { state: "present", value: "40012345" },
      deptId: { state: "present", value: "000414" },
      department: { state: "present", value: "Housing Dining Hospitality" },
      jobCode: { state: "present", value: "004920" },
      jobTitle: { state: "present", value: "Dining Assistant" },
      expectedJobEndDate: { state: "absent", reason: "the grid rendered this cell empty" },
      fte: { state: "present", value: "0.500000" },
      emplClass: { state: "present", value: "Career" },
    }],
    rowCount: 1,
    renderContext: { entry: "auto-detail", searchResultRows: 0, employmentInstances: "already-complete" },
    observedAt: EARLIER,
  } as never,
  nameSelection: person.selection,
  plan: noSeparationWritePlan("this fixture composes no separation write plan"),
});

const UnconditionalInput = z.strictObject({ name: z.string().min(1) });
const UnconditionalCanonicalInput = defineCanonicalInput(UnconditionalInput, UnconditionalInput, [{ name: "Fixture Person" }]);
const unconditionalGateDescriptor = defineWorkflowDescriptor({
  id: "unconditional-gate-provenance-fixture",
  version: 1,
  contractFingerprint: HASH_A,
  code: "ugp",
  label: "Unconditional gate provenance fixture",
  icon: "ShieldCheck",
  category: "operations",
  canonicalInput: UnconditionalCanonicalInput,
  inputSubject: "name",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: (input) => `name:${input.name}` },
  presentation: { title: (input) => input.name },
  scenarios: ["unconditional-gate-provenance-fixture/happy"],
  flow: flow(UnconditionalInput)
    .gate("approval", {
      dependsOn: [],
      label: "Approval",
      resolvedBy: "operator",
      result: z.strictObject({ approved: z.boolean() }),
    })
    .step("searching", SearchPersonOrg, {
      dependsOn: ["approval"],
      replay: "checkpoint",
      bind: ({ input }) => ({ kind: "by-name" as const, name: input.name, keepNonHdh: true }),
    })
    .build({ schema: SearchPersonOrg.output, dependsOn: ["searching"], derive: ({ outputs }) => outputs.searching }),
});

const IDENTITY_JOBS = {
  disposition: "single-active-job",
  rowCount: 1,
  activeRowCount: 1,
  inactiveRowCount: 0,
  unknownRowCount: 0,
  rows: [{
    rowIndex: 0,
    emplRecord: "0",
    hrStatus: "Active",
    tier: "active",
    department: "Housing Dining Hospitality",
    jobTitle: "Dining Assistant",
    effectiveDate: "07/01/2025",
  }],
  unreadableCells: [],
} as const;

function identityComparisonCheckpoint(): RunCheckpointRecord {
  const value = JsonValueSchema.parse(MatchIdentityOutputSchema.parse({
    packet: IDENTITY_PACKET,
    approvalRequired: IDENTITY_PACKET.emplIdSource === "name-resolved" || IDENTITY_PACKET.emplIdSource === "operator-entered",
    evidenceDigest: deriveIdentityEvidenceDigest(IDENTITY_PACKET),
  }));
  const leaves = (node: unknown, prefix: string): string[] => {
    if (Array.isArray(node) || node === null || typeof node !== "object") return [prefix];
    const entries = Object.entries(node as Record<string, unknown>);
    if (entries.length === 0) return [prefix];
    return entries.flatMap(([key, child]) => leaves(child, prefix.length === 0 ? key : `${prefix}.${key}`));
  };
  return RunCheckpointRecordSchema.parse({
    ...checkpointFrom(
      "comparison",
      MatchIdentityOutputSchema,
      value,
      { provenance: leaves(value, "").map((path) => FactProvenanceSchema.parse({
        path: ContractFieldPathSchema.parse(path),
        source: "derived",
        observedAt: EARLIER,
        originalObservedAt: EARLIER,
      })), writtenAt: EARLIER },
    ),
    workflowId: separationsIdentityCheckDescriptor.id,
    descriptorVersion: separationsIdentityCheckDescriptor.version,
    contractFingerprint: separationsIdentityCheckDescriptor.contractFingerprint,
  });
}

const observedBatches: RecordedDataBatch[] = [];
const recordBatch = (batch: RecordedDataBatch): void => { observedBatches.push(batch); };

const { checkpointFrom } = createPersonLookupProvenanceCheckpoint({
  itemId: ITEM_ID,
  runId: RUN_ID,
  contractFingerprint: personLookupDescriptor.contractFingerprint,
  descriptorVersion: personLookupDescriptor.version,
  implFingerprint: HASH_B,
  now: NOW,
});

describe("task provenance collector", () => {
  it("accepts a gate result as a declared dependency's upstream evidence, and only a declared one", () => {
    const gateNow = "2026-08-02T19:00:00.000Z";
    const identityGate = descriptorRuntimeNodes(separationsIdentityCheckDescriptor).find(node => String(node.id) === "identity-approval");
    assert.ok(identityGate?.kind === "gate");
    const gateResult = {
      runId: RUN_ID,
      gateId: "identity-approval", nodeId: "identity-approval",
      commandId: "cccccccc-0001-4000-8000-000100000000",
      expectedVersion: 3,
      resolvedBy: "local-operator",
      resolvedAt: gateNow,
      checkpointFingerprint: HASH_B,
      result: { schemaHash: deriveSchemaHash(identityGate.result, "output"), value: { decision: "rejected", reason: "n/a", evidenceDigest: HASH_A } },
    };
    const comparison = identityComparisonCheckpoint();
    const gatedExecution = {
      runId: RUN_ID,
      traceId: "si-000001-aaaa",
      attempt: 1,
      workflowId: separationsIdentityCheckDescriptor.id,
      nodeId: "approval",
      taskId: SeparationsVerifyIdentityApproval.id,
    };
    const gated = createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: gatedExecution,
      upstreamEvidence: { checkpoints: [comparison], gateResults: [gateResult] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    });
    const output = {
      documentNumber: "4510",
      approved: {
        authority: "operator-approval",
        emplId: "10873698",
        chosenFrom: "checked",
        evidenceDigest: HASH_A,
        ucpathName: "Sampleworker, Casefixture",
        nameTier: "same",
        approvalShape: "one-click",
      },
      jobs: IDENTITY_JOBS,
    };
    gated.recordData([
      { direction: "read", field: "documentNumber", value: output.documentNumber },
      { direction: "read", field: "approved", value: output.approved },
      { direction: "read", field: "jobs", value: output.jobs },
    ]);
    const result = gated.finalizeRead(output);

    assert.equal(result.provenance.every(({ originalObservedAt }) => originalObservedAt === EARLIER), true);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: gatedExecution,
      upstreamEvidence: { checkpoints: [comparison], gateResults: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /declared dependency identity-approval has no upstream provenance/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: gatedExecution,
      upstreamEvidence: {
        checkpoints: [comparison],
        gateResults: [gateResult, { ...gateResult, gateId: "not-declared" }],
      },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /invalid condition gate not-declared/);
  });

  it("accepts only an inapplicable conditional gate as machine provenance", () => {
    const comparison = identityComparisonCheckpoint();
    const canonicalInput = {
      documentNumber: "4510",
      employeeName: "Sampleworker, Casefixture",
      emplId: candidate.emplId,
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: candidate.emplId },
    };
    const executionIdentity = {
      runId: RUN_ID,
      traceId: "si-000001-aaaa",
      attempt: 1,
      workflowId: separationsIdentityCheckDescriptor.id,
      nodeId: "approval",
      taskId: SeparationsVerifyIdentityApproval.id,
    };
    const machine = createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: executionIdentity,
      canonicalInput,
      upstreamEvidence: { checkpoints: [comparison], skippedGates: ["identity-approval"] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    });
    for (const changed of [
      { ...comparison, output: { ...comparison.output, schemaHash: HASH_A } },
      { ...comparison, descriptorVersion: comparison.descriptorVersion + 1 },
      { ...comparison, contractFingerprint: HASH_A },
      { ...comparison, output: { ...comparison.output, value: { wrong: true } } },
    ]) {
      assert.throws(() => createTaskProvenanceCollector({
        descriptor: separationsIdentityCheckDescriptor, execution: executionIdentity, canonicalInput,
        upstreamEvidence: { checkpoints: [changed], skippedGates: ["identity-approval"] },
        clock: manualClock(new Date(NOW)), onRecord: recordBatch,
      }));
    }
    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor, execution: executionIdentity, canonicalInput,
      upstreamEvidence: { checkpoints: [comparison], skippedTasks: ["identity-approval"] },
      clock: manualClock(new Date(NOW)), onRecord: recordBatch,
    }), /invalid skipped task/);
    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor, execution: executionIdentity, canonicalInput,
      upstreamEvidence: { checkpoints: [comparison], skippedGates: ["identity-approval"], conditionEvidence: { checkpoints: [comparison], gateResults: [], skippedTasks: [], skippedGates: [] } },
      clock: manualClock(new Date(NOW)), onRecord: recordBatch,
    }), /overlapping condition evidence/);
    const output = SeparationsVerifyIdentityApproval.output.parse({
      documentNumber: "4510",
      approved: {
        authority: "machine-verification",
        source: "document-eid",
        emplId: candidate.emplId,
        evidenceDigest: deriveIdentityEvidenceDigest(IDENTITY_PACKET),
        ucpathName: "Sampleworker, Casefixture",
        nameTier: "same",
      },
      jobs: IDENTITY_JOBS,
    });
    machine.recordData([
      { direction: "read", field: "documentNumber", value: output.documentNumber },
      { direction: "read", field: "approved", value: output.approved },
      { direction: "read", field: "jobs", value: output.jobs },
    ]);
    assert.equal(machine.finalizeRead(output).provenance.every(({ source }) => source === "derived"), true);

    const gateResult = {
      runId: RUN_ID,
      gateId: "identity-approval", nodeId: "identity-approval",
      commandId: "cccccccc-0001-4000-8000-000100000000",
      expectedVersion: 3,
      resolvedBy: "local-operator",
      resolvedAt: NOW,
      checkpointFingerprint: HASH_B,
      result: { schemaHash: HASH_A, value: { decision: "approved", eid: candidate.emplId, chosenFrom: "checked", evidenceDigest: HASH_A } },
    };
    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: executionIdentity,
      canonicalInput,
      upstreamEvidence: { checkpoints: [comparison], skippedGates: ["identity-approval"], gateResults: [gateResult] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /duplicate upstream evidence/);

    const namePacket = { ...IDENTITY_PACKET, emplIdSource: "name-resolved" as const };
    const nameValue = JsonValueSchema.parse(MatchIdentityOutputSchema.parse({
      packet: namePacket,
      approvalRequired: namePacket.emplIdSource === "name-resolved" || namePacket.emplIdSource === "operator-entered",
      evidenceDigest: deriveIdentityEvidenceDigest(namePacket),
    }));
    const nameComparison = RunCheckpointRecordSchema.parse({
      ...comparison,
      output: { ...comparison.output, value: nameValue },
    });
    assert.throws(() => createTaskProvenanceCollector({
      descriptor: separationsIdentityCheckDescriptor,
      execution: executionIdentity,
      canonicalInput: {
        ...canonicalInput,
        emplIdSource: "name-resolved",
        documentEid: { state: "absent", reason: "name-only test" },
      },
      upstreamEvidence: { checkpoints: [nameComparison], skippedGates: ["identity-approval"] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /cannot skip required gate/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: unconditionalGateDescriptor,
      execution: {
        ...execution("searching", SearchPersonOrg.id),
        workflowId: unconditionalGateDescriptor.id,
      },
      canonicalInput: { name: "Fixture Person" },
      upstreamEvidence: { checkpoints: [], skippedGates: ["approval"] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /cannot skip unconditional gate/);
  });

});
