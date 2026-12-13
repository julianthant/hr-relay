import { NodeIdSchema, FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createPersonLookupProvenanceCheckpoint } from "../../../support/helpers/backend/person-lookup-provenance-checkpoint.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import type { RecordedDataBatch } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { createTaskProvenanceCollector } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { CrmReadOnboardingRecord, ReadOnboardingRecordOutputSchema } from "../../../../src/models/systems/crm/read-onboarding-record.js";
import { SearchPersonOrg, SearchPersonOrgOutputSchema, UcpathCandidateSchema } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { ContractFieldPathSchema, ProvenancePolicySchema } from "../../../../src/models/task/task-contract.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import type { RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import { FactProvenanceSchema, RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { ReadResolvedIdentity } from "../../../../src/models/workflows/person-lookup/read-resolved-identity.js";
import { resolvePersonLookupIdentity } from "../../../../src/rules/matching/person-lookup.js";
import { CrmSearchOnboardingRecords } from "../../../../src/models/systems/crm/search-onboarding-records.js";
import { PersonLookupInput } from "../../../../src/models/workflows/person-lookup/input.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { FixtureStage, fixtureDescriptor } from "../../../support/fixtures/descriptor-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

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
const person = SearchPersonOrgOutputSchema.parse({
  results: [candidate],
  selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] },
});
const crmRecord = ReadOnboardingRecordOutputSchema.parse({
  state: "found",
  record: {
    recordId: "ONB-40213",
    emplId: candidate.emplId,
    fullName: candidate.name,
    rawStage: "Completed",
  },
});
if (crmRecord.state !== "found") throw new Error("CRM provenance fixture did not parse as found");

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

const observedBatches: RecordedDataBatch[] = [];
const recordBatch = (batch: RecordedDataBatch): void => { observedBatches.push(batch); };

function collector(
  nodeId: string,
  taskId: string,
  checkpoints: readonly RunCheckpointRecord[],
  now = NOW,
) {
  return createTaskProvenanceCollector({
    descriptor: personLookupDescriptor,
    execution: execution(nodeId, taskId),
    canonicalInput: PersonLookupInput.parse({ emplId: candidate.emplId }),
    upstreamEvidence: { checkpoints: [...checkpoints], skippedTasks: nodeId === "searching" ? [] : ["matching"] },
    clock: manualClock(new Date(now)),
    onRecord: recordBatch,
  });
}

const { checkpointFrom } = createPersonLookupProvenanceCheckpoint({
  itemId: ITEM_ID,
  runId: RUN_ID,
  contractFingerprint: personLookupDescriptor.contractFingerprint,
  descriptorVersion: personLookupDescriptor.version,
  implFingerprint: HASH_B,
  now: NOW,
});

function dependencyCheckpoints(): Readonly<{
  search: RunCheckpointRecord;
  crm: RunCheckpointRecord;
  initial: RunCheckpointRecord;
}> {
  const searchCollector = collector("searching", SearchPersonOrg.id, []);
  searchCollector.recordData([
    { direction: "read", field: "results", value: person.results },
    { direction: "read", field: "selection", value: person.selection },
  ]);
  const searchEvidence = searchCollector.finalizeRead(person);
  const search = checkpointFrom("searching", SearchPersonOrg.output, person, { provenance: searchEvidence.provenance });

  const input = PersonLookupInput.parse({ emplId: candidate.emplId });
  const identity = resolvePersonLookupIdentity({ input, person });
  const initialCollector = collector("search-identity", ReadResolvedIdentity.id, [search]);
  initialCollector.recordData(Object.entries(identity).map(([field,value]) => ({ direction: "read" as const, field, value })));
  const initial = checkpointFrom("search-identity", ReadResolvedIdentity.output, identity, { provenance: initialCollector.finalizeRead(identity).provenance });
  const discovery = { state: "checked" as const, records: [{ recordId: "ONB-40213", recordUrl: "https://example.invalid/record", emplId: candidate.emplId, name: candidate.name, department: candidate.department, firstDayOfService: "", dateSigned: "" }] };
  const crmCollector = collector("cross-verify", CrmSearchOnboardingRecords.id, [initial, search], EARLIER);
  crmCollector.recordData(Object.entries(discovery).map(([field,value]) => ({ direction: "read" as const, field, value })));
  const crm = checkpointFrom("cross-verify", CrmSearchOnboardingRecords.output, discovery, { provenance: crmCollector.finalizeRead(discovery).provenance, writtenAt: EARLIER });
  return Object.freeze({ search, crm, initial });
}

