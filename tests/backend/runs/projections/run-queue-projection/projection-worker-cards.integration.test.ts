import { afterEach, expect, it, vi } from "vitest";
import { DAY, declareProjectionWorker, workerMemberOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const { world, cleanup, seedExitRunShape } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("propagates a historical claim read failure and retries without borrowing a task ID from another descriptor version", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const workerId = "person-lookup-worker-1";
  declareProjectionWorker(w.authority, workerId, 1);
  seedExitRunShape(w);
  w.authority.putWorkerMember(workerMemberOf(w.authority, { workerId }));
  const error = Object.assign(new Error("claim read failed"), { code: "ERR_SQLITE_ERROR", errcode: 10 });
  const claim = vi.spyOn(w.authority.runStateFacts, "lastClaim").mockImplementationOnce(() => { throw error; });
  expect(() => w.projection.buildDashboardDayWire(DAY)).toThrow(error);
  expect(claim).toHaveBeenCalledWith(workerId);
  claim.mockRestore();
  const last = w.projection.buildDashboardDayWire(DAY).workerCards[0]?.lastRun;
  expect(last).toMatchObject({ state: "present", step: { nodeId: "crm-dates" } });
  expect(last).not.toHaveProperty("step.taskId");
});
