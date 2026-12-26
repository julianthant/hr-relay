import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createProjectionDependencies } from "../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { notificationProjection } from "../../../src/backend/runs/projections/notification-list.js";
import { runStatePresentation } from "../../../src/backend/runs/projections/run-state-presentation.js";
import { NotificationRecordSchema } from "../../../src/models/notifications/notifications.js";
import { notificationRecordOf } from "../../support/helpers/backend/dashboard-evidence-seeds.js";
import { cleanup, fixture, reopenReview } from "../../support/helpers/backend/onbase-import-world.js";

afterEach(cleanup);

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Review = Pick<Fixture, "command" | "approval">;

function addedClaim(f: Fixture, review: Review, sourcePage: number) {
  const { kernel } = f.canonical;
  const { target, ...request } = review.command("discard-ocr-record", 1);
  const pages = [{ pageKind: "emergency-contact", sourcePage }];
  assert.equal(kernel.execute({ ...request, target, type: "add-ocr-record", payload: { pages } }).state, "applied");
  const revision = f.database.authority.ocrReviews.latest(target.runId);
  const added = revision?.records.at(-1);
  const employee = revision?.records[1];
  assert.ok(added?.provenance && employee?.assertedEid);
  const { recordId } = added;
  const payload = { recordId, fields: employee.fields, assertedEid: employee.assertedEid };
  assert.equal(kernel.execute({ ...review.command("correct-ocr-record", 2), payload }).state, "applied");
  assert.equal(kernel.execute({ ...review.command("restore-ocr-record", 3), payload: { recordId } }).state, "applied");
  return payload;
}

function assertHeld(f: Fixture, review: Review, recordId: string) {
  const command = review.approval([recordId]);
  const { runId, gateId } = command.target;
  const { ocrReviews, gateResults, runs } = f.database.authority;
  const result = f.canonical.kernel.execute(command);
  assert.ok(result.state === "rejected" && result.code === "OCR_REVIEW_REFUSED");
  assert.deepEqual(ocrReviews.snapshots(runId), []);
  assert.equal(gateResults.get(`${runId}:${gateId}`), undefined);
  assert.equal(runs.get(runId)?.lifecycle.state, "parked-gate");
}

it("holds a single selected claimant until the competing extracted record is discarded", async () => {
  const f = await fixture();
  const added = addedClaim(f, f, 1);
  const first = f.review.records[0];
  assert.ok(first);
  assertHeld(f, f, added.recordId);
  assertHeld(f, f, first.recordId);
  assert.equal(f.canonical.kernel.execute(f.command("discard-ocr-record", 4)).state, "applied");
  assert.equal(f.canonical.kernel.execute(f.approval([added.recordId])).state, "applied");
  assert.equal(f.filing.imports(), 0);
});

it("checks the moved operator claim at its current page and releases the vacated page", async () => {
  const f = await fixture();
  const added = addedClaim(f, f, 2);
  const payload = { ...added, pages: [{ pageKind: "emergency-contact", sourcePage: 1 }] };
  assert.equal(f.canonical.kernel.execute({ ...f.command("correct-ocr-record", 4), payload }).state, "applied");
  const [first, second] = f.review.records;
  assert.ok(first && second);
  assertHeld(f, f, first.recordId);
  assert.equal(f.canonical.kernel.execute(f.approval([second.recordId])).state, "applied");
});

it("holds a replacement for another employee after the same upload was filed", async () => {
  const f = await fixture();
  const first = f.review.records[0];
  assert.ok(first);
  assert.equal(f.canonical.kernel.execute(f.approval([first.recordId])).state, "applied");
  await f.canonical.execute(f.parentRun, new AbortController().signal);
  assert.equal(f.filing.imports(), 1);
  const next = await reopenReview(f);
  const added = addedClaim(f, next, 1);
  assert.equal(f.canonical.kernel.execute(next.command("discard-ocr-record", 4)).state, "applied");
  assertHeld(f, next, added.recordId);
  assert.deepEqual(f.database.authority.runs.listChildren(next.restart.envelope.runId).map(run => run.envelope.workflow), ["ocr"]);
  assert.equal(f.filing.imports(), 1);
});

it("rejects an assertion that conflicts with the record after resolving a roster choice", async () => {
  const f = await fixture(false, false, "conflicting");
  assert.deepEqual(f.review.seed.review.roster?.rows.map(row => row.name), ["Example, Alexander", "Example, Jamie"]);
  assert.equal(f.review.seed.review.records[0]?.rosterMatch?.mismatch, "name-eid-conflict");
  const first = f.review.records[0];
  const roster = f.review.seed.review.roster?.rows[1];
  assert.ok(first && roster?.eid);
  const payload = { recordId: first.recordId, fields: first.fields, assertedEid: roster.eid };
  assert.equal(f.canonical.kernel.execute({ ...f.command("correct-ocr-record", 1), payload }).state, "rejected");
  assert.deepEqual(f.database.authority.ocrReviews.latest(f.run.envelope.runId), f.review);
  assert.deepEqual(f.database.authority.ocrReviews.snapshots(f.run.envelope.runId), []);
});

it("keeps the PDF filename, employee name and ID out of parent and filing failure notices", async () => {
  const f = await fixture();
  const first = f.review.records[0];
  assert.ok(first);
  f.filing.next.page = { noMatch: true };
  assert.equal(f.canonical.kernel.execute(f.approval([first.recordId])).state, "applied");
  await f.canonical.execute(f.parentRun, new AbortController().signal);
  const child = f.children().find(run => run.envelope.workflow === "onbase");
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  const { database, canonical, resolve, clock } = f;
  const deps = createProjectionDependencies({ database, lifecycle: canonical.lifecycle, descriptors: { resolve } })();
  for (const [seed, run] of [f.parentRun, child].entries()) {
    const notice = NotificationRecordSchema.parse({ ...notificationRecordOf({ seed: seed + 1, title: "Failed", lastSeenAt: run.updatedAt }),
      links: [{ kind: "run", runId: run.envelope.runId }] });
    const wire = notificationProjection(notice, clock.nowMs(), deps);
    assert.ok(wire.kind === "notification" && wire.context.state === "workflow-only");
    assert.doesNotMatch(JSON.stringify(wire), /\.pdf|Avery|Example|10800000/iu);
  }
  assert.equal(runStatePresentation(f.parentRun, database.authority.runStateFacts).admission?.title, "Emergency Contact PDF");
});
