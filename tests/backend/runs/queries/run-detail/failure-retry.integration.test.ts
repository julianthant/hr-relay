import { createOnboardingWriteWorld } from "../../../../support/helpers/backend/onboarding-write-world.js";
import { UCPATH_HIRE_PROOF_EXAMPLE } from "../../../../../src/models/ui/ucpath-hire.js";
import { projectCandidates } from "../../../../../src/backend/runs/projections/read-model/notification-view.js";
import { projectEvent } from "../../../../../src/rules/notifications/notification-content.js";
import { readEarlierSave } from "../../../../../src/backend/runtime/execution/run-execution-write.js";
import type { AnyWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { withTriggersDropped } from "../../../../support/fixtures/storage/predecessor-worker-custody.js";
import { attemptingIntentFixture } from "../../../../support/helpers/backend/write-sequencer-intent.js";
import { fenceWriteFixture } from "../../../../support/helpers/write-fence-fixture.js";
import { releaseSeededWriteOwners } from "../../../../support/helpers/timeline-write-fixture.js";
import { queueEarlierSave, earlierSaveOf, earlierSaveBlocksRetry } from "../../../../../src/backend/runs/queries/run-detail/failure-retry.js";
import { UcpathCreateHire } from "../../../../../src/models/systems/ucpath/create-hire.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildReceiptFailureSection } from "../../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { FailureRecordSchema } from "../../../../../src/models/trust/failure.js";
import { ErrorCodeSchema, RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { testAdmittedWorker, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { WriteFixtureCommit, WRITE_FIXTURE_EID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID } from "../../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureParallelDescriptor as descriptor, writeFixtureQueuedRun } from "../../../../support/fixtures/write-sequencer-descriptors.js";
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
  assert.ok(intent.status === "parked");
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

type DetailHarness = Pick<Harness, "database" | "clock" | "profile"> & { descriptor?: AnyWorkflowDescriptor };

function served({ database, clock, profile, descriptor: workflow = descriptor }: DetailHarness, runId: string, change: (deps: RunDetailQueryDeps) => RunDetailQueryDeps = deps => deps) {
  const reader = testRunService(database, clock);
  const descriptors = { resolve: () => workflow };
  const projection = createOperatorProjection({ database, reader, descriptors, workerBaseline: "on-use", clock, stateRoot: profile.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: workflow.contractFingerprint,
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

const damagedWorld = createParkedWriteRoundTripTestWorld(options => writeFixtureQueuedRun({ ...options, itemId: options?.runId }));
afterEach(damagedWorld.cleanup);

it.each([
  ["parked", false], ["attempting", false], ["parked", true], ["attempting", true],
] as const)("keeps a damaged %s save on another item private, preview %s", async (status, dryRun) => {
  const h = await damagedWorld.roundTrip(descriptor, undefined, descriptor);
  const fence = attemptingIntentFixture(randomUUID());
  testAdmittedWorker(h.database, h.clock, { path: h.profile.path, workflow: descriptor.id, poolIndex: 2, browserSystems: ["ucpath"] });
  h.enqueue(fence.intent.runId);
  assert.equal(fenceWriteFixture(h.database, fence).state, "fenced");
  if (status === "parked") releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  const { writeIntents, failures } = h.database.authority;
  const id = fence.intent.writeIntentId;
  assert.equal(writeIntents.get(id)?.status, status);
  const secret = "private-synthetic-quill-6721";
  using raw = new DatabaseSync(h.profile.path);
  const setCreatedAt = (value: string) => withTriggersDropped(raw, ["write_intents"], () => {
    const update = raw.prepare("UPDATE write_intents SET payload_json=json_remove(payload_json, ?), created_at=? WHERE id=?");
    assert.equal(update.run(`$."${secret}"`, value, id).changes, 1);
  });
  try {
    withTriggersDropped(raw, ["write_intents"], () => {
      const result = raw.prepare("UPDATE write_intents SET payload_json=json_set(payload_json, ?, 1) WHERE id=?").run(`$."${secret}"`, id);
      assert.equal(result.changes, 1);
    });
    assert.throws(() => writeIntents.get(id), new RegExp(secret, "u"));
    const runId = randomUUID();
    assert.throws(() => readEarlierSave(WriteFixtureCommit.id, () => writeIntents.listUnresolved()),
      (error: unknown) => error instanceof Error && error.message.includes("EARLIER_SAVE_UNREADABLE") && error.cause === undefined && !error.message.includes(secret));
    assert.throws(() => h.enqueue(runId, 1, undefined, dryRun),
      (error: unknown) => error instanceof Error && error.message === "restore-write-fence-record-invalid" && error.cause === undefined);
    assert.equal(h.database.authority.runs.get(runId), undefined);
    assert.deepEqual(h.world.events, []);
    setCreatedAt(secret);
    assert.throws(() => writeIntents.get(id), /write_intents-row-created_at-mismatch/u);
    h.enqueue(runId, 1, undefined, dryRun);
    const [outcome] = (await h.resume()).outcomes;
    assert.ok(outcome?.state === "failed" && outcome.runId === runId, JSON.stringify(outcome));
    const [failure] = failures.listByRun(runId);
    assert.ok(failure);
    assert.equal(failure.code, "EARLIER_SAVE_UNREADABLE");
    assert.equal(failure.earlierWriteIntentId, id);
    assert.deepEqual(failure.debug?.causes, []);
    assert.equal(failure.transient, false);
    const output = served(h, runId);
    assert.equal(output.retry, undefined);
    assert.equal(output.decision?.earlierRun, undefined);
    assert.equal(failure.writeState, "not-attempted");
    assert.equal(failure.action, undefined);
    assert.match(output.decision?.context ?? "", /Ask support/u);
    const published = JSON.stringify([failure, h.logs(), h.spans(), output]);
    assert.equal(published.includes(secret), false);
    assert.doesNotMatch(published, /write_intents-row-created_at-mismatch/u);
    assert.deepEqual(h.world.events, []);
  } finally {
    setCreatedAt(fence.intent.createdAt);
    if (status === "attempting") releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  }
});

it("keeps a settled non-hire eligible for Retry after its owner was deleted", async () => {
  const h = await roundTrip(descriptor, undefined, descriptor);
  await h.park(false);
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "committed");
  const reader = testRunService(h.database, h.clock);
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run);
  const failure = { code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), earlierWriteIntentId: intent.writeIntentId };
  assert.equal(reader.delete({ runId: WRITE_FIXTURE_RUN_ID, expectedVersion: run.version, commandId: randomUUID() }).state, "deleted");
  const shown = earlierSaveOf({ database: h.database, reader }, failure);
  assert.equal(shown?.state, "settled");
  assert.equal(shown.run, undefined);
  assert.equal(earlierSaveBlocksRetry(shown), false);
  const { authority } = h.database;
  const writeIntents = { ...authority.writeIntents, get: () => ({ ...intent, status: "attempting" as const }) };
  const database = { authority: { ...authority, writeIntents }, withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database) };
  const uncertain = earlierSaveOf({ database, reader }, failure);
  assert.equal(uncertain?.state, "unavailable");
  assert.equal(uncertain.run, undefined);
  assert.equal(earlierSaveBlocksRetry(uncertain), true);
  assert.equal(uncertain.sentence, "Relay could not check the earlier run. Ask support to check the save.");
});

it("never lists saves or reads plans for Queue rows naming earlier hires", async () => {
  const { harness, intent } = await waitingSave();
  const { failure } = await refusedRun(harness, false);
  const { authority } = harness.database;
  const calls: string[] = [];
  const writeIntents = {
    ...authority.writeIntents,
    get: () => {
      calls.push("get");
      return intent;
    },
    listBySystem: () => {
      calls.push("system");
      return [intent];
    },
    listUnresolved: () => {
      calls.push("unresolved");
      return [intent];
    },
  };
  const runCheckpoints = { ...authority.runCheckpoints, listByRunNodeAttempt: () => {
    calls.push("plans");
    return [];
  } };
  const database = { authority: { ...authority, writeIntents, runCheckpoints }, withAuthorityReadSnapshot: harness.database.withAuthorityReadSnapshot.bind(harness.database) };
  const reader = testRunService(harness.database, harness.clock);
  for (let index = 0; index < 20; index++) {
    const row = queueEarlierSave({ database, reader }, { ...failure, taskId: UcpathCreateHire.id });
    assert.equal(row.blocksRetry, true);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(queueEarlierSave({ database, reader }, failure), { runId: WRITE_FIXTURE_RUN_ID, blocksRetry: false });
  assert.deepEqual(calls, ["get"]);
});

const hireWorld = createOnboardingWriteWorld({ hireOnly: true });
afterEach(hireWorld.cleanup);

it.each([false, true])("keeps a damaged observed hire proof private on same-key reuse, preview %s", async dryRun => {
  const { kind: _kind, source: _source, ...row } = UCPATH_HIRE_PROOF_EXAMPLE;
  const h = await hireWorld.harness({}, { rows: [row] });
  await h.run();
  const { writeIntents, failures } = h.database.authority;
  const [save] = writeIntents.listBySystem("ucpath", "recorded");
  assert.ok(save?.status === "observed-present");
  const secret = "invented-private-nested-quill";
  const raw = new DatabaseSync(h.path);
  try {
    withTriggersDropped(raw, ["write_intents"], () => {
      const update = raw.prepare("UPDATE write_intents SET payload_json=json_set(payload_json, ?, 1) WHERE id=?");
      assert.equal(update.run(`$.observedProof.value."${secret}"`, save.writeIntentId).changes, 1);
    });
  } finally {
    raw.close();
  }
  const damaged = writeIntents.get(save.writeIntentId);
  assert.ok(damaged?.status === "observed-present");
  assert.throws(() => UcpathCreateHire.writeSafety.completion.proofSchema.parse(damaged.observedProof.value), new RegExp(secret, "u"));
  const run = await h.run(dryRun);
  const { runId } = run.envelope;
  const [failure] = failures.listByRun(runId);
  assert.ok(failure);
  assert.equal(failure.code, "EARLIER_HIRE_UNREADABLE");
  assert.equal(failure.earlierWriteIntentId, save.writeIntentId);
  assert.deepEqual(failure.debug?.causes, []);
  assert.equal(failure.transient, false);
  const { observations } = projectCandidates([{ run, failures: [failure], receipt: undefined }], [], false);
  const notice = observations.find(({ event }) => event.kind === "run-failed");
  assert.ok(notice);
  const detail = served({ ...h, descriptor: h.descriptor }, runId);
  assert.equal(detail.retry, undefined);
  assert.match(detail.decision?.context ?? "", /^Relay could not read earlier hire history\. Ask support to repair it before starting this hire again\./u);
  assert.equal(JSON.stringify([failure, h.logs(), h.spans(), notice, projectEvent(notice.event), detail]).includes(secret), false);
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 0);
});

it("preserves the SQLite error code when an earlier save query fails", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.throws(() => readEarlierSave(UcpathCreateHire.id, () => database.prepare("SELECT * FROM missing_saves").get()), { code: "ERR_SQLITE_ERROR" });
  } finally {
    database.close();
  }
});
