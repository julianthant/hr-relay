import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, it } from "vitest";
import { workflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";

const world = createEmergencyContactRetryWorld();
beforeAll(() => world.prepareStartProfile());
afterEach(world.cleanup);
afterAll(world.releaseTemplates);
const selectedStepKeys = projectStartSteps(workflowModuleOf("emergency-contact").descriptor).map(({ key }) => key);
const signal = () => new AbortController().signal;
type World = Awaited<ReturnType<typeof world.startWithSteps>>;

function projectionOf(f: World, available = true) {
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: available ? f.resolve : () => undefined } });
  projection.rebuildFromTimeline();
  return projection;
}

function parentRow(f: World, projection: ReturnType<typeof projectionOf>) {
  const day = searchPartitionDay(new Date(f.current().envelope.enqueuedAt));
  const row = projection.buildDashboardDayWire(day).queueSurfaces.find(surface => surface.runId === f.current().envelope.runId);
  assert.ok(row?.surfaceKind === "operation" && row.recordMembers);
  return row;
}

function recordMember(row: QueueSurfaceWire, runId: RunRecord["envelope"]["runId"]) {
  assert.ok(row.surfaceKind === "operation" && row.recordMembers);
  const member = row.recordMembers.members.find(record => record.kind === "record"
    && (record.target.runId === runId || record.childRunIds.includes(runId)));
  assert.ok(member?.kind === "record");
  return member;
}

function cancel(f: World, run: RunRecord) {
  assert.equal(run.lifecycle.state, "parked-write");
  const result = f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "run-detail",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = f.current(run.envelope.runId);
  assert.ok(ended.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

it("serves Save unclear on a cancelled member row and on its group entry", async () => {
  const f = await world.startWithSteps({ selectedStepKeys });
  f.control.unknownAfterSave = true;
  await f.canonical.execute(f.parentRun, signal());
  f.control.unknownAfterSave = false;
  const parked = f.children().find(({ lifecycle }) => lifecycle.state === "parked-write");
  assert.ok(parked);
  const cancelled = cancel(f, parked);
  const projection = projectionOf(f);
  const row = projection.queueSurface(cancelled.envelope.runId);
  assert.ok(row);
  assert.equal(row.status, "cancelled");
  assert.equal(row.cardLine, "Save unclear");
  assert.equal(row.needsSaveAnswer, true);
  const retained = projectionOf(f, false).queueSurface(cancelled.envelope.runId);
  assert.equal(retained?.workflowUnavailable, true);
  assert.equal(retained?.cardLine, "Save unclear");
  assert.equal(retained?.needsSaveAnswer, undefined);
  const member = recordMember(parentRow(f, projection), cancelled.envelope.runId);
  assert.equal(member.status, "cancelled");
  assert.equal(member.statusLabel, "Save unclear");
});

it("serves a cancelled filing with an unclear save as verification", async () => {
  const f = await world.startWithSteps({ selectedStepKeys });
  f.filing.next.page.lostClick = true;
  await f.canonical.execute(f.parentRun, signal());
  const parked = f.database.authority.runs.listByWorkflow("onbase").find(run => run.lifecycle.state === "parked-write");
  assert.ok(parked?.envelope.parent);
  const cancelled = cancel(f, parked);
  const projection = projectionOf(f);
  const row = projection.queueSurface(cancelled.envelope.runId);
  assert.ok(row);
  assert.equal(row.status, "cancelled");
  assert.equal(row.cardLine, "Save unclear");
  const member = recordMember(parentRow(f, projection), cancelled.envelope.runId);
  assert.equal(member.filing?.state, "verification");
  assert.equal(member.filing?.current.runId, cancelled.envelope.runId);
  assert.equal(member.filing?.current.status, "cancelled");
});
