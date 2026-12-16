import assert from "node:assert/strict";
import { it } from "vitest";
import { dataOriginViewsOf } from "../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { assistantWorkflowRunMode } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { redactObservedDataPoints } from "../../../src/backend/logs/observed-data.js";
import { createTaskProvenanceCollector } from "../../../src/backend/runs/provenance/task-provenance.js";
import { projectObservedOperatorFields } from "../../../src/backend/runs/queries/run-logs.js";
import { createDeterministicUcpathContactPage } from "../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { searchPersonOrgWithPagePort } from "../../../src/backend/systems/ucpath/driver/person-org-operation.js";
import { searchPersonOrgAssignmentsTask, searchPersonOrgTask } from "../../../src/backend/systems/ucpath/tasks/search-person-org.js";
import { readExactTransactionTask } from "../../../src/backend/systems/ucpath/tasks/read-exact-transaction.js";
import { readContactsWithOtherPhonesTask } from "../../../src/backend/systems/ucpath/tasks/read-contacts-with-other-phones.js";
import { observationLeafPaths, resolveObservationOrigin } from "../../../src/models/events/data-observation-origin.js";
import { SpanEventWireSchema } from "../../../src/models/events/span-wire.js";
import { UcpathReadExactTransaction } from "../../../src/models/systems/ucpath/read-exact-transaction.js";
import { UcpathReadContactsWithOtherPhones } from "../../../src/models/systems/ucpath/read-contacts-with-other-phones.js";
import { SearchPersonOrg, SearchPersonOrgAssignments, SearchPersonOrgOutputSchema } from "../../../src/models/systems/ucpath/search-person-org.js";
import { UcpathContactPageSnapshotSchema } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { parseInputRunText, toRawSubmission } from "../../../src/models/workflow/ingress.js";
import { evaluateNodeCondition } from "../../../src/models/workflow/node-condition.js";
import { UcpathCheckEmergencyContactsInput, UcpathCheckTransactionInput } from "../../../src/models/workflows/ucpath-check/input.js";
import { UcpathCheckInput } from "../../../src/models/workflows/ucpath-check/read-job-row.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { descriptorRuntimeNodes, workflowProjections } from "../../../src/workflow-kit/workflow.js";
import { readUcpathCheckJobRowTask } from "../../../src/workflows/ucpath-check/tasks/read-job-row.js";
import { ucpathCheckWorkflow } from "../../../src/workflows/ucpath-check/workflow.js";
import emergencyContactFixture from "../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";

it("starts a job-row check from an employee ID using Person Lookup's read-only UCPath search", () => {
  const { descriptor } = workflowModuleOf("ucpath-check");
  assert.equal(assistantWorkflowRunMode(descriptor), "live-read");
  assert.equal(descriptor.surfaces.inputRun?.assistantOnly, true);
  const parser = descriptor.surfaces.inputRun?.parser;
  assert.ok(parser);
  const [entry, ...rest] = parseInputRunText(parser, "10000001");
  assert.ok(entry);
  assert.deepEqual(rest, []);
  assert.deepEqual(toRawSubmission(entry), { emplId: "10000001", checkKind: "job-row" });
  assert.throws(() => parseInputRunText(parser, "Example, Person"));

  const read = descriptorRuntimeNodes(descriptor).find(node => node.kind === "task" && node.uses.id === SearchPersonOrgAssignments.id);
  assert.ok(read?.kind === "task");
  assert.ok(workflowProjections(descriptor).contracts.every(contract => contract.effect === "read"));
  assert.deepEqual(read.bind({ input: toRawSubmission(entry), outputs: {} }), { kind: "by-eid", emplId: "10000001" });
});