describe("task provenance collector", () => {
  it("hands each recordData CALL to the sink at record time, under ONE shared instant", () => {
    observedBatches.length = 0;
    const baseClock = manualClock(new Date(NOW));
    let clockReads = 0;
    const advancingClock: Clock = Object.freeze({
      ...baseClock,
      now(): Date {
        const instant = baseClock.now();
        clockReads += 1;
        baseClock.advanceWall(1_000);
        return instant;
      },
    });
    const provenance = createTaskProvenanceCollector({
      descriptor: personLookupDescriptor,
      execution: execution("searching", SearchPersonOrg.id),
      upstreamEvidence: { checkpoints: [] },
      clock: advancingClock,
      onRecord: recordBatch,
    });
    provenance.recordData([
      { direction: "read", field: "results", value: person.results },
      { direction: "read", field: "selection", value: person.selection },
    ]);
    assert.equal(observedBatches.length, 1);
    assert.equal(observedBatches[0]?.points.length, 2);
    assert.equal(clockReads, 1);
    assert.deepEqual([...new Set(observedBatches[0]?.points.map((point) => point.recordedAt))],
      [NOW]);
    assert.equal(observedBatches[0]?.recordedAt, NOW);

    assert.equal(observedBatches.length, 1);
    provenance.finalizeRead(person);
    assert.equal(observedBatches.length, 1);
    assert.equal(clockReads, 1);
  });

  it("calls the sink once per CALL, not once per task", () => {
    observedBatches.length = 0;
    const provenance = collector("searching", SearchPersonOrg.id, []);
    provenance.recordData({ direction: "read", field: "results", value: person.results });
    provenance.recordData({ direction: "read", field: "selection", value: person.selection });
    assert.deepEqual(observedBatches.map((batch) => batch.points.map((point) => point.field)),
      [["results"], ["selection"]]);
  });

  it("authenticates the descriptor node and covers nested/array live output", () => {
    const provenance = collector("searching", SearchPersonOrg.id, []);
    provenance.recordData([
      { direction: "read", field: "results", value: person.results },
      { direction: "read", field: "selection", value: person.selection },
    ]);
    const result = provenance.finalizeRead(person);
    assert.equal(result.provenance.some(({ path }) => path === "results"), true);
    assert.equal(result.provenance.some(({ path }) => path === "selection.selected.emplId"), true);
    assert.equal(result.provenance.some(({ path }) => path === "selection.candidateEids"), true);
    assert.equal(result.provenance.every(({ source }) => source === "live"), true);
    assert.equal(result.provenance.every(({ originalObservedAt }) => originalObservedAt === NOW), true);
    assert.deepEqual(result.points[0]?.execution, execution("searching", SearchPersonOrg.id));
  });

  it("refuses missing, duplicate, wrong-direction, contradictory, and extra points", () => {
    const contradictory = collector("searching", SearchPersonOrg.id, []);
    contradictory.recordData({ direction: "read", field: "results", value: [] });
    assert.throws(
      () => contradictory.recordData({ direction: "read", field: "results", value: [] }),
      /recorded field results twice/,
    );
    assert.throws(() => contradictory.finalizeRead(person), /contradicts its parsed output/);

    const missing = collector("searching", SearchPersonOrg.id, []);
    missing.recordData({ direction: "read", field: "results", value: person.results });
    assert.throws(() => missing.finalizeRead(person), /no recorded provenance for output field selection\.status/);

    const extra = collector("searching", SearchPersonOrg.id, []);
    extra.recordData([
      { direction: "read", field: "results", value: person.results },
      { direction: "read", field: "selection", value: person.selection },
      { direction: "read", field: "secret", value: "must-not-be-retained" },
    ]);
    assert.throws(() => extra.finalizeRead(person), /provenance path secret does not exist in the output/);

    const wrongDirection = collector("searching", SearchPersonOrg.id, []);
    wrongDirection.recordData([
      { direction: "write", field: "results", value: person.results },
      { direction: "read", field: "selection", value: person.selection },
    ]);
    assert.throws(() => wrongDirection.finalizeRead(person), /covered by a write point/);
  });

  it("derives dependency authority from resolved identity and retains the oldest complete union", () => {
    const dependencies = dependencyCheckpoints();
    const provenance = collector(
      "crm-identity",
      ReadResolvedIdentity.id,
      [dependencies.search, dependencies.initial, dependencies.crm],
    );
    const output = resolvePersonLookupIdentity({ input: PersonLookupInput.parse({ emplId: candidate.emplId }), person, crm: CrmSearchOnboardingRecords.output.parse(dependencies.crm.output.value) });
    provenance.recordData(Object.entries(output).map(([field,value]) => ({ direction: "read" as const, field, value })));
    const result = provenance.finalizeRead(output);
    assert.equal(result.provenance.every(({ source }) => source === "derived"), true);
    assert.equal(result.provenance.every(({ originalObservedAt }) => originalObservedAt === EARLIER), true);

    assert.throws(() => collector(
      "crm-identity",
      ReadResolvedIdentity.id,
      [dependencies.search, dependencies.initial],
    ), /declared dependency cross-verify has no upstream provenance/);

    assert.throws(() => collector(
      "searching",
      SearchPersonOrg.id,
      [dependencies.crm],
    ), /received undeclared upstream checkpoint cross-verify/);
  });

  it("rejects forged descriptors, workflow ids, task identities, and non-task roles", () => {
    const copiedDescriptor = { ...personLookupDescriptor };
    assert.throws(() => createTaskProvenanceCollector({
      descriptor: copiedDescriptor,
      execution: execution("searching", SearchPersonOrg.id),
      upstreamEvidence: { checkpoints: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /exact object returned by defineWorkflowDescriptor/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: personLookupDescriptor,
      execution: { ...execution("searching", SearchPersonOrg.id), workflowId: "fixture-graph" },
      upstreamEvidence: { checkpoints: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /execution workflow fixture-graph does not match descriptor person-lookup/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: personLookupDescriptor,
      execution: execution("searching", CrmReadOnboardingRecord.id),
      upstreamEvidence: { checkpoints: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /node searching uses task ucpath\/search-person-org, not crm\/read-onboarding-record/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: personLookupDescriptor,
      execution: execution("missing-node", SearchPersonOrg.id),
      upstreamEvidence: { checkpoints: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /has no execution node missing-node/);

    assert.throws(() => createTaskProvenanceCollector({
      descriptor: fixtureDescriptor,
      execution: {
        runId: RUN_ID,
        traceId: "fx-180000-aaaa",
        attempt: 1,
        workflowId: "fixture-graph",
        nodeId: "submit",
        taskId: FixtureStage.id,
      },
      upstreamEvidence: { checkpoints: [] },
      clock: manualClock(new Date(NOW)),
      onRecord: recordBatch,
    }), /transaction prepare\/commit roles require a role-specific non-read collector/);
  });

  it("rejects duplicate policies, overlapping points, and pre-finalization point exposure", () => {
    assert.throws(() => ProvenancePolicySchema.parse({
      default: "live",
      byField: [{ path: "state", source: "live" }, { path: "state", source: "live" }],
    }), /duplicate provenance rule for state/);
    assert.throws(() => ProvenancePolicySchema.parse({
      default: "live",
      byField: [{ path: "state", source: "live" }, { path: "state", source: "derived" }],
    }), /conflicting provenance rules for state/);

    const ancestorFirst = collector("searching", SearchPersonOrg.id, []);
    assert.equal(Object.hasOwn(ancestorFirst, "recordedPoints"), false);
    ancestorFirst.recordData({ direction: "read", field: "selection", value: person.selection });
    assert.throws(
      () => ancestorFirst.recordData({ direction: "read", field: "selection.status", value: "resolved" }),
      /recorded overlapping fields selection and selection\.status/,
    );

    const descendantFirst = collector("searching", SearchPersonOrg.id, []);
    descendantFirst.recordData({ direction: "read", field: "selection.status", value: "resolved" });
    assert.throws(
      () => descendantFirst.recordData({ direction: "read", field: "selection", value: person.selection }),
      /recorded overlapping fields selection\.status and selection/,
    );
  });

  it("rejects incomplete or malformed authority checkpoint fact sets", () => {
    const dependencies = dependencyCheckpoints();
    const incompleteSearch = RunCheckpointRecordSchema.parse({
      ...dependencies.search,
      provenance: dependencies.search.provenance.slice(0, -1),
    });
    assert.throws(() => collector(
      "crm-identity",
      ReadResolvedIdentity.id,
      [incompleteSearch, dependencies.initial, dependencies.crm],
    ), /upstream checkpoint searching has no provenance for output field/);

    const extraFact = FactProvenanceSchema.parse({
      path: ContractFieldPathSchema.parse("unrelated"),
      source: "live",
      observedAt: NOW,
      originalObservedAt: NOW,
    });
    const extraSearch = RunCheckpointRecordSchema.parse({
      ...dependencies.search,
      provenance: [...dependencies.search.provenance, extraFact],
    });
    assert.throws(() => collector(
      "crm-identity",
      ReadResolvedIdentity.id,
      [extraSearch, dependencies.initial, dependencies.crm],
    ), /upstream checkpoint searching has provenance for undeclared output field unrelated/);
  });
});

describe("transitive skipped condition evidence", () => {
  const schema = z.strictObject({ emplId: z.string() });
  const canonical = defineCanonicalInput(schema, schema, [{ emplId: candidate.emplId }]);
  const descriptor = defineWorkflowDescriptor({
    id: "transitive-condition-evidence", version: 1, code: "tc", contractFingerprint: HASH_A,
    label: "Transitive condition evidence", icon: "Search", category: "search", canonicalInput: canonical,
    surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
    inputSubject: "eid", surfaces: {}, details: [], identity: { matchKey: input => `eid:${input.emplId}` }, presentation: { title: input => input.emplId },
    scenarios: ["transitive-condition-evidence/happy"],
    flow: flow(schema)
      .step("source", SearchPersonOrg, { dependsOn: [], replay: "checkpoint", bind: () => ({ kind: "by-eid" as const, emplId: candidate.emplId }) })
      .step("skipped", SearchPersonOrg, { dependsOn: ["source"], replay: "checkpoint", when: { kind: "is-absent", of: { from: "node", nodeId: "source", path: "selection.selected" } }, bind: () => ({ kind: "by-eid" as const, emplId: candidate.emplId }) })
      .step("consumer", SearchPersonOrg, { dependsOn: ["skipped"], replay: "checkpoint", bind: () => ({ kind: "by-eid" as const, emplId: candidate.emplId }) })
      .build({ schema: SearchPersonOrg.output, dependsOn: ["consumer"], derive: ({ outputs }) => outputs.consumer }),
  });
  const source = RunCheckpointRecordSchema.parse({ ...dependencyCheckpoints().search, workflowId: descriptor.id, nodeId: "source", descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint });
  const make = (conditionEvidence: { checkpoints: readonly RunCheckpointRecord[]; skippedTasks?: readonly string[] } = { checkpoints: [source] }) => createTaskProvenanceCollector({ descriptor,
    execution: { ...execution("consumer", SearchPersonOrg.id), workflowId: descriptor.id }, canonicalInput: { emplId: candidate.emplId },
    upstreamEvidence: { checkpoints: [], skippedTasks: ["skipped"], conditionEvidence: { checkpoints: [...conditionEvidence.checkpoints], gateResults: [], skippedTasks: [...conditionEvidence.skippedTasks ?? []], skippedGates: [] } },
    clock: manualClock(new Date(NOW)), onRecord: recordBatch });
  it("authenticates the exact transitive source without contributing it as a direct dependency", () => {
    const collector = make();
    collector.recordData([{ direction: "read", field: "results", value: person.results }, { direction: "read", field: "selection", value: person.selection }]);
    assert.ok(collector.finalizeRead(person).provenance.every(row => row.source === "live" && row.originalObservedAt === NOW));
  });
  it("refuses missing, duplicate, unknown, corrupt, and true-skip sources", () => {
    const absent = SearchPersonOrg.output.parse({ results: [], selection: { status: "not-found", selected: null, candidateEids: [], searchName: candidate.name } });
    for (const checkpoints of [[], [source,source], [{ ...source, nodeId: NodeIdSchema.parse("unknown") }],
      [{ ...source, output: { ...source.output, schemaHash: FingerprintSchema.parse(HASH_A) } }],
      [{ ...source, output: { ...source.output, value: absent } }]]) assert.throws(() => make({ checkpoints }));
  });
});
