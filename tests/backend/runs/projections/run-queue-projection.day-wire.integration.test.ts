import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, instantOffsetOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runningWorkerView } from "../../../support/helpers/backend/fake-worker-port.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("serves and stamps the complete mixed-day Queue wire in row order", async () => {
  const w = await world();
  const { clock, database, stateRoot } = w;
  const descriptor = { ...personLookupDescriptor, titleProjection: undefined };
  const selectedAt = instantOffsetOf(0, 60_000);
  const overnightAt = instantOffsetOf(1);
  const operation = queuedEventOf(w, { seed: 1, descriptor, shape: "operation", priority: "bulk", title: "Lookup batch" });
  const member = queuedEventOf(w, { seed: 2, descriptor, shape: "operation-member", parentSeed: 1, priority: "bulk", title: "First member" });
  const overnightMember = queuedEventOf(w, { seed: 3, descriptor, shape: "operation-member", parentSeed: 1, priority: "bulk",
    title: "Overnight member", enqueuedAt: overnightAt });
  const selected = queuedEventOf(w, { seed: 4, descriptor, title: "Selected lookup", enqueuedAt: selectedAt });
  const linked = queuedEventOf(w, { seed: 5, descriptor, parentSeed: 1, title: "Linked lookup", enqueuedAt: overnightAt });

  const { workflow, ts } = operation;
  assert.equal(database.authority.workerPools.plan({ workflow, expectedVersion: 0, desiredWorkers: 1,
    requestedBy: "local-operator", now: ts }).state, "applied");
  const slot = database.authority.workerSlots.allocate({ workflow, poolIndex: 1, now: ts });
  const worker = runningWorkerView(slot);

  const unexpected = (): never => assert.fail("unexpected projection fixture effect");
  const service = new RunRecordService({ database, clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const projection = createOperatorProjection({
    database, stateRoot, clock, appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === workflow ? descriptor : undefined },
    workerMembers: () => [worker],
    reader: {
      read: runId => service.read(runId),
      list: query => service.list(query),
      withRunTreeSnapshot: (ids, read) => service.withRunTreeSnapshot(ids, read),
      summaries: { ...composeQueueSummaries(database), activity: unexpected },
    },
  });
  projection.rebuildFromTimeline();
  assert.equal(projection.health().state, "live");

  const nextDay = "2026-08-04";
  const endedAt = { state: "absent", reason: "run is queued and has not ended" };
  const noResult = { state: "absent", reason: "run is queued and has not produced a terminal result" };
  const queuedRow = {
    workflowId: workflow, attempt: 1, actorId: "local-operator",
    appVersion: { state: "absent", reason: "app build was not recorded at enqueue" },
    descriptorVersion: descriptor.version, descriptorHash: descriptor.contractFingerprint,
    configFingerprint: operation.configFingerprint,
    resolvedInstances: [{ system: "ucpath", instance: "prod" }],
    dryRun: false, pauseControl: { state: "running", expectedVersion: 1, command: "pause" },
    runNumber: { state: "absent", reason: "workflow ordinal was not recorded at enqueue" },
    linkedRuns: [], facts: { state: "absent", reason: "no finished step of this run has recorded a key fact" }, endedAt,
    gateOpenedAt: { state: "absent", reason: "run is queued and is not waiting on a gate" },
    displayName: { state: "absent", reason: "the operator has not renamed this run" },
    subtitle: { state: "absent", reason: "this run has no resolved EID available for its subtitle" },
    status: "queued", operatorWait: { state: "absent" },
    liveMessage: { state: "absent", reason: "run is queued; no producer authors a live progress sentence on this wire" },
    warnings: noResult,
    pipeline: [
      { id: "searching", label: "Search for person", state: "pending" },
      { id: "cross-verify", label: "Cross-check identity", state: "pending" },
      { id: "active-status", label: "Read employment status", state: "pending" },
      { id: "crm-dates", label: "Read CRM dates", state: "pending" },
    ],
    availableSections: ["logs", "context-data", "context-attempts"],
    rowRevision: 1,
    session: { state: "absent", reason: "no session grouping was recorded for this run or its retry source" },
  };
  const pause = { key: "pause", label: "Pause", intent: "neutral", icon: "pause",
    placement: ["footer"], kind: "command", command: "pause", expectedVersion: 1 };
  const bump = { key: "bump", label: "Run next", intent: "neutral", icon: "bump",
    placement: ["footer", "menu"], kind: "command", command: "bump", expectedVersion: 1 };
  const rename = { key: "rename", label: "Name this run…", intent: "neutral", icon: "rename",
    placement: ["menu"], kind: "command", command: "rename", expectedVersion: 1 };
  const cancel = { key: "cancel", label: "Cancel run", intent: "destructive", icon: "cancel",
    placement: ["footer", "menu"], kind: "command", command: "cancel", expectedVersion: 1,
    confirm: { title: "Cancel this run", body: "Final: a cancelled run is never resumed.", confirmLabel: "Cancel the run", tone: "destructive" } };
  const cancelGroup = { ...cancel, key: "cancel-tree", label: "Cancel group",
    confirm: { title: "Cancel this group", body: "Cancels the group and its 2 delegated members. Final: a cancelled run is never resumed.",
      confirmLabel: "Cancel the group", tone: "destructive" } };
  const inlineMember = {
    ...queuedRow, surfaceKind: "single", panelKind: "member", priority: "bulk", actions: [pause, bump, cancel],
    parent: { runId: operation.runId, visibility: "inline", partitionDay: DAY, workflowId: workflow,
      label: "Person Lookup", panelKind: "group", status: "queued", title: "Lookup batch" },
  };
  const statusCounts = [{ status: "queued", count: 2 }];
  const expected = {
    day: DAY, descriptorHash: DESCRIPTOR_SET_HASH, projectionGeneration: Date.parse(ts), snapshotCursor: "pc:1",
    monthCounts: [{ day: DAY, count: 2 }, { day: nextDay, count: 1 }],
    workflowCounts: [{ workflowId: workflow, count: 2, statusCounts }],
    statusCounts,
    queueSurfaces: [
      { ...queuedRow, runId: selected.runId, itemId: selected.itemId, traceId: selected.traceId,
        parent: null, priority: "interactive", startedAt: selectedAt, updatedAt: selectedAt,
        title: "Selected lookup", panelKind: "run", actions: [pause, bump, cancel, rename], surfaceKind: "single" },
      { ...queuedRow, runId: operation.runId, itemId: operation.itemId, traceId: operation.traceId,
        parent: null, priority: "bulk", startedAt: ts, updatedAt: ts, title: "Lookup batch", panelKind: "group",
        actions: [pause, bump, cancelGroup, rename], surfaceKind: "operation",
        memberRunIds: [member.runId, overnightMember.runId], memberRollup: { total: 2, terminal: 0, failed: 0 },
        memberPreview: { state: "present", value: "First member, Overnight member" },
        linkedRuns: [{ runId: linked.runId, partitionDay: nextDay, workflowId: workflow,
          label: "Person Lookup", panelKind: "run", status: "queued" }] },
      { ...inlineMember, runId: member.runId, itemId: member.itemId, traceId: member.traceId,
        startedAt: ts, updatedAt: ts, title: "First member" },
      { ...inlineMember, runId: overnightMember.runId, itemId: overnightMember.itemId, traceId: overnightMember.traceId,
        startedAt: overnightAt, updatedAt: overnightAt, title: "Overnight member" },
    ],
    attemptHistory: [
      { runId: operation.runId, startedAt: ts, endedAt },
      { runId: member.runId, startedAt: ts, endedAt },
      { runId: selected.runId, startedAt: selectedAt, endedAt },
      { runId: overnightMember.runId, startedAt: overnightAt, endedAt },
    ],
    workerCards: [{
      member: { workflowId: workflow, workerId: slot.workerId, ordinal: 1, poolIndex: 1 },
      workerId: slot.workerId, workflowId: workflow, state: "idle",
      controls: { basis: { state: "present", value: { lifetimeId: worker.lifetimeId, version: 0 } } },
      directive: "run", startedAt: ts, currentRun: { state: "absent", reason: "no current claimed run" },
      browsers: [], lastRun: { state: "unavailable", reason: "no-run-recorded" },
      availability: { state: "available" }, revision: 1,
    }],
    workerAuthority: { state: "present", members: [slot] },
    workerPools: [{ workflowId: workflow, desiredWorkers: 1, version: 1, plannedBy: "local-operator", plannedAt: ts }],
  };

  const built = projection.buildDashboardDayWire(DAY);
  assert.deepEqual(DashboardDayWireSchema.parse(JSON.parse(JSON.stringify(built))), expected);
  const served = await projection.servedDashboardDay(DAY);
  assert.deepEqual(DashboardDayWireSchema.parse(JSON.parse(served)), expected);
});
