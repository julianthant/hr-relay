import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_EID } from "../../../support/fixtures/write-sequencer-contracts.js";

const FIRST_EID = WRITE_FIXTURE_EID;
const SECOND_EID = "10812346";
const THIRD_EID = "10854321";
const OTHER_EID = "10123456";
const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

type Harness = Awaited<ReturnType<typeof sourceBoundHarness>>;

async function harness() {
  const h = await sourceBoundHarness();
  disposers.push(h.dispose);
  return h;
}

function command(h: Harness, type: "retry" | "delete", run: RunRecord) {
  return {
    commandId: h.ids.uuid(),
    requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator",
    source: "dashboard",
    family: "run" as const,
    type,
    target: { runId: run.envelope.runId, expectedVersion: run.version },
  };
}

async function fail(h: Harness, run: RunRecord, eid: string) {
  h.world.subjectEid = eid;
  h.world.probeResults.push(new Error("Synthetic read failure before the first fence"));
  assert.equal((await h.execute(run)).state, "failed");
  return h.fresh(run);
}

async function startFailed(h: Harness, eid: string) {
  return fail(h, h.start(h.proposal(undefined, undefined, false, { eid })), eid);
}

async function rerunFailed(h: Harness, source: RunRecord, eid: string) {
  return fail(h, h.start(h.proposal(h.fresh(source), undefined, false, { eid })), eid);
}

function retry(h: Harness, run: RunRecord) {
  const result = h.kernel.execute(command(h, "retry", h.fresh(run)));
  assert.equal(result.state, "applied");
  const next = h.database.authority.runs.listByItem({ workflow: run.envelope.workflow, itemId: run.envelope.itemId })
    .find(candidate => candidate.envelope.retryOf === run.envelope.runId);
  assert.ok(next);
  assert.equal(next.envelope.itemId, run.envelope.itemId);
  return next;
}

function remove(h: Harness, run: RunRecord) {
  assert.equal(h.kernel.execute(command(h, "delete", h.fresh(run))).state, "applied");
  assert.equal(h.database.authority.runs.get(run.envelope.runId), undefined);
}

function queueAbsence(h: Harness, eid: string) {
  const absence = absentProbeEvidence(h.clock.now().toISOString());
  h.world.probeResults.push({
    ...absence,
    evidence: { ...absence.evidence, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", `${eid}|fixture-termination`) },
  });
}

async function park(h: Harness, run: RunRecord, eid: string) {
  h.world.subjectEid = eid;
  queueAbsence(h, eid);
  h.world.afterCommitClickBeforeTaskSettlement = async () => {
    throw new Error("Synthetic lost save response");
  };
  assert.equal((await h.execute(run)).state, "parked-write");
  delete h.world.afterCommitClickBeforeTaskSettlement;
  const intent = h.database.authority.writeIntents.listByRun(run.envelope.runId)[0];
  assert.ok(intent);
  return intent.writeIntentId;
}

async function linkedPair(h: Harness, deleted: "none" | "first" | "second") {
  const first = await startFailed(h, FIRST_EID);
  const firstMiddle = await rerunFailed(h, first, THIRD_EID);
  const second = await startFailed(h, SECOND_EID);
  const secondMiddle = await rerunFailed(h, second, THIRD_EID);
  assert.notEqual(first.envelope.itemId, second.envelope.itemId);
  assert.equal(firstMiddle.envelope.itemId, secondMiddle.envelope.itemId);
  assert.equal(firstMiddle.envelope.sourceBound?.source.runId, first.envelope.runId);
  assert.equal(secondMiddle.envelope.sourceBound?.source.runId, second.envelope.runId);
  if (deleted === "first") remove(h, firstMiddle);
  if (deleted === "second") remove(h, secondMiddle);
  const firstRetry = retry(h, first);
  const id = await park(h, firstRetry, FIRST_EID);
  return { second, id };
}

it.each([
  { deleted: "none" as const },
  { deleted: "first" as const },
  { deleted: "second" as const },
])("stops a Retry of the second run while the first Retry save is unclear, deleted middle $deleted", async ({ deleted }) => {
  const h = await harness();
  const { second, id } = await linkedPair(h, deleted);
  const next = retry(h, second);
  h.world.events.length = 0;
  h.world.subjectEid = SECOND_EID;
  queueAbsence(h, SECOND_EID);
  const outcome = await h.execute(next);
  assert.equal(outcome.state, "failed");
  const [failure] = h.database.authority.failures.listByRun(next.envelope.runId);
  assert.ok(failure);
  assert.equal(failure.code, "EARLIER_SAVE_UNRESOLVED");
  assert.equal(failure.earlierWriteIntentId, id);
  assert.equal(h.world.events.some(event => event.startsWith("commit-click:")), false);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(next.envelope.runId), []);
});

it("does not stop an unrelated person while a linked save is unclear", async () => {
  const h = await harness();
  await linkedPair(h, "none");
  const other = h.start(h.proposal(undefined, undefined, false, { eid: OTHER_EID }));
  h.world.subjectEid = OTHER_EID;
  queueAbsence(h, OTHER_EID);
  assert.equal((await h.execute(other)).state, "done");
  assert.equal(h.database.authority.writeIntents.listByRun(other.envelope.runId)[0]?.status, "committed");
});
