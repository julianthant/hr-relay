import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { authorizeWorkflowBrowser, createBrowserControlAdmissions } from "../../../../../src/backend/app/composition/dashboard/workflow-browser-scope.js";
import { READABLE_WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { StoredConfigSchema } from "../../../../../src/models/config/snapshot.js";
import { WorkerPoolMemberSchema } from "../../../../../src/models/run/worker-slot.js";
import { BrowserSystemIdSchema, WorkerIdSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { workflowProjections } from "../../../../../src/workflow-kit/workflow.js";
import { CONFIG_SNAPSHOT, NOW } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { WORKER_START_REQUEST as BASE_WORKER_START_REQUEST, QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { createRunClaimFixtures } from "../../../../support/helpers/backend/run-claim-fixtures.js";
import type { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";

const WORKER_ID = WorkerIdSchema.parse(`${WORKFLOW_ID}-worker-1`);
const databases: AuthorityDatabase[] = [];
const { openDatabase, claimOne, cleanup } = createRunClaimFixtures(manualClock(new Date(NOW)), [], databases,
  { request: { ...BASE_WORKER_START_REQUEST, workerId: WORKER_ID }, workerId: WORKER_ID });
afterEach(cleanup);

const resolve = (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor;

function member(state: WorkerMemberView["state"]): WorkerMemberView {
  return { member: WorkerPoolMemberSchema.parse({ workflowId: WORKFLOW_ID, workerId: WORKER_ID, ordinal: 1, poolIndex: 1 }), lifetimeId: "lifetime-one",
    version: 1, state, directive: "run", pid: 1, startedAt: NOW, activity: undefined, browsers: [], exit: undefined, held: undefined };
}

it("grants a shared-browser tab or discard only to a running worker's current claim or awaited control", async () => {
  const database = await openDatabase(), controls = createBrowserControlAdmissions();
  let state: WorkerMemberView["state"] = "running";
  const authorize = authorizeWorkflowBrowser({ snapshot: () => [member(state)], controlAdmitted: controls.admitted, database, resolve });
  const descriptor = resolve(WORKFLOW_ID);
  assert.ok(descriptor);
  const { systems } = workflowProjections(descriptor);
  const inside = BrowserSystemIdSchema.options.find(system => systems.includes(system)), outside = BrowserSystemIdSchema.options.find(system => !systems.includes(system));
  assert.ok(inside !== undefined && outside !== undefined);

  assert.throws(() => authorize(WORKER_ID, inside), /no claim and no admitted control/u, "a live worker alone opens nothing");
  assert.throws(() => authorize(WORKER_ID, undefined), /no claim and no admitted control/u, "nor discards the profile");
  const control = Promise.withResolvers<void>();
  const awaited = controls.during(WORKER_ID, () => control.promise);
  assert.equal(authorize(WORKER_ID, inside).identity, "control");
  assert.deepEqual(authorize(WORKER_ID, undefined).config, StoredConfigSchema.parse(CONFIG_SNAPSHOT.config), "a control uses the active settings");
  assert.throws(() => authorize(WORKER_ID, outside), /outside the worker's workflow/u);
  control.resolve();
  await awaited;
  assert.throws(() => authorize(WORKER_ID, inside), /no claim and no admitted control/u, "the admission ends with the control");

  database.authority.runs.enqueue(QUEUED_RUN);
  const claimed = claimOne(database);
  const grant = authorize(WORKER_ID, inside);
  assert.equal(grant.identity, `${RUN_ID}:${String(claimed.claimGeneration)}:${CONFIG_SNAPSHOT.fingerprint}`);
  assert.deepEqual(grant.config, StoredConfigSchema.parse(CONFIG_SNAPSHOT.config), "the tab launches with the claim's retained settings");
  assert.equal(authorize(WORKER_ID, undefined).identity, grant.identity, "the claim's recovery may discard the profile");
  assert.throws(() => authorize(WORKER_ID, outside), /outside the worker's workflow/u);
  assert.throws(() => authorize(WorkerIdSchema.parse(`${WORKFLOW_ID}-worker-2`), inside), /not a running worker/u);
  state = "stopping";
  assert.throws(() => authorize(WORKER_ID, inside), /not a running worker/u, "a stopping worker's claim opens nothing");
});
