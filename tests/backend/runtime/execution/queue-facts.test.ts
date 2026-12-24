import { describe, expect, it } from "vitest";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-bindings.js";
import { createQueueFactRecorder } from "../../../../src/backend/runtime/execution/queue-facts.js";
import { RunStateFactSchema, type RunStepFact } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { keepsEvidenceLeaf } from "../../../../src/models/trust/evidence-classification.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { queueSourcesOf } from "../../../../src/models/workflow/presentation-projections.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { instantOffsetOf, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const HASH = "a".repeat(64);
const FINISHED = RunStateFactSchema.parse({ kind: "step-finished", attempt: 1, execution: "trace/node#1.1",
  at: instantOffsetOf(0), outcome: "done", notRunReason: null }) as RunStepFact;

function checkpoint(nodeId: string, value: object, asserted = false) {
  return RunCheckpointRecordSchema.parse({ workflowId: "person-lookup", itemId: uuidOf(5001), nodeId, attempt: 1, claimGeneration: 1, runId: uuidOf(1),
    output: { schemaHash: HASH, value }, descriptorVersion: 1, contractFingerprint: HASH, implFingerprint: HASH, provenance: [], writtenAt: instantOffsetOf(0),
    ...(asserted ? { assertion: { step: "searching", assertedAt: instantOffsetOf(0) } } : {}) });
}

function recorder(protectedInput = false) {
  const base = runRecordOf({ seed: 1, descriptor: personLookupDescriptor });
  const protectedBindings = protectedInput
    ? [{ kind: "test-data-local" as const, inputPath: "emplId" as const, name: "personLookupCanaryEid" as const, sourceId: uuidOf(99) }] : [];
  const initial = { ...base, input: { ...base.input, parsed: { ...base.input.parsed, protectedBindings } } };
  return createQueueFactRecorder({ descriptor: personLookupDescriptor, initial, nodes: descriptorRuntimeNodes(personLookupDescriptor),
    afterCommit: publish => publish() });
}

function recorded(records: readonly ReturnType<typeof checkpoint>[], protectedInput = false) {
  const facts = recorder(protectedInput);
  facts.bindQueueRecords(new Map(records.map(record => [String(record.nodeId), record])));
  const fact = facts.withQueueFacts(FINISHED);
  RunStateFactSchema.parse(fact);
  return fact.kind === "step-finished" ? fact.queueFacts : undefined;
}

const found = checkpoint("search-identity", { selected: { emplId: "10000001" } });
const details = { eid: "10000001", hrStatus: "Active", department: "Dining" };

describe("Queue facts on a finished step", () => {
  it.each([
    ["the identity a step proved", [found], [{ key: "detail-eid", value: "10000001" }]],
    ["every fact the last step proved", [found, checkpoint("active-status", { details })],
      [{ key: "detail-eid", value: "10000001" }, { key: "hr-status", value: "Active" }, { key: "department", value: "Dining" }]],
    ["no identity after a later step withdrew it", [found, checkpoint("active-status", { details: { eid: null, hrStatus: null, department: null } })], undefined],
    ["nothing for a malformed ID", [checkpoint("search-identity", { selected: { emplId: "not-an-id" } })], undefined],
    ["the other facts beside an oversized value", [checkpoint("active-status", { details: { ...details, department: "D".repeat(201) } })],
      [{ key: "detail-eid", value: "10000001" }, { key: "hr-status", value: "Active" }]],
    ["nothing for a structured or blank value", [checkpoint("active-status", { details: { eid: {}, hrStatus: " ", department: [] } })], undefined],
    ["nothing typed by the operator", [checkpoint("search-identity", { selected: { emplId: "10000001" } }, true)], undefined],
  ])("stores %s", (_name, records, expected) => {
    expect(recorded(records)).toEqual(expected);
  });

  it("stores nothing for a protected test subject", () => {
    expect(recorded([found], true)).toBeUndefined();
  });

  it("stores the set once and includes the record being finished", () => {
    const facts = recorder();
    let first: RunStepFact | undefined;
    facts.finishWithRecord(found, () => { first = facts.withQueueFacts(FINISHED); });
    expect(first).toMatchObject({ queueFacts: [{ key: "detail-eid", value: "10000001" }] });
    facts.bindQueueRecords(new Map([[String(found.nodeId), found]]));
    expect(facts.withQueueFacts(FINISHED)).toBe(FINISHED);
  });
});

it("declares only task outputs the evidence rules keep", () => {
  const faults = READABLE_WORKFLOW_MODULES.flatMap(({ descriptor }) => {
    const nodes = descriptorRuntimeNodes(descriptor);
    return descriptor.details.flatMap(detail => queueSourcesOf(detail).flatMap(({ nodeId, fieldPath }) => {
      const node = nodes.find(candidate => String(candidate.id) === String(nodeId));
      return node?.kind === "task" && keepsEvidenceLeaf(String(node.uses.id), fieldPath) ? [] : [`${descriptor.id}: ${nodeId}.${fieldPath}`];
    }));
  });
  expect(faults).toEqual([]);
});
