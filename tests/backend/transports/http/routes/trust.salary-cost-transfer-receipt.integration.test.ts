import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorQueueProjection } from "../../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { createOperatorRunDetail } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createReceiptService } from "../../../../../src/backend/runs/trust/receipt-service.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerTrustRoutes } from "../../../../../src/backend/transports/http/routes/trust.js";
import { RunDetailSectionResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { SubmitSct } from "../../../../../src/models/systems/ucpath/save-sct-phase.js";
import { SctSubmissionProof } from "../../../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { SCT_INPUT_EXAMPLE } from "../../../../../src/models/workflows/salary-cost-transfer/input.js";
import { compileWorkflow } from "../../../../../src/workflow-kit/workflow-definition.js";
import { salaryCostTransferWorkflow } from "../../../../../src/workflows/salary-cost-transfer/workflow.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { sctDriver } from "../../../../support/fixtures/salary-cost-transfer/driver.js";
import { createReferenceCheckWriteWorld } from "../../../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../../../support/helpers/phase1f-executor-harness.js";
import { bindFixtureLogFiles } from "../../../../support/helpers/storage/captured-logs.js";
import { boundProfileAdmission } from "../../../../support/helpers/synthetic-database-admission.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const { descriptor } = compileWorkflow(salaryCostTransferWorkflow);
const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
const payrollValues = /member-earned|member-retro|09\/26\/2026|10\/10\/2026|Retroactively charging Work Study|"(?:rowIds|payEndDate|groupId|rawValue)"\s*:/u;

async function fixture(lost?: "submit") {
  const { driver } = sctDriver(lost === undefined ? {} : { lost });
  const h = await world.fixture(descriptor, sessionFactoryHarness({ ucpath: () => driver }));
  const run = await h.execute(h.start(SCT_INPUT_EXAMPLE, []));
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
  assert.deepEqual(retained.values.find(field => field.key === groups), {
    key: groups, classification: "sensitive-hr", state: "allowed", transform: "allow",
    value: complete.validation.run.groups,
  });
  assert.match(JSON.stringify(complete), /member-retro/u);
  assert.match(JSON.stringify(complete), /member-earned/u);
  assert.match(JSON.stringify(retained), /Retroactively charging Work Study/u);
  assert.deepEqual(h.trust.ensureReceipt(runId), stored);
});

it("serves value-free parked proof metadata and keeps the settled receipt unavailable", async () => {
  const h = await fixture("submit");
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
  assert.equal(section.payload.proofContract.commitTaskId, SubmitSct.id);
  assert.deepEqual(section.payload.proofContract.fields.filter(field => field.kind === "structured"),
    [{ kind: "structured", path: "validation" }]);
  assert.equal(section.payload.acceptsTransactionId, false);
  assert.equal(h.database.authority.evidenceReceipts.findByRun(h.run.envelope.runId), undefined);
});
