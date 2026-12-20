import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { runDetailLane } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { detail, selection } from "../../../../support/fixtures/dashboard/run-wiring-logs-fixtures.js";
import { ProcessFactsSchema } from "../../../../../src/backend/runs/queries/run-detail/process-facts.js";
import { bindRunDetailReadLane, requestRunRead, traceRunReadPhases } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { WorkerStopReasonSchema, type WorkerStopReason } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import type { DashboardReadLanes } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { WorkerSlotRecordSchema, workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import { IsoInstantSchema, RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";

const STARTED = IsoInstantSchema.parse("2026-12-07T10:13:37.000Z");
const EXITED = IsoInstantSchema.parse("2026-12-07T10:20:14.000Z");
const runId = RunIdSchema.parse(QUEUED_RUN.envelope.runId);
const slot = WorkerSlotRecordSchema.parse({ workerId: "emergency-contact-worker-1", workflow: "emergency-contact",
  ordinal: 1, poolIndex: 1, paused: false, retiredAt: null, createdAt: STARTED, updatedAt: STARTED });
function stoppedWorker(reason: WorkerStopReason): WorkerMemberView {
  return { member: workerPoolMember(slot), lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: 2, state: "exited", directive: "run",
    pid: 4242, startedAt: STARTED, activity: undefined, browsers: [], held: undefined,
    exit: { code: 0, signal: null, at: EXITED, outcome: "stopped", reason, settlement: "settled" } };
}

const detailRequest = { kind: "detail", runId, captures: { state: "absent", reason: "no-captures" } } as const;

it.each(WorkerStopReasonSchema.options)("serves the model detail after a worker stops for %s", async reason => {
  const worker = stoppedWorker(reason);
  const served = { ...detail(selection(runId)), captures: detailRequest.captures };
  const host = createReadModel(message => {
    if (message.kind !== "model-open") return;
    const facts = ProcessFactsSchema.parse(JSON.parse(message.facts ?? "null"));
    assert.equal(facts.operatorName, "Development Operator");
    assert.deepEqual(facts.workers.map(view => view.exit), [worker.exit]);
    host.publish({ state: "live", seq: 1, acknowledged: message.request, removed: [],
      views: [{ key: message.key, pinned: true, body: JSON.stringify({ state: "served", body: JSON.stringify(served) }) }] });
  });
  const deps = { operatorName: () => "Development Operator", workerMembers: () => [worker] } as unknown as RunDetailQueryDeps;
  bindRunDetailReadLane(deps, { model: host.readModel } as DashboardReadLanes, runDetailLane);
  assert.deepEqual(JSON.parse(await requestRunRead(deps, detailRequest) ?? "null"), served);
});

it("waits through rebuilding and refuses at the model deadline without a navigation read", async () => {
  const host = createReadModel(() => undefined);
  const deps = { operatorName: () => "Development Operator" } as RunDetailQueryDeps;
  bindRunDetailReadLane(deps, { model: host.readModel } as DashboardReadLanes, runDetailLane);
  const controller = new AbortController();
  const pending = requestRunRead(deps, detailRequest, controller.signal);
  await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

describe("a traced run read", () => {
  it("names the phase the read is in and the time spent in each phase", async () => {
    let now = 0;
    const clock = { monotonicMs: () => now };
    const controller = new AbortController();
    const phases = traceRunReadPhases(controller.signal, clock);
    let inLane = "";
    const lanes = { read: () => {
      now += 4_000;
      inLane = phases();
      return Promise.resolve({ body: JSON.stringify({ state: "served", body: "{}" }) });
    } } as unknown as DashboardReadLanes;
    const deps = { operatorName: () => "Development Operator", workerMembers: () => [] } as unknown as RunDetailQueryDeps;
    bindRunDetailReadLane(deps, lanes, runDetailLane, () => {
      now += 30;
      return Promise.resolve();
    });
    now = 12;
    assert.equal(await requestRunRead(deps, { kind: "section", runId, section: "logs" }, controller.signal), "{}");
    assert.equal(inLane, "in lane: prepare=12ms log-batch=30ms lane=4000ms finish=0ms");
    now += 5;
    assert.equal(phases(), "in finish: prepare=12ms log-batch=30ms lane=4000ms finish=5ms");
  });
});