it("ucpath-check/job-row — classifies the recorded job status and termination date and projects them into Logs", async () => {
  const module = workflowModuleOf("ucpath-check");
  const { descriptor } = module;
  const at = "2026-11-28T16:00:00.000Z";
  const clock = manualClock(new Date(at));
  const canonicalInput = UcpathCheckInput.parse({ emplId: "10000001", checkKind: "job-row" });
  const execution = { workflowId: descriptor.id, runId: "22222222-2222-4222-8222-222222222222", attempt: 1, traceId: "uc-080000-2222" };
  const searchExecution = { ...execution, nodeId: "search-person", taskId: SearchPersonOrgAssignments.id };
  const searchSpan = "uc-080000-2222/search-person#1.1";
  const searchCollector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution: searchExecution,
    observationSpanPath: searchSpan, upstreamEvidence: { checkpoints: [] }, clock, onRecord() {} });
  const [exampleCandidate] = SearchPersonOrgAssignments.example.results;
  assert.ok(exampleCandidate);
  const candidate = { ...exampleCandidate, emplId: canonicalInput.emplId, employeeStatus: "terminated", hrStatus: "Terminated",
    terminationDate: "09/01/2026", terminationReason: "Fixture reason" };
  const source = SearchPersonOrgOutputSchema.parse({ results: [candidate],
    selection: { status: "resolved", selected: candidate, candidateEids: [canonicalInput.emplId] } });
  const context = { signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
    fail(_code: string, message: string): never { throw new Error(message); } };
  const search = SearchPersonOrgAssignments.output.parse(await searchPersonOrgAssignmentsTask.impl.run({
    input: { kind: "by-eid", emplId: canonicalInput.emplId },
    ctx: { ...context, recordData: searchCollector.recordData, captureScreenshot: async () => {},
      driver: createDeterministicUcpathPersonOrgDriver(source) },
  }));
  const searchEvidence = searchCollector.finalizeRead(search);
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: execution.workflowId, runId: execution.runId, attempt: execution.attempt, nodeId: searchExecution.nodeId,
    itemId: "33333333-3333-4333-8333-333333333333", claimGeneration: 1,
    output: { schemaHash: deriveSchemaHash(SearchPersonOrgAssignments.output, "output"), value: search }, descriptorVersion: descriptor.version,
    contractFingerprint: descriptor.contractFingerprint, implFingerprint: "a".repeat(64), provenance: searchEvidence.provenance, writtenAt: at,
    observationOrigins: searchEvidence.points.flatMap(point => observationLeafPaths(point.value).map(path => ({
      path: [point.field, ...path], origin: resolveObservationOrigin({ ...searchExecution, spanPath: searchSpan }, point, path),
    }))),
  });
  const rowExecution = { ...execution, nodeId: "job-row", taskId: readUcpathCheckJobRowTask.contract.id };
  const rowSpan = "uc-080000-2222/job-row#1.1";
  const rowCollector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution: rowExecution,
    observationSpanPath: rowSpan, upstreamEvidence: { checkpoints: [checkpoint] }, clock, onRecord() {} });
  const row = await readUcpathCheckJobRowTask.impl.run({ input: { emplId: canonicalInput.emplId, search },
    ctx: { ...context, recordData: rowCollector.recordData } });
  const rowEvidence = rowCollector.finalizeRead(row);
  const event = SpanEventWireSchema.parse({
    t: "data.observed", ts: at, observedAt: at, pid: 1, workflow: descriptor.id,
    runId: execution.runId, attempt: execution.attempt, traceId: execution.traceId, spanPath: rowSpan,
    nodeId: rowExecution.nodeId, taskId: rowExecution.taskId, points: redactObservedDataPoints(rowExecution.taskId, rowEvidence.points),
  });
  assert.equal(event.t, "data.observed");
  const origin = dataOriginViewsOf(module).find(candidate => candidate.nodeId === event.nodeId && candidate.taskId === event.taskId);
  assert.ok(origin);
  assert.deepEqual(projectObservedOperatorFields(event, origin.operatorFields).map(field => [field.label, field.value]),
    [["Lookup result", "Found"], ["Job status", "Terminated"], ["Termination date", "09/01/2026"]]);
});

it("ends with multiple matches when one Person Org detail contains two assignments for the requested EID", async () => {
  const { emplId } = UcpathCheckInput.parse({ emplId: "10000001", checkKind: "job-row" });
  const driver = {
    ...createDeterministicUcpathPersonOrgDriver(),
    searchPersonOrg: (input: Parameters<typeof searchPersonOrgWithPagePort>[2], retainAssignments?: true) =>
      searchPersonOrgWithPagePort(() => undefined, {
        async search() {
          return { kind: "detail", detail: {
            observedEid: emplId, displayedName: "Example, Person", employmentInstances: "expanded",
            instances: [{
              cells: [
                ["0", "08/01/2026", "Active", "SDCMP", "40000000", "000412", "Housing", "004921", "Dining Assistant", "", "0.50", "Student"],
                ["1", "08/01/2026", "Inactive", "SDCMP", "40000001", "000413", "Housing", "004922", "Office Assistant", "", "0.50", "Student"],
              ],
              dates: { startDate: "", terminationDate: "", terminationReason: "" },
            }],
          } };
        },
        async drill() { throw new Error("direct detail expected"); },
        async returnToResults() { throw new Error("direct detail expected"); },
      }, input, retainAssignments),
  };
  const ctx = {
    signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} }, recordData() {},
    fail(_code: string, message: string): never { throw new Error(message); },
  };
  const search = SearchPersonOrgAssignments.output.parse(await searchPersonOrgAssignmentsTask.impl.run({
    input: { kind: "by-eid", emplId }, ctx: { ...ctx, driver, captureScreenshot: async () => {} },
  }));
  assert.deepEqual(await readUcpathCheckJobRowTask.impl.run({ input: { emplId, search }, ctx }), { state: "multiple-matches" });
});

