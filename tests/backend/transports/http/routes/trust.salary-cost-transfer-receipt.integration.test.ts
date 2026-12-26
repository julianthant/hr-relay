import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorQueueProjection } from "../../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { createOperatorRunDetail } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createReceiptService } from "../../../../../src/backend/runs/trust/receipt-service.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerQueueReadRoutes } from "../../../../../src/backend/transports/http/routes/queue-reads.js";
import { registerTrustRoutes } from "../../../../../src/backend/transports/http/routes/trust.js";
import { DashboardDayWireSchema } from "../../../../../src/models/dashboard/projection.js";
import { RunDetailSectionResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { CreateSctRedistribution, SubmitSct } from "../../../../../src/models/systems/ucpath/save-sct-phase.js";
import { SctSubmissionProof } from "../../../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { SCT_INPUT_EXAMPLE } from "../../../../../src/models/workflows/salary-cost-transfer/input.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { syntheticTransferDescriptor as descriptor, sctDriver } from "../../../../support/fixtures/salary-cost-transfer/driver.js";
import { retainedTransfer } from "../../../../support/fixtures/salary-cost-transfer/retained.js";
import { createReferenceCheckWriteWorld } from "../../../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../../../support/helpers/phase1f-executor-harness.js";
import { bindFixtureLogFiles } from "../../../../support/helpers/storage/captured-logs.js";
import { boundProfileAdmission } from "../../../../support/helpers/synthetic-database-admission.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
const payrollValues = /member-earned|member-retro|09\/26\/2026|10\/10\/2026|Retroactively charging Work Study|"(?:rowIds|payEndDate|groupId|rawValue)"\s*:/u;

async function fixture(lost?: "run" | "submit", options: { dryRun?: true } = {}) {
  const { driver } = sctDriver(lost === undefined ? {} : { lost });
  const h = await world.fixture(descriptor, sessionFactoryHarness({ ucpath: () => driver }));
  const run = await h.execute(options.dryRun ? h.start(SCT_INPUT_EXAMPLE, [], true) : retainedTransfer(h));
  const { database, clock, path, stateRoot } = h;
  const reader = testRunService(database, clock);
  const trust = createReceiptService({ database, runReader: reader, descriptors: [descriptor] });
  const projection = createOperatorQueueProjection({ database, reader, descriptors, clock, stateRoot, appVersion: "0.1.0",
    descriptorSetHash: descriptor.contractFingerprint, ledger: createTransactionHistory(database.authority), workerBaseline: "on-use" });
  return { run, database, path, stateRoot, reader, trust, projection };
}

function transport(h: Awaited<ReturnType<typeof fixture>>, timeline: Parameters<typeof createOperatorRunDetail>[0]["timeline"]) {
  const { database, reader, run, stateRoot, trust, projection } = h;
  const runDetail = createOperatorRunDetail({ database, runReader: reader, stateRoot, trust, projection, timeline,
    canonical: { reader, database, descriptors } });
  const app: DashboardApp = new Hono();
  registerTrustRoutes(app, { runDetail });
  return async (section: "receipt" | "parked-write") => {
    const response = await app.request(`/api/v1/runs/${run.envelope.runId}/${section}`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(body, payrollValues);
    return RunDetailSectionResponseSchema.parse(JSON.parse(body));
  };
}

async function readQueue({ run, projection }: Awaited<ReturnType<typeof fixture>>) {
  const app: DashboardApp = new Hono();
  registerQueueReadRoutes(app, { queue: { day: (day, request) => projection.servedDashboardDay(day, { signal: request.signal }) } });
  const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
  const response = await app.request(`/api/v1/dashboard?day=${day}`);
  const body = await response.text();
  assert.equal(response.status, 200);
  const { queueSurfaces } = DashboardDayWireSchema.parse(JSON.parse(body));
  const row = queueSurfaces.find(candidate => candidate.runId === run.envelope.runId);
  assert.ok(row);
  assert.equal(row.workflowId, descriptor.id);
  assert.equal(row.status, "done");
  assert.doesNotMatch(body, payrollValues);
  return { body, row };
}

it("masks payroll values on the settled receipt route and preserves the verified authority receipt", async () => {
  const h = await fixture();
  assert.ok(h.run.lifecycle.state === "terminal" && h.run.lifecycle.outcome === "done");
  const read = transport(h, h.database.authority.timelineEvents);
  const section = await read("receipt");
  assert.ok(section.section === "receipt" && section.payload.state === "available");
  const served = section.payload.value;
  const servedFields = [
    ...[...served.input, ...served.observations, ...served.output].flatMap(fact => fact.state === "satisfied" ? [fact.value] : []),
    ...served.actions.flatMap(action => action.proved?.values ?? []),
  ];
  assert.ok(servedFields.every(field => !("value" in field) || field.value === null || typeof field.value !== "object"));
  const runId = h.run.envelope.runId;
  const stored = h.database.authority.evidenceReceipts.findByRun(runId);
  assert.ok(stored);
  const submit = served.actions.find(action => action.taskId === SubmitSct.id)?.proved;
  const retained = stored.actions.find(action => action.taskId === SubmitSct.id)?.proved;
  assert.ok(submit && retained);
  assert.doesNotMatch(JSON.stringify(served), /Zia/u);
  for (const key of ["validation.run.draft.displayedName", "validation.run.draft.selection.expectedName"]) {
    assert.deepEqual(submit.values.find(field => field.key === key),
      { key, classification: "direct-identifier", state: "redacted", transform: "drop" });
    assert.ok(retained.values.some(field => field.key === key && field.state === "allowed" && field.value === "Zia"));
  }
  const groups = "validation.run.groups";
  const comments = "validation.comments";
  const choices = "validation.choices";
  assert.equal(served.receiptId, stored.receiptId);
  assert.deepEqual(served.verification, stored.verification);
  assert.deepEqual(submit.values.find(field => field.key === groups),
    { key: groups, classification: "sensitive-hr", state: "transformed", transform: "count", value: 2 });
  assert.deepEqual(submit.values.find(field => field.key === choices),
    { key: choices, classification: "sensitive-hr", state: "transformed", transform: "count", value: 2 });
  assert.deepEqual(submit.values.find(field => field.key === comments),
    { key: comments, classification: "sensitive-hr", state: "redacted", transform: "drop" });
  const intent = h.database.authority.writeIntents.listByRun(runId).find(row => row.taskId === SubmitSct.id);
  assert.ok(intent?.status === "committed");
  const complete = SctSubmissionProof.parse(intent.completionProof.value);
  assert.deepEqual(complete.validation.run.groups, [
    { groupId: "A", members: [{ rowId: "member-retro", payEndDate: "10/10/2026" }] },
    { groupId: "B", members: [{ rowId: "member-earned", payEndDate: "09/26/2026" }] },
  ]);
  assert.deepEqual(retained.values.find(field => field.key === groups), {
    key: groups, classification: "sensitive-hr", state: "allowed", transform: "allow",
    value: complete.validation.run.groups,
  });
  assert.match(JSON.stringify(complete), /member-retro/u);
  assert.match(JSON.stringify(complete), /member-earned/u);
  assert.match(JSON.stringify(retained), /Retroactively charging Work Study/u);
  assert.ok(JSON.stringify(stored.output).includes(complete.transactionId));
  assert.ok(!JSON.stringify(served).includes(complete.transactionId));
  const { body, row } = await readQueue(h);
  assert.ok(!body.includes(complete.transactionId));
  assert.equal(row.facts.state, "absent");
  assert.deepEqual(h.trust.ensureReceipt(runId), stored);
});

it("serves the Transfer warning count in Queue without the retained warning text", async () => {
  const h = await fixture(undefined, { dryRun: true });
  assert.ok(h.run.lifecycle.state === "terminal" && h.run.lifecycle.outcome === "done");
  const runId = h.run.envelope.runId;
  const stored = h.trust.ensureReceipt(runId);
  const first = stored.warnings[0];
  assert.ok(first);
  assert.equal(first.code, "DRY_RUN_PREVIEW");
  assert.match(first.summary, /this run was a DRY RUN/u);
  const { body, row } = await readQueue(h);
  assert.ok(!body.includes(JSON.stringify(first.summary)));
  assert.deepEqual(row.warnings, { state: "present", count: stored.warnings.length, first: "Open the run for warning details." });
  assert.deepEqual(h.database.authority.evidenceReceipts.findByRun(runId), stored);
});

async function assertParkedProof(phase: "run" | "submit", taskId: string, paths: readonly string[]) {
  const h = await fixture(phase);
  assert.equal(h.run.lifecycle.state, "parked-write");
  using logs = bindFixtureLogFiles(h.database, { path: h.path, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.path) }, true);
  const read = transport(h, { ...h.database.authority.timelineEvents, ...logs.reader });
  assert.deepEqual(await read("receipt"), {
    section: "receipt",
    payload: { state: "missing", reason: "run is parked-write; a receipt states a settled verdict and this run has none yet" },
  });
  const section = await read("parked-write");
  assert.equal(section.section, "parked-write");
  assert.ok(section.section === "parked-write" && section.payload.proofContract.state === "served");
  assert.equal(section.payload.proofContract.commitTaskId, taskId);
  assert.deepEqual(section.payload.proofContract.fields.filter(field => field.kind === "structured"),
    paths.map(path => ({ kind: "structured", path })));
  assert.equal(section.payload.acceptsTransactionId, false);
  assert.equal(h.database.authority.evidenceReceipts.findByRun(h.run.envelope.runId), undefined);
}

it("serves value-free parked proof metadata and keeps the settled receipt unavailable", async () => {
  await assertParkedProof("submit", SubmitSct.id, ["validation"]);
});

it("serves value-free parked redistribution proof metadata and keeps the settled receipt unavailable", async () => {
  await assertParkedProof("run", CreateSctRedistribution.id, ["draft", "groups"]);
});
