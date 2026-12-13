import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { runWorkerLoop, type WorkerLoopDependencies } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { WorkerSignInHoldError } from "../../../../src/backend/runtime/workers/worker-sign-in-hold.js";
import { BrowserLoginError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { UUID_5, UUID_7 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createWorkerDirectiveTestWorld } from "../../../support/helpers/backend/worker-directive-world.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { emergencyContactModule, personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { loopHarness, cleanup } = createWorkerDirectiveTestWorld();
afterEach(cleanup);

type Factory = WorkerLoopDependencies["sessionFactory"];

function refusingFactory(factory: Factory, refusal: () => Error): Factory {
  return {
    ...factory,
    open: async input => {
      const resource = await factory.open(input);
      return { ...resource, authentication: { authenticate: async () => { throw refusal(); } } };
    },
  };
}

async function twoMemberLoop(overrides: (deps: WorkerLoopDependencies) => Partial<WorkerLoopDependencies>) {
  const harness = await loopHarness();
  const { database } = harness.authority;
  database.authority.runs.enqueue(personLookupQueuedRun());
  database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_5, itemId: UUID_7 }));
  const loop = runWorkerLoop({
    ...harness.deps,
    descriptor: emergencyContactModule.descriptor,
    resolveExecution: () => ({ descriptor: personLookupDescriptor, stores: taskStoreRegistry }),
    ...overrides(harness.deps),
  });
  return { database, loop };
}

describe("a worker whose member fails sign-in", () => {
  it.each([
    { code: "UCPATH_SIGN_IN_FAILED", refusal: () => new BrowserLoginError("ucpath", "verify-landing", "synthetic refusal", { observedUrl: "https://ucpath.example/" }) },
    { code: "DUO_PROMPT_STALLED", refusal: () => new BrowserLoginError("ucpath", "duo-clearance", "synthetic stall", { observedUrl: "https://duo.example/", code: "DUO_PROMPT_STALLED" }) },
  ] as const)("stops claiming after a $code failure", async ({ code, refusal }) => {
    const { database, loop } = await twoMemberLoop(deps => ({ sessionFactory: refusingFactory(deps.sessionFactory, refusal) }));
    await assert.rejects(loop, error => error instanceof WorkerSignInHoldError && error.code === code && error.runId === RUN_ID);
    const failed = database.authority.runs.get(RUN_ID);
    assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
    assert.equal(database.authority.failures.get(failed.lifecycle.failureId ?? "")?.code, code);
    assert.equal(database.authority.runs.get(UUID_5)?.lifecycle.state, "queued", "the held worker claims no further member");
  });

  it("keeps claiming after a failure that is not a sign-in failure", async () => {
    const { loop } = await twoMemberLoop(() => ({
      browserScreenshotCapture: { capture: async ({ trigger }) => {
        if (trigger.kind === "task-point" && trigger.nodeId === "searching") throw new Error("synthetic required capture failure");
      } },
    }));
    assert.deepEqual((await loop).outcomes.map(({ state }) => state), ["failed", "failed"]);
  });
});