it("ucpath-check/emergency-contacts — shows persisted contacts and their additional phone numbers in Logs", async () => {
  const module = workflowModuleOf("ucpath-check");
  const { descriptor } = module;
  const input = { checkKind: "emergency-contacts", emplId: "10000001" };
  const parser = descriptor.surfaces.inputRun?.parser;
  assert.ok(parser);

  assert.deepEqual(descriptor.input.parse(input), input);
  assert.deepEqual(descriptor.canonicalInput.parse(input), input);
  assert.deepEqual(parseInputRunText(parser, "10000001 emergency-contacts").map(toRawSubmission), [input]);
  assert.throws(() => parseInputRunText(parser, "invalid emergency-contacts"));
  assert.equal(descriptor.input.safeParse({ ...input, emplId: "invalid" }).success, false);
  assert.equal(assistantWorkflowRunMode(descriptor), "live-read");
  assert.ok(descriptorRuntimeNodes(descriptor).every(node => node.kind !== "transaction"));
  assert.ok(workflowProjections(descriptor).contracts.every(contract => contract.effect === "read"));

  const canonicalInput = UcpathCheckEmergencyContactsInput.parse(input);
  const search = descriptorRuntimeNodes(descriptor).find(node => node.kind === "task" && node.uses === SearchPersonOrg);
  const read = descriptorRuntimeNodes(descriptor).find(node => node.kind === "task" && node.uses === UcpathReadContactsWithOtherPhones);
  assert.ok(search?.kind === "task" && search.when && read?.kind === "task" && read.when);
  assert.equal(evaluateNodeCondition(search.when, { input, outputs: {} }), true);
  assert.deepEqual(search.bind({ input, outputs: {} }), { kind: "by-eid", emplId: input.emplId });
  assert.equal(evaluateNodeCondition(search.when, { input: { ...input, checkKind: "job-row" }, outputs: {} }), false);
  assert.equal(evaluateNodeCondition(read.when, { input, outputs: {} }), false);

  const fixture = UcpathContactPageSnapshotSchema.parse(emergencyContactFixture.page);
  const [existing, blank] = fixture.rows;
  assert.ok(existing && blank);
  const [exampleCandidate] = SearchPersonOrg.example.results;
  assert.ok(exampleCandidate);
  const candidate = { ...exampleCandidate, emplId: canonicalInput.emplId, name: fixture.displayedName };
  const searchFixture = SearchPersonOrg.output.parse({ results: [candidate],
    selection: { status: "resolved", selected: candidate, candidateEids: [candidate.emplId] } });
  const at = fixture.observedAt;
  const execution = { workflowId: descriptor.id, runId: "22222222-2222-4222-8222-222222222222",
    attempt: 1, traceId: "uc-080000-2222" };
  const searchExecution = { ...execution, nodeId: search.id, taskId: search.uses.id };
  const searchSpan = `${execution.traceId}/${search.id}#1.1`;
  const searchCollector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution: searchExecution,
    observationSpanPath: searchSpan, upstreamEvidence: { checkpoints: [] }, clock: manualClock(new Date(at)), onRecord() {} });
  const searchResult = SearchPersonOrg.output.parse(await searchPersonOrgTask.impl.run({
    input: SearchPersonOrg.input.parse(search.bind({ input, outputs: {} })), ctx: {
      signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
      driver: createDeterministicUcpathPersonOrgDriver(searchFixture), recordData: searchCollector.recordData,
      captureScreenshot: async () => {}, fail(_code: string, message: string): never { throw new Error(message); },
    },
  }));
  const searchOutputs = { [search.id]: searchResult };
  assert.equal(evaluateNodeCondition(read.when, { input, outputs: searchOutputs }), true);
  const bound = UcpathReadContactsWithOtherPhones.input.parse(read.bind({ input, outputs: searchOutputs }));
  assert.deepEqual(bound, { emplId: input.emplId, expectedName: fixture.displayedName });
  assert.throws(() => read.bind({ input: { ...input, emplId: "10000002" }, outputs: searchOutputs }), /requested employee ID/u);
  const missing = { [search.id]: SearchPersonOrg.output.parse({ results: [],
    selection: { status: "not-found", selected: null, candidateEids: [], searchName: input.emplId } }) };
  assert.equal(evaluateNodeCondition(read.when, { input, outputs: missing }), false);
  const derive = (outputs: Readonly<Record<string, unknown>>) => ucpathCheckWorkflow.result.derive({ input: canonicalInput, outputs });
  assert.deepEqual(derive(missing), { state: "not-found" });

  const searchEvidence = searchCollector.finalizeRead(searchResult);
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: execution.workflowId, runId: execution.runId, attempt: execution.attempt,
    nodeId: search.id, itemId: "33333333-3333-4333-8333-333333333333", claimGeneration: 1,
    output: { schemaHash: deriveSchemaHash(SearchPersonOrg.output, "output"), value: searchResult },
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: "a".repeat(64), writtenAt: at,
    provenance: searchEvidence.provenance,
    observationOrigins: searchEvidence.points.flatMap(point => observationLeafPaths(point.value).map(path => ({
      path: [point.field, ...path], origin: resolveObservationOrigin({ ...searchExecution, spanPath: searchSpan }, point, path),
    }))),
  });
  const first = { name: "Taylor Sample", relationship: "Friend", phone: { type: "Primary", number: "2025550199" },
    otherPhones: [], address: { kind: "unspecified" } };
  const second = { name: "Morgan Example", relationship: "Parent", phone: { type: "Primary", number: "2025550100" },
    otherPhones: [{ type: "Mobile", number: "202-555-0110", extension: null },
      { type: "Work", number: "+44 20 7946 0958", extension: "12" }],
    address: { kind: "explicit", fields: emergencyContactFixture.savedRow.address } };
  const spanPath = `${execution.traceId}/${read.id}#1.1`;
  const readExecution = { ...execution, nodeId: read.id, taskId: read.uses.id };
  const origin = dataOriginViewsOf(module).find(view => view.nodeId === read.id && view.taskId === read.uses.id);
  assert.ok(origin);
  for (const [rows, otherPhones, expected, expectedLogs] of [
    [[{ ...blank, rowIndex: 0 }], [], { state: "no-contacts" }, []],
    [[existing, blank], [first.otherPhones], { state: "contacts-on-file", contacts: [first] },
      [["Contact name", "Taylor Sample"], ["Relationship", "Friend"], ["Primary phone", "2025550199"]]],
    [[existing, emergencyContactFixture.savedRow], [first.otherPhones, second.otherPhones],
      { state: "contacts-on-file", contacts: [first, second] },
      [["Contact name", "Taylor Sample"], ["Relationship", "Friend"], ["Primary phone", "2025550199"],
        ["Contact name", "Morgan Example"], ["Relationship", "Parent"], ["Primary phone", "2025550100"],
        ["Address line 1", "123 Example Street"], ["Address line 2", "Unit 4"], ["City", "Example City"],
        ["State", "CA"], ["Postal code", "90001"], ["Country", "USA"],
        ["Other phone type", "Mobile"], ["Other phone number", "202-555-0110"],
        ["Other phone type", "Work"], ["Other phone number", "+44 20 7946 0958"], ["Other phone extension", "12"]]],
  ] as const) {
    const expanded = UcpathContactPageSnapshotSchema.parse({ ...fixture, rows, totalRows: rows.length });
    const paged = rows.length === 2 && rows[1].name !== "";
    const page = createDeterministicUcpathContactPage({ expanded,
      initial: paged ? { ...expanded, view: "paged", rows: expanded.rows.slice(0, 1) } : expanded });
    const collector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution: readExecution, observationSpanPath: spanPath,
      upstreamEvidence: { checkpoints: [checkpoint] }, clock: manualClock(new Date(at)), onRecord() {} });
    const driver = createDeterministicUcpathPersonOrgDriver(searchResult, undefined, page);
    const value = await readContactsWithOtherPhonesTask.impl.run({ input: bound, ctx: {
      signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
      driver: { ...driver, async readContactsWithOtherPhones(subject) {
        const contacts = await driver.readEmergencyContacts(subject);
        return UcpathReadContactsWithOtherPhones.output.shape.contacts.parse({
          ...contacts,
          rows: contacts.rows.map(row => row.kind === "blank" ? row : {
            ...row, effect: { ...row.effect, otherPhones: otherPhones[row.rowIndex] },
          }),
        });
      } }, recordData: collector.recordData,
      captureScreenshot: async () => {}, fail(_code: string, message: string): never { throw new Error(message); },
    } });
    assert.deepEqual(page.actions, paged ? ["snapshot", "view-all", "snapshot"] : ["snapshot"]);
    assert.deepEqual(derive({ ...searchOutputs, [read.id]: value }), expected);
    const event = SpanEventWireSchema.parse({ t: "data.observed", ts: at, observedAt: at, pid: 1,
      workflow: descriptor.id, runId: execution.runId, attempt: execution.attempt, traceId: execution.traceId,
      nodeId: readExecution.nodeId, taskId: readExecution.taskId, spanPath,
      points: redactObservedDataPoints(readExecution.taskId, collector.finalizeRead(value).points) });
    assert.equal(event.t, "data.observed");
    assert.deepEqual(projectObservedOperatorFields(event, origin.operatorFields).map(({ label, value }) => [label, value]), expectedLogs);
  }
});

