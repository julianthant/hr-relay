import { afterEach, expect, it } from "vitest";
import { DAY, declareProjectionWorker, workerMemberOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const { world, cleanup, seedExitRunShape } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("leaves a historical step without a task ID when the available descriptor has a different version", async () => {
  const w = await world({ descriptors: { resolve: () => personLookupDescriptor } });
  const workerId = "person-lookup-worker-1";
  declareProjectionWorker(w.authority, workerId, 1);
  seedExitRunShape(w);
  w.authority.putWorkerMember(workerMemberOf(w.authority, { workerId }));
  const last = w.projection.buildDashboardDayWire(DAY).workerCards[0]?.lastRun;
  expect(last).toMatchObject({ state: "present", step: { nodeId: "crm-dates" } });
  expect(last).not.toHaveProperty("step.taskId");
});
