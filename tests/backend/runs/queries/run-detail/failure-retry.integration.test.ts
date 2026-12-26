import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildReceiptFailureSection } from "../../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { FailureRecordSchema } from "../../../../../src/models/trust/failure.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureParallelDescriptor as descriptor } from "../../../../support/fixtures/write-sequencer-descriptors.js";
import { createParkedWriteRoundTripTestWorld } from "../../../../support/helpers/backend/parked-write-round-trip-world.js";

const { cleanup, roundTrip, parkedIntent, resolutionCommand } = createParkedWriteRoundTripTestWorld();
type Harness = Awaited<ReturnType<typeof roundTrip>>;
afterEach(cleanup);

const SENTENCE = "An earlier run may already have saved this record.";
const LINK = { runId: WRITE_FIXTURE_RUN_ID, day: WRITE_FIXTURE_NOW.slice(0, 10) };

async function waitingSave() {
  const harness = await roundTrip(descriptor, undefined, descriptor);
  await harness.park();
  const intent = parkedIntent(harness.database);
  assert.equal(intent.status, "parked");
  return { harness, intent };
}

async function endEarlierRun(harness: Harness) {
  const intent = parkedIntent(harness.database);
  const run = harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(intent.status === "parked" && run);
  const target = { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  assert.equal(harness.kernel.execute(resolutionCommand("fail-read-back", target, {})).state, "applied");
  await harness.resume();
  assert.equal(harness.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "terminal");
}

async function refusedRun(harness: Harness, dryRun: boolean) {
  const runId = randomUUID();
  const events = harness.world.events.length;
  harness.enqueue(runId, 2, undefined, dryRun);
  const [outcome] = (await harness.resume()).outcomes;
  assert.ok(outcome?.state === "failed" && outcome.runId === runId, JSON.stringify(outcome));
  assert.deepEqual(harness.world.events.slice(events), []);
  const [failure] = harness.database.authority.failures.listByRun(runId);
  assert.ok(failure);
  return { runId, failure };
}

function served({ database, clock, profile }: Harness, runId: string, change: (deps: RunDetailQueryDeps) => RunDetailQueryDeps = deps => deps) {
  const reader = testRunService(database, clock);
  const descriptors = { resolve: () => descriptor };
  const projection = createOperatorProjection({ database, reader, descriptors, clock, stateRoot: profile.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const deps = createOperatorRunDetail({ database, projection, runReader: reader, stateRoot: profile.stateRoot,
    canonical: { database, reader, descriptors }, trust: { getFailure: id => database.authority.failures.get(id),
      countFailuresByFingerprint: () => 1, ensureReceipt: () => { throw new Error("unrequested receipt"); } } });
  const section = buildReceiptFailureSection(change(deps), runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  return section.payload.value;
}

describe.each([["real run", false], ["dry run", true]] as const)("a %s stopped by an earlier unresolved save", (_name, dryRun) => {
  it("records the earlier save by its ID and nothing about the employee", async () => {
    const { harness, intent } = await waitingSave();
    const { failure } = await refusedRun(harness, dryRun);
    assert.equal(failure.code, "EARLIER_SAVE_UNRESOLVED");
    assert.equal(failure.earlierWriteIntentId, intent.writeIntentId);
    assert.equal(failure.writeState, "not-attempted");
    assert.doesNotMatch(JSON.stringify(failure), new RegExp(WRITE_FIXTURE_EID, "u"));
    assert.deepEqual(parkedIntent(harness.database), intent);
  });

  it("asks for the answer in the earlier run while that save waits", async () => {
    const { harness } = await waitingSave();
    const { runId } = await refusedRun(harness, dryRun);
    const { decision, retry } = served(harness, runId);
    assert.equal(decision?.context, `${SENTENCE} Answer the save in that run, then retry.`);
    assert.deepEqual(decision.earlierRun, LINK);
    assert.ok(retry);
    assert.deepEqual(decision.options.map(({ id, hint }) => [id, hint]), [["retry", "This run saved nothing."]]);
  });

  it("asks to finish the record by hand and offers no Retry step once the earlier run has ended", async () => {
    const { harness } = await waitingSave();
    await endEarlierRun(harness);
    const { runId } = await refusedRun(harness, dryRun);
    const { decision, retry } = served(harness, runId);
    assert.equal(decision?.context, `${SENTENCE} Check and finish it in the target system. Relay cannot save this record again.`);
    assert.deepEqual(decision.earlierRun, LINK);
    assert.equal(retry, undefined);
    assert.deepEqual(decision.options, []);
  });
});

describe("the served text follows the earlier save", () => {
  it("drops Retry step when the earlier run ends after the refusal", async () => {
    const { harness } = await waitingSave();
    const { runId } = await refusedRun(harness, false);
    assert.ok(served(harness, runId).retry);
    await endEarlierRun(harness);
    assert.equal(served(harness, runId).retry, undefined);
  });

  it("serves no link when the earlier run is gone", async () => {
    const { harness } = await waitingSave();
    const { runId } = await refusedRun(harness, false);
    const { decision, retry } = served(harness, runId, deps => {
      const { canonical } = deps;
      assert.ok(canonical);
      return { ...deps, canonical: { ...canonical, reader: { ...canonical.reader, list: query => canonical.reader.list(query),
        read: id => id === WRITE_FIXTURE_RUN_ID ? { state: "absent", runId: RunIdSchema.parse(id) } : canonical.reader.read(id) } } };
    });
    assert.equal(decision?.earlierRun, undefined);
    assert.equal(decision?.context, `${SENTENCE} Check and finish it in the target system. Relay cannot save this record again.`);
    assert.equal(retry, undefined);
  });

  it("withholds Retry when hire history failed before a save could be identified", async () => {
    const { harness } = await waitingSave();
    const { runId, failure } = await refusedRun(harness, false);
    const { earlierWriteIntentId: _id, ...stored } = failure;
    const unreadable = FailureRecordSchema.parse({ ...stored, code: "EARLIER_HIRE_UNREADABLE" });
    const { decision, retry } = served(harness, runId, deps => {
      assert.ok(deps.trust);
      return { ...deps, trust: { ...deps.trust, getFailure: () => unreadable } };
    });
    assert.equal(retry, undefined);
    assert.equal(decision?.earlierRun, undefined);
    assert.match(decision?.context ?? "", /repair it before starting this hire again/u);
  });

  it("keeps the plain sentence and Retry step for a failure stored before the earlier save was recorded", async () => {
    const { harness } = await waitingSave();
    const { runId, failure } = await refusedRun(harness, false);
    const { earlierWriteIntentId: _id, ...stored } = failure;
    const older = FailureRecordSchema.parse({ ...stored, code: "TASK_UNHANDLED_FAILURE" });
    const { decision, retry } = served(harness, runId, deps => {
      assert.ok(deps.trust);
      return { ...deps, trust: { ...deps.trust, getFailure: () => older } };
    });
    assert.equal(decision?.context, undefined);
    assert.equal(decision?.earlierRun, undefined);
    assert.ok(retry);
  });
});
