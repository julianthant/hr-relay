import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { createOnboardingWriteWorld } from "../../support/helpers/backend/onboarding-write-world.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { manualFinish } from "../../../src/backend/runs/decisions/decision-catalog.js";
import { refuseOpenSubjectWrite } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import { UCPATH_HIRE_PROOF_EXAMPLE, ucpathHireKey } from "../../../src/models/ui/ucpath-hire.js";
import { RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { earlierSaveOf } from "../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { EidSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";

const world = createOnboardingWriteWorld({ hireOnly: true });
afterEach(world.cleanup);
type Harness = Awaited<ReturnType<typeof world.harness>>;
const submits = (h: Harness) => h.hire.events.filter(event => event === "commit:hire").length;
const failureCodes = (h: Harness, run: Awaited<ReturnType<Harness["run"]>>) =>
  h.database.authority.failures.listByRun(run.envelope.runId).map(({ code }) => code);
const corrected = (h: Harness) => ({ ...h.example, hirePosition: "87654321" });
const { kind: _kind, source: _source, ...finding } = UCPATH_HIRE_PROOF_EXAMPLE;
const concurrentEmplId = EidSchema.parse("10000001");

function writePlan(h: Harness, run: Awaited<ReturnType<Harness["run"]>>) {
  const checkpoints = h.database.authority.runCheckpoints.listByRunNodeAttempt({ workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId, runId: run.envelope.runId, attempt: run.envelope.attempt, nodeId: "write-plan" });
  assert.equal(checkpoints.length, 1);
  const [checkpoint] = checkpoints;
  assert.ok(checkpoint);
  const plan = OnboardingReadWritePlan.output.parse(checkpoint.output.value);
  assert.ok(checkpoint.provenance.every(fact => fact.source === "derived"));
  return plan;
}

describe("one hire Submit per person", () => {
  it("keeps every hire parked after Not saved", () => {
    const entries = descriptorRuntimeNodes(workflowModuleOf("onboarding").descriptor).filter(node => node.kind === "transaction" && node.commit.uses.id === "ucpath/create-hire");
    assert.deepEqual(entries.map(node => "onAbsence" in node ? node.onAbsence : undefined), ["stay-parked", "stay-parked"]);
  });

  it("submits a normal first hire exactly once", async () => {
    const h = await world.harness({}, {});
    const planNode = descriptorRuntimeNodes(h.descriptor).find(node => node.id === "write-plan");
    assert.ok(planNode?.kind === "task");
    assert.deepEqual(planNode.dependsOn, ["hire-input"]);
    const run = await h.run();
    assert.deepEqual(failureCodes(h, run), []);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
    const [source] = h.database.authority.runCheckpoints.listByRunNodeAttempt({ workflowId: run.envelope.workflow,
      itemId: run.envelope.itemId, runId: run.envelope.runId, attempt: run.envelope.attempt, nodeId: "hire-input" });
    assert.ok(source);
    assert.ok(source.provenance.length > 0);
    assert.ok(source.provenance.every(fact => fact.source === "live"));
    const plan = writePlan(h, run);
    assert.equal(plan.hire.employee.email, h.example.email);
    assert.equal(plan.hire.employee.effectiveDate, h.example.startDate);
    assert.deepEqual(h.driver.events, []);
    assert.equal(submits(h), 1);
    assert.deepEqual(h.database.authority.writeIntents.listBySystem("ucpath", "unresolved"), []);
  });

  it("refuses a corrected hire of the person while an earlier Submit is unresolved", async () => {
    const h = await world.harness({}, { submitFailure: new Error("synthetic lost hire response") });
    await h.run();
    const second = await h.run(false, corrected(h));
    assert.equal(submits(h), 1);
    assert.deepEqual(failureCodes(h, second), ["EARLIER_SAVE_UNRESOLVED"]);
    const [failure] = h.database.authority.failures.listByRun(second.envelope.runId);
    assert.ok(failure);
    const earlier = earlierSaveOf({ database: h.database, reader: testRunService(h.database, h.clock) }, failure);
    assert.ok(earlier?.state === "waiting");
    assert.equal(earlier.next, "Check both people in UCPath. If they differ, file the intended hire there. If they match, answer the earlier save.");
  });

  it("refuses a concurrent hire of the person while a new hire Submit is unresolved", async () => {
    const h = await world.harness({}, { submitFailure: new Error("synthetic lost hire response") });
    await h.run();
    const second = await h.run(false, { ...corrected(h), concurrentEmplId });
    assert.equal(submits(h), 1);
    assert.deepEqual(failureCodes(h, second), ["EARLIER_SAVE_UNRESOLVED"]);
  });

  it("refuses while an earlier save of the person may be tried again", async () => {
    const h = await world.harness({}, { submitFailure: new Error("synthetic lost hire response") });
    const run = await h.run();
    const { authority } = h.database;
    const [parked] = authority.writeIntents.listBySystem("ucpath", "unresolved");
    assert.ok(parked?.status === "parked");
    assert.equal(parked.runId, run.envelope.runId);
    const { hire, comments } = writePlan(h, run);
    const original = UcpathCreateHire.input.parse({ ...hire, comments, profileId: "900001" });
    assert.equal(ucpathHireKey(original), parked.idempotencyKey);
    const changed = UcpathCreateHire.input.parse({ ...original,
      employee: { ...original.employee, email: "corrected@example.test", effectiveDate: "09/12/2026" } });
    assert.notEqual(changed.employee.email, original.employee.email);
    assert.notEqual(changed.employee.effectiveDate, original.employee.effectiveDate);
    assert.notEqual(ucpathHireKey(changed), parked.idempotencyKey);
    const { parkedCode: _code, message: _message, authorityReason: _reason, recheck: _recheck, ...base } = parked;
    const retryable = WriteIntentRecordSchema.parse({ ...base, status: "retryable", resolvedAt: parked.updatedAt,
      settlement: { state: "operator-confirmed-absent", writeIntentId: parked.writeIntentId, generation: parked.generation,
        operator: LOCAL_OPERATOR_ACTOR_ID, confirmedAt: parked.updatedAt } });
    const repositories = { ...authority, writeIntents: { listBySystem: () => [retryable] } };
    for (const commitInput of [changed, original]) {
      assert.throws(() => refuseOpenSubjectWrite(repositories,
        { commitContract: UcpathCreateHire, commitInput, system: "ucpath", key: ucpathHireKey(commitInput) }),
      error => error instanceof TaskError && error.code === "EARLIER_SAVE_UNRESOLVED" && error.earlierWriteIntentId === parked.writeIntentId
        && error.message === "[ucpath/create-hire] EARLIER_SAVE_UNRESOLVED: An earlier save for this person is not settled, so Relay will not submit another one.");
    }
    assert.equal(submits(h), 1);
  });

  it("tells the operator what to do after an ended hire save", () => {
    assert.equal(manualFinish("ucpath/create-hire"), "Check both people in UCPath. If they differ, file the intended hire there. If they match, file only a missing hire.");
  });

  it("submits one hire when two hire requests for the same person both passed admission", async () => {
    let nested = false;
    const h: Harness = await world.harness({}, { beforeStage: async () => {
      if (nested) return;
      nested = true;
      await h.run(false, corrected(h), undefined, 2);
    } });
    const outer = await h.run();
    assert.equal(submits(h), 1);
    assert.deepEqual(failureCodes(h, outer), ["EARLIER_SAVE_NOT_REVIEWED"]);
  });

  it("refuses a saved hire of the person again after a corrected name and date when UCPath does not show the first", async () => {
    const h = await world.harness({}, {});
    const first = await h.run();
    h.hire.rows.length = 0;
    h.driver.profiles.length = 0;
    h.driver.records.length = 0;
    const second = await h.run(false, { ...h.example, firstName: "Corrected", expectedName: `Corrected ${h.example.lastName}`, startDate: "09/12/2026" });
    assert.equal(submits(h), 1);
    const [failure] = h.database.authority.failures.listByRun(second.envelope.runId);
    assert.ok(failure);
    assert.equal(failure.code, "EARLIER_SAVE_NOT_REVIEWED");
    const reader = testRunService(h.database, h.clock);
    const earlier = earlierSaveOf({ database: h.database, reader }, failure);
    assert.ok(earlier?.state === "ended");
    assert.equal(earlier.run?.runId, first.envelope.runId);
    assert.equal(`${earlier.sentence} ${earlier.next}`, "Check the earlier transaction in UCPath. "
      + "File by hand only if this is a different hire and no earlier save is still open.");
  });

  it("refuses a corrected first name and email after the run of the saved hire was deleted", async () => {
    const h = await world.harness({}, {});
    const { envelope: { runId }, version } = await h.run();
    const service = new RunRecordService({ database: h.database, clock: h.clock, ids: { uuid: randomUUID },
      publishQueued: () => { throw new Error("deletion must not publish"); } });
    assert.equal(service.delete({ runId, commandId: randomUUID(), expectedVersion: version }).state, "deleted");
    h.hire.rows.length = 0;
    const second = await h.run(false, { ...h.example, firstName: "Corrected", expectedName: `Corrected ${h.example.lastName}`, email: "corrected@example.test" });
    assert.equal(submits(h), 1);
    assert.deepEqual(failureCodes(h, second), ["EARLIER_SAVE_NOT_REVIEWED"]);
    const [failure] = h.database.authority.failures.listByRun(second.envelope.runId);
    assert.ok(failure);
    const shown = earlierSaveOf({ database: h.database, reader: service }, failure);
    assert.ok(shown?.state === "ended");
    assert.equal(shown.run, undefined);
    assert.equal(shown.sentence, "Check the earlier transaction in UCPath.");
    assert.equal(shown.next, "File by hand only if this is a different hire and no earlier save is still open.");
  });

  it("keeps concurrent Submit on hold after an operator reviews the earlier saved hire", async () => {
    const h = await world.harness({}, {});
    await h.run();
    const [row] = h.hire.rows;
    assert.ok(row);
    const second = await h.run(false, { ...corrected(h), concurrentEmplId, reviewedTransactionIds: [row.transactionId] });
    assert.deepEqual(failureCodes(h, second), ["UCPATH_CONCURRENT_HIRE_UNVERIFIED"]);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(second.envelope.runId), []);
    assert.equal(submits(h), 1);
  });

  it("stops before Submit with a clear text when UCPath shows another transaction that was not reviewed", async () => {
    const h = await world.harness({}, { rows: [{ ...finding, positionNumber: "87654321" }] });
    const run = await h.run();
    assert.equal(submits(h), 0);
    assert.deepEqual(failureCodes(h, run), ["TRANSACTION_NOT_REVIEWED"]);
  });

  it("submits one hire when the second run is admitted while the first waits to fence", async () => {
    const second: { run?: ReturnType<Harness["run"]> } = {};
    const reached = Promise.withResolvers<void>();
    const firstEnded = Promise.withResolvers<void>();
    const h: Harness = await world.harness({}, { beforeStage: async () => {
      if (second.run === undefined) return;
      reached.resolve();
      await firstEnded.promise;
    } }, async () => {
      if (second.run !== undefined || !h.hire.events.includes("prepare:hire:submit-enabled")) return;
      h.clock.advanceWall(1_000);
      second.run = h.run(false, corrected(h), undefined, 2);
      await Promise.race([reached.promise, second.run]);
    });
    const first = await h.run();
    firstEnded.resolve();
    assert.ok(second.run);
    const refused = await second.run;
    assert.deepEqual(failureCodes(h, first), []);
    assert.equal(submits(h), 1);
    assert.deepEqual(failureCodes(h, refused), ["EARLIER_SAVE_NOT_REVIEWED"]);
  });
});
