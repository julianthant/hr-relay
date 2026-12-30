import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { createRunDetailTestWorld } from "../../../../support/helpers/backend/run-detail-world.js";
import { Hono } from "hono";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { composeDataQueries } from "../../../../../src/backend/app/composition/dashboard/data.js";
import { dataOriginViewsOf } from "../../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { redactObservedDataPoints } from "../../../../../src/backend/logs/observed-data.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerDataRoutes } from "../../../../../src/backend/transports/http/routes/data.js";
import { registerTrustRoutes } from "../../../../../src/backend/transports/http/routes/trust.js";
import { RunDetailSectionResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { UcpathReadJobSummary } from "../../../../../src/models/systems/ucpath/read-job-summary.js";
import { ReadSctPayroll } from "../../../../../src/models/systems/ucpath/read-sct-payroll.js";
import { SubmitSct } from "../../../../../src/models/systems/ucpath/save-sct-phase.js";
import { RecordedDataPointSchema } from "../../../../../src/rules/workflow/task-provenance.js";
import { compileWorkflow } from "../../../../../src/workflow-kit/workflow-definition.js";
import { salaryCostTransferWorkflow } from "../../../../../src/workflows/salary-cost-transfer/workflow.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../../support/helpers/backend/run-queue-projection-world.js";

const {world, depsOf, sourceRun, checkpointFor, storeCheckpoint, cleanup } = createRunDetailTestWorld();
const logWorld = createRunQueueProjectionTestWorld();

afterEach(cleanup);
afterEach(logWorld.cleanup);

describe("read-only Context Data projection", () => {

  it("serves prior-run data through the production section route with exact source identity", async () => {
    const current = await world();
    const source = sourceRun(current, { seed: 21, attempt: 1, claimGeneration: 1 });
    const laterBase = runRecordOf({ seed: 22, attempt: 2, claimGeneration: 1 });
    const later = RunRecordSchema.parse({
      ...laterBase,
      envelope: { ...laterBase.envelope, itemId: source.envelope.itemId, retryOf: source.envelope.runId },
    });
    current.database.authority.runs.enqueue(later);
    storeCheckpoint(current, checkpointFor(source, { outputValue: {
      invitedOn: { state: "present", value: "PRIOR_RUN_VALUE" },
    } }));
    storeCheckpoint(current, checkpointFor(later, { outputValue: {
      invitedOn: { state: "present", value: "CURRENT_RUN_VALUE" },
    } }));
    const deps = depsOf(current);
    const app: DashboardApp = new Hono();
    const data = composeDataQueries(deps);
    registerDataRoutes(app, () => data);
    app.onError((error, c) => {
      const { status, body } = failureStatus(error);
      return c.json(body, status);
    });
    const path = "/api/v1/runs/" + source.envelope.runId;
    const response = await app.request(path + "/context-data");
    assert.equal(response.status, 200);
    const section = RunDetailSectionResponseSchema.parse(await response.json());
    assert.equal(section.section, "context-data");
    if (section.section !== "context-data") throw new Error("wrong section");
    assert.equal(section.payload.runId, source.envelope.runId);
    assert.equal(section.payload.entries.find((entry) => entry.label === "Invited on")?.valueRedacted, "PRIOR_RUN_VALUE");
    assert.equal(JSON.stringify(section).includes("CURRENT_RUN_VALUE"), false);

    const attempts = await app.request(path + "/context-attempts");
    assert.equal(attempts.status, 200);
    assert.equal(await attempts.text(), JSON.stringify(data.contextAttempts(source.envelope.runId)));
    for (const kind of ["context-data", "context-attempts"]) {
      const malformed = await app.request(`${path}/${kind}?unexpected=unused`);
      assert.equal(malformed.status, 400, kind);
      assert.match(await malformed.text(), /"code":"SCHEMA_INVALID"/u);
    }
  });
});

it("applies declared Salary Cost Transfer masks to served Context Data and Logs", async () => {
  const { descriptor } = compileWorkflow(salaryCostTransferWorkflow);
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const w = await logWorld.world({ descriptors });
  const queued = logWorld.queuedEventOf(w, { seed: 93, workflow: descriptor.id, descriptor });
  const { runId, traceId, attempt, workflow } = queued;
  const at = w.clock.now().toISOString();
  const job = { ...UcpathReadJobSummary.example, displayedName: "Zia" };
  const payroll = ReadSctPayroll.example;
  const { receipt } = SubmitSct.example;
  for (const { nodeId, taskId, direction, fields } of [
    { nodeId: "job", taskId: UcpathReadJobSummary.id, direction: "read", fields: job },
    { nodeId: "payroll", taskId: ReadSctPayroll.id, direction: "read", fields: payroll },
    { nodeId: "submit", taskId: SubmitSct.id, direction: "write", fields: { receipt } },
  ] as const) {
    const execution = { runId, traceId, attempt, workflowId: workflow, nodeId, taskId };
    const points = redactObservedDataPoints(taskId, Object.entries<unknown>(fields).map(([field, value]) =>
      RecordedDataPointSchema.parse({ field, value, direction, execution, recordedAt: at })))
      .map(point => ({ ...point, values: point.values.map(value => value.key === "displayedName"
        ? { ...value, rawValue: job.displayedName } : value) }));
    const suffix = nodeId === "submit" ? "submit/commit#1" : `${nodeId}#1.1`;
    w.writer.emit({ t: "data.observed", ts: at, observedAt: at, workflow, runId, traceId, attempt, nodeId, taskId,
      spanPath: `${traceId}/${suffix}`, points });
  }
  w.projection.ingestFromTimeline();
  const native = () => JSON.stringify(w.projection.runLogSnapshot(runId).entries.map(({ event }) => event));
  const before = native();
  const protectedValues = [job.displayedName, payroll.request.emplId, payroll.thruDate, receipt.validation.comments, receipt.transactionId,
    ...payroll.rows.flatMap(row => [row.rowId, row.payEndDate]), ...receipt.validation.run.groups.map(group => group.groupId)];
  for (const value of protectedValues) assert.ok(before.includes(JSON.stringify(value)));
  assert.ok(before.includes('"rawValue"'));

  const deps = { runReader: w.runReader, timeline: w.timeline, stateRoot: w.stateRoot, projection: w.projection, authority: w.authority,
    canonical: { reader: w.runReader, database: w.database, descriptors },
    descriptors: { resolve: () => ({ ...descriptor, dataOrigins: dataOriginViewsOf({ descriptor }) }) } };
  const app: DashboardApp = new Hono();
  registerDataRoutes(app, () => composeDataQueries(deps));
  registerTrustRoutes(app, { runDetail: deps });
  const read = async (name: "context-data" | "logs") => {
    const response = await app.request(`/api/v1/runs/${runId}/${name}`);
    assert.equal(response.status, 200, name);
    const body = await response.text();
    for (const value of protectedValues) assert.ok(!body.includes(JSON.stringify(value)), name);
    assert.ok(!body.includes('"rawValue"'), name);
    return RunDetailSectionResponseSchema.parse(JSON.parse(body));
  };
  const context = await read("context-data");
  assert.ok(context.section === "context-data" && context.payload.state === "available");
  assert.equal(context.payload.runId, runId);
  const fields = context.payload.observations?.flatMap(row => row.points.flatMap(point => point.values));
  assert.ok(fields);
  assert.deepEqual(fields.find(field => field.key === "displayedName"),
    { key: "displayedName", state: "redacted", classification: "direct-identifier", transform: "drop" });
  assert.deepEqual(fields.find(field => field.key === "request.emplId"),
    { key: "request.emplId", state: "transformed", classification: "direct-identifier", transform: "last4", value: payroll.request.emplId.slice(-4) });
  assert.deepEqual(fields.find(field => field.key === "rows"),
    { key: "rows", state: "transformed", classification: "sensitive-hr", transform: "count", value: payroll.rows.length });
  assert.deepEqual(fields.find(field => field.key === "receipt.validation.run.groups"),
    { key: "receipt.validation.run.groups", state: "transformed", classification: "sensitive-hr", transform: "count", value: receipt.validation.run.groups.length });
  assert.deepEqual(fields.find(field => field.key === "receipt.validation.comments"),
    { key: "receipt.validation.comments", state: "redacted", classification: "sensitive-hr", transform: "drop" });
  assert.deepEqual(fields.find(field => field.key === "receipt.approval"),
    { key: "receipt.approval", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: receipt.approval });

  const logs = await read("logs");
  assert.ok(logs.section === "logs");
  const jobRow = logs.payload.rows?.find(row => row.kind === "observed" && row.producer.nodeId === "job");
  assert.ok(jobRow?.kind === "observed");
  assert.deepEqual(jobRow.displayFields?.map(field => [field.label, "value" in field ? field.value : undefined]),
    [["Employee", "Redacted"]]);
  const row = logs.payload.rows?.find(row => row.kind === "observed" && row.producer.nodeId === "payroll");
  assert.ok(row?.kind === "observed");
  assert.deepEqual(row.displayFields?.map(field => [field.label, "value" in field ? field.value : undefined]),
    [["Thru date", "Redacted"], ["Employment record", "Redacted"]]);
  assert.equal(native(), before);
});

it("requires a complete rerun-values query while retaining the exact absent-source response", async () => {
  const current = await world();
  const app: DashboardApp = new Hono();
  registerDataRoutes(app, () => composeDataQueries(depsOf(current)));
  const path = "/api/v1/runs/00000000-0000-4000-8000-000000000001/rerun-values?expectedVersion=1";
  const valid = await app.request(path);
  assert.equal(valid.status, 404);
  assert.equal(await valid.text(), '{"state":"refused","code":"target-not-found"}');
  for (const suffix of ["&extra=unused", "&expectedVersion=1"]) {
    const response = await app.request(path + suffix);
    assert.equal(response.status, 400, suffix);
    assert.equal(await response.text(), '{"error":"RERUN_VALUES_REQUEST_INVALID"}');
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
});
