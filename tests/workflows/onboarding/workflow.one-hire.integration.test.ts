import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createOnboardingWriteWorld } from "../../support/helpers/backend/onboarding-write-world.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";

const world = createOnboardingWriteWorld();
afterEach(world.cleanup);
type Harness = Awaited<ReturnType<typeof world.harness>>;
const submits = (h: Harness) => h.hire.events.filter(event => event === "commit:hire").length;
const failureCode = (run: Awaited<ReturnType<Harness["run"]>>) => run.lifecycle.state === "terminal" && "failure" in run.lifecycle.outcome
  ? run.lifecycle.outcome.failure.code : run.lifecycle.state;
const corrected = (h: Harness) => ({ ...h.example, email: "corrected@example.test", startDate: "09/12/2026" });
const concurrentEmplId = EidSchema.parse("10000001");

describe("one hire Submit per person", () => {
  it("keeps every hire parked after Not saved", () => {
    const entries = descriptorRuntimeNodes(workflowModuleOf("onboarding").descriptor).filter(node => node.kind === "transaction" && node.commit.uses.id === "ucpath/create-hire");
    assert.deepEqual(entries.map(node => "onAbsence" in node ? node.onAbsence : undefined), ["stay-parked", "stay-parked"]);
  });

  it("submits a normal first hire exactly once", async () => {
    const h = await world.harness({}, {});
    await h.run();
    assert.equal(submits(h), 1);
    assert.equal(h.database.authority.writeIntents.listOpenByTask("ucpath", "ucpath/create-hire").length, 0);
  });

  it("refuses a corrected hire of the person while an earlier Submit is unresolved", async () => {
    const h = await world.harness({}, { submitFailure: new Error("synthetic lost hire response") });
    await h.run();
    const second = await h.run(false, corrected(h));
    assert.equal(submits(h), 1);
    assert.equal(failureCode(second), "EARLIER_SAVE_UNRESOLVED");
  });

  it("refuses a concurrent hire of the person while a new hire Submit is unresolved", async () => {
    const h = await world.harness({}, { submitFailure: new Error("synthetic lost hire response") });
    await h.run();
    const second = await h.run(false, { ...corrected(h), concurrentEmplId });
    assert.equal(submits(h), 1);
    assert.equal(failureCode(second), "EARLIER_SAVE_UNRESOLVED");
  });

  it("submits one hire when a new hire and a concurrent hire both passed admission", async () => {
    let nested = false;
    const h: Harness = await world.harness({}, { beforeStage: async () => {
      if (nested) return;
      nested = true;
      await h.run(false, { ...corrected(h), concurrentEmplId }, undefined, 2);
    } });
    const outer = await h.run();
    assert.equal(submits(h), 1);
    assert.equal(failureCode(outer), "EARLIER_SAVE_UNRESOLVED");
  });
});
