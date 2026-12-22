import assert from "node:assert/strict";
import { it } from "vitest";
import { dataOriginViewsOf } from "../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { redactObservedDataPoints } from "../../../src/backend/logs/observed-data.js";
import { createTaskProvenanceCollector } from "../../../src/backend/runs/provenance/task-provenance.js";
import { createDeterministicUcpathSmartHrDriver } from "../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { searchTransactionsTask } from "../../../src/backend/systems/ucpath/tasks/search-transactions.js";
import { projectObservedOperatorFields } from "../../../src/backend/runs/queries/run-logs.js";
import { SpanEventWireSchema } from "../../../src/models/events/span-wire.js";
import { UcpathSearchTransactions } from "../../../src/models/systems/ucpath/search-transactions.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { ucpathTransactionLookupWorkflow } from "../../../src/workflows/ucpath-transaction-lookup/workflow.js";
import { loadRegisteredTaskStores, registryForTaskStores } from "../../../src/backend/app/registries/task-store-loaders.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { parseInputRunText, toRawSubmission } from "../../../src/models/workflow/ingress.js";
import { descriptorRuntimeNodes, workflowProjections } from "../../../src/workflow-kit/workflow.js";

it("ucpath-transaction-lookup/search — binds operator filters to a read-only Smart HR task", () => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "ucpath-transaction-lookup");
  assert.ok(descriptor, "transaction lookup must be registered");
  const parser = descriptor.surfaces.inputRun?.parser;
  assert.ok(parser);
  const [entry] = parseInputRunText(parser, "10000001 T1234567 | status=Pending | action=TER | from=2026-07-01");
  assert.ok(entry);
  const input = descriptor.input.parse(toRawSubmission(entry));
  const [read] = descriptorRuntimeNodes(descriptor);
  assert.ok(read?.kind === "task");
  assert.deepEqual(read.bind({ input, outputs: {} }), {
    source: "smart-hr", emplId: "10000001", transactionNumber: "T1234567",
    status: "Pending", action: "TER", from: "2026-07-01",
  });
  assert.deepEqual(workflowProjections(descriptor).contracts.map(contract => contract.effect), ["read"]);
});

it("binds an employee-only search without a transaction number", () => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "ucpath-transaction-lookup");
  assert.ok(descriptor?.surfaces.inputRun);
  const [entry] = parseInputRunText(descriptor.surfaces.inputRun.parser, "10000001");
  assert.ok(entry);
  const input = descriptor.input.parse(toRawSubmission(entry));
  const [read] = descriptorRuntimeNodes(descriptor);
  assert.ok(read?.kind === "task");
  assert.deepEqual(read.bind({ input, outputs: {} }), { source: "smart-hr", emplId: "10000001" });
});

it("registers a standalone workflow with a UCPath read binding and an empty workflow store", async () => {
  assert.equal(ucpathTransactionLookupWorkflow.role.kind, "standalone");
  const stores = await loadRegisteredTaskStores(["ucpath", "workflow:ucpath-transaction-lookup"]);
  const [ucpath, workflow] = stores;
  assert.ok(ucpath?.kind === "browser");
  assert.equal(ucpath.tasks.searchTransactions, searchTransactionsTask);
  assert.deepEqual(Object.keys(workflow?.tasks ?? {}), []);
  assert.doesNotThrow(() => registryForTaskStores(stores));
});

it("projects the typed terminal result to operator Logs without the employee name", async () => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "ucpath-transaction-lookup");
  assert.ok(descriptor);
  const result = UcpathSearchTransactions.example;
  const at = result.observedAt;
  const canonicalInput = UcpathSearchTransactions.input.parse({ source: "smart-hr", emplId: result.emplId });
  assert.deepEqual(ucpathTransactionLookupWorkflow.result.derive({
    input: canonicalInput, outputs: { "search-transactions": result },
  }), result);
  const execution = { workflowId: descriptor.id, runId: "22222222-2222-4222-8222-222222222222",
    attempt: 1, traceId: "utl-080000-2222", nodeId: "search-transactions", taskId: UcpathSearchTransactions.id };
  const spanPath = "utl-080000-2222/search-transactions#1.1";
  const collector = createTaskProvenanceCollector({ descriptor, canonicalInput, execution,
    observationSpanPath: spanPath, upstreamEvidence: { checkpoints: [] }, clock: manualClock(new Date(at)), onRecord() {} });
  assert.equal(result.state, "matched");
  const driver = createDeterministicUcpathSmartHrDriver({
    scan: { state: "read", emplId: result.emplId, observedAt: at, scannedRowCount: 0, rows: [] },
    findings: { state: "read", emplId: result.emplId, observedAt: at, source: "ss-smart-hr-list-and-detail",
      scannedRowCount: result.rows.length, completeness: { state: "complete", reportedRowCount: result.rows.length },
      rows: result.rows.map(row => ({ ...row, emplId: result.emplId, displayedName: "Synthetic Person", detailVerified: true })) },
  });
  const actual = await searchTransactionsTask.impl.run({ input: canonicalInput, ctx: {
    driver, recordData: collector.recordData, captureScreenshot: async () => {},
    signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} },
    fail(_code, message): never { throw new Error(message); },
  } });
  assert.deepEqual(actual, result);
  const event = SpanEventWireSchema.parse({
    t: "data.observed", ts: at, observedAt: at, pid: 1, workflow: descriptor.id, runId: execution.runId,
    attempt: execution.attempt, traceId: execution.traceId, spanPath, nodeId: execution.nodeId,
    taskId: execution.taskId, points: redactObservedDataPoints(execution.taskId, collector.finalizeRead(actual).points),
  });
  assert.equal(event.t, "data.observed");
  const origin = dataOriginViewsOf({ descriptor }).find(view => view.nodeId === event.nodeId && view.taskId === event.taskId);
  assert.ok(origin);
  const fields = projectObservedOperatorFields(event, origin.operatorFields).map(({ label, value }) => [label, value]);
  assert.ok(fields.some(([label, value]) => label === "Approval status" && value === "Pending"));
  assert.ok(fields.some(([label, value]) => label === "Action" && value === "TER"));
  assert.ok(fields.some(([label, value]) => label === "Transaction number" && value === "T1234567"));
  assert.ok(!JSON.stringify(event).includes("Synthetic Person"));
});

it.each([
  "10000001 P1234567",
  "10000001 | status=Pending | status=Approved",
  "10000001 | from=2026-02-30",
  "10000001 | from=2026-07-02 | through=2026-07-01",
  "10000001 | unknown=filter",
])("refuses unsupported search input %s", text => {
  const descriptor = DESCRIPTORS.find(candidate => candidate.id === "ucpath-transaction-lookup");
  assert.ok(descriptor?.surfaces.inputRun);
  const [entry] = parseInputRunText(descriptor.surfaces.inputRun.parser, text);
  assert.ok(entry);
  assert.equal(descriptor.input.safeParse(toRawSubmission(entry)).success, false);
});
