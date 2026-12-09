import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { buildRunDetail } from "../../../../../src/backend/runs/queries/run-detail.js";
import { bindRunDetailReadLane, defineRunDetailLaneRead, requestRunRead, traceRunReadPhases } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { WorkerStopReasonSchema, type WorkerStopReason } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import type { DashboardReadLanes, LaneReadContext, LaneWarmContext } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { WorkerSlotRecordSchema, workerPoolMember } from "../../../../../src/models/run/worker-slot.js";
import { IsoInstantSchema, RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";

const STARTED = IsoInstantSchema.parse("2026-12-07T10:13:37.000Z");
const EXITED = IsoInstantSchema.parse("2026-12-07T10:20:14.000Z");
const runId = RunIdSchema.parse(QUEUED_RUN.envelope.runId);
const slot = WorkerSlotRecordSchema.parse({ workerId: "emergency-contact-worker-1", workflow: "emergency-contact",
  ordinal: 1, poolIndex: 1, paused: false, retiredAt: null, createdAt: STARTED, updatedAt: STARTED });
const served = { runId, served: "detail" };
const projectDetail = ((): unknown => served) as unknown as typeof buildRunDetail;
const deps = {} as RunDetailQueryDeps;
const lane = defineRunDetailLaneRead(import.meta.url, projectDetail, () => ({ deps, update: () => undefined, forRun: () => deps }));

function stoppedWorker(reason: WorkerStopReason): WorkerMemberView {
  return { member: workerPoolMember(slot), lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: 2, state: "exited", directive: "run",
    pid: 4242, startedAt: STARTED, activity: undefined, browsers: [], held: undefined,
    exit: { code: 0, signal: null, at: EXITED, outcome: "stopped", reason, settlement: "settled" } };
}

const logs = { timeline: () => ({ withReadSnapshot: <T>(read: () => T): T => read(), highWaterMark: () => 0 }) };
const detailRequest = { kind: "detail", runId, captures: { state: "absent", reason: "no-captures" } } as const;

function readDetail(workers: readonly WorkerMemberView[], read = lane, history: object = {}): unknown {
  const processFacts: unknown = JSON.parse(JSON.stringify({ operatorName: "Development Operator", workers }));
  return read.run({ history, processFacts, logs } as unknown as LaneReadContext, detailRequest);
}

describe("the run-detail lane read while a worker has exited", () => {
  it("serves the run's detail after its worker exits for idle at the review gate", () => {
    assert.deepEqual(readDetail([stoppedWorker("idle")]), { state: "served", body: JSON.stringify(served) });
  });

  it.each(WorkerStopReasonSchema.options)("serves the run's detail after a worker stops for %s", reason => {
    assert.deepEqual(readDetail([stoppedWorker(reason)]), { state: "served", body: JSON.stringify(served) });
  });
});

describe("the run-detail lane prebuild", () => {
  it("composes the lane's resources once, and the first read serves them with its own process facts", () => {
    let composed = 0;
    let operator: string | undefined;
    const project = ((deps: RunDetailQueryDeps): unknown => {
      operator = deps.operatorName?.();
      return served;
    }) as unknown as typeof buildRunDetail;
    const prebuilt = defineRunDetailLaneRead(`${import.meta.url}?prebuild`, project, (_context, facts) => {
      composed += 1;
      const composedDeps = { operatorName: () => facts.operatorName } as RunDetailQueryDeps;
      return { deps: composedDeps, update: () => undefined, forRun: () => composedDeps };
    });
    const history = {};
    prebuilt.prebuild?.({ history, logs } as unknown as LaneWarmContext);
    assert.equal(composed, 1, "the prebuild composed the resources");
    assert.deepEqual(readDetail([], prebuilt, history), { state: "served", body: JSON.stringify(served) });
    assert.equal(composed, 1, "the first read reused the prebuilt resources");
    assert.equal(operator, "Development Operator");
  });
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
    bindRunDetailReadLane(deps, lanes, lane, () => {
      now += 30;
      return Promise.resolve();
    });
    now = 12;
    assert.equal(await requestRunRead(deps, detailRequest, controller.signal), "{}");
    assert.equal(inLane, "in lane: prepare=12ms log-batch=30ms lane=4000ms finish=0ms");
    now += 5;
    assert.equal(phases(), "in finish: prepare=12ms log-batch=30ms lane=4000ms finish=5ms");
  });
});
