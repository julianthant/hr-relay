import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { buildRunDetail } from "../../../../../src/backend/runs/queries/run-detail.js";
import { defineRunDetailLaneRead } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { WorkerStopReasonSchema, type WorkerStopReason } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import type { LaneReadContext } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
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

function readDetail(workers: readonly WorkerMemberView[]): unknown {
  const processFacts: unknown = JSON.parse(JSON.stringify({ operatorName: "Development Operator", workers }));
  const context = {
    history: {}, processFacts,
    logs: { timeline: () => ({ withReadSnapshot: <T>(read: () => T): T => read(), highWaterMark: () => 0 }) },
  } as unknown as LaneReadContext;
  return lane.run(context, { kind: "detail", runId, captures: { state: "absent", reason: "no-captures" } });
}

describe("the run-detail lane read while a worker has exited", () => {
  it("serves the run's detail after its worker exits for idle at the review gate", () => {
    assert.deepEqual(readDetail([stoppedWorker("idle")]), { state: "served", body: JSON.stringify(served) });
  });

  it.each(WorkerStopReasonSchema.options)("serves the run's detail after a worker stops for %s", reason => {
    assert.deepEqual(readDetail([stoppedWorker(reason)]), { state: "served", body: JSON.stringify(served) });
  });
});