it.each([
  ["denied", "Denied", "Denied"],
  ["not-saved", "Error", "Not saved"],
  ["not-saved", "Pushed Back", "Not saved"],
] as const)("ucpath-check/transaction — projects %s (%s) to Logs and the run outcome", async (state, status, label) => {
  const module = workflowModuleOf("ucpath-check");
  const { descriptor } = module;
  const input = { checkKind: "transaction", emplId: "10000001", transactionNumber: "T1234567" };
  const parser = descriptor.surfaces.inputRun?.parser;
  assert.ok(parser);

  assert.deepEqual(descriptor.input.parse(input), input);
  assert.deepEqual(descriptor.canonicalInput.parse(input), input);
  assert.deepEqual(parseInputRunText(parser, "10000001 T1234567").map(toRawSubmission), [input]);
  assert.deepEqual(parseInputRunText(parser, "10000001").map(toRawSubmission), [{ checkKind: "job-row", emplId: "10000001" }]);
  for (const transactionNumber of ["", "NEW", "1234567", "T12345", "T1234567extra"]) {
    assert.equal(descriptor.input.safeParse({ ...input, transactionNumber }).success, false);
  }
  assert.throws(() => parseInputRunText(parser, "10000001 T12"));
  assert.ok(descriptorRuntimeNodes(descriptor).every(node => node.kind !== "transaction"));
  assert.ok(workflowProjections(descriptor).contracts.every(contract => contract.effect === "read"));

  const transaction = descriptorRuntimeNodes(descriptor).find(node => node.kind === "task" && node.uses === UcpathReadExactTransaction);
  assert.ok(transaction?.kind === "task");
  const canonicalInput = UcpathCheckTransactionInput.parse(input);
  const bound = UcpathReadExactTransaction.input.parse(transaction.bind({ input: canonicalInput, outputs: {} }));
  assert.deepEqual(bound, { emplId: input.emplId, transactionNumber: input.transactionNumber });
  const at = "2026-11-28T16:00:00.000Z";
  const execution = { workflowId: descriptor.id, runId: "22222222-2222-4222-8222-222222222222",
    attempt: 1, traceId: "uc-080000-2222", nodeId: transaction.id, taskId: UcpathReadExactTransaction.id };
  const spanPath = "uc-080000-2222/read-transaction#1.1";
  const collector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution,
    observationSpanPath: spanPath, upstreamEvidence: { checkpoints: [] }, clock: manualClock(new Date(at)), onRecord() {} });
  const result = await readExactTransactionTask.impl.run({ input: bound, ctx: {
    signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
    recordData: collector.recordData, captureScreenshot: async () => {},
    fail(_code: string, message: string): never { throw new Error(message); },
    driver: { ...createDeterministicUcpathPersonOrgDriver(),
      readExactTransaction: async () => UcpathReadExactTransaction.output.parse({ state, status, savedDate: "06/10/26 9:12:34.123456AM" }),
    },
  } });
  const event = SpanEventWireSchema.parse({
    t: "data.observed", ts: at, observedAt: at, pid: 1, workflow: descriptor.id,
    runId: execution.runId, attempt: execution.attempt, traceId: execution.traceId, spanPath,
    nodeId: execution.nodeId, taskId: execution.taskId, points: redactObservedDataPoints(execution.taskId, collector.finalizeRead(result).points),
  });
  assert.equal(event.t, "data.observed");
  const origin = dataOriginViewsOf(module).find(view => view.nodeId === event.nodeId && view.taskId === event.taskId);
  assert.ok(origin);
  assert.deepEqual(projectObservedOperatorFields(event, origin.operatorFields).map(field => [field.label, field.value]),
    [["Lookup result", label], ["Transaction status", status], ["Saved date (Requested)", "06/10/26 9:12:34.123456AM"]]);
  assert.deepEqual(descriptor.outcomeProjection?.cases.find(entry => entry.value === result.state),
    { value: state, label, tone: "warning" });
});
