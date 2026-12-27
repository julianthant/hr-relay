import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ERROR_CATALOG } from "../../../src/models/failures/error-catalog.js";
import { deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";
import { afterEach, it } from "vitest";
import { createProjectionDependencies } from "../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { notificationProjection } from "../../../src/backend/runs/projections/notification-list.js";
import { runStatePresentation } from "../../../src/backend/runs/projections/run-state-presentation.js";
import { AuthorityDatabase } from "../../../src/backend/storage/sqlite/authority-database.js";
import { boundProfileCredentials } from "../../support/helpers/admission-fixture.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { NotificationRecordSchema } from "../../../src/models/notifications/notifications.js";
import { notificationRecordOf } from "../../support/helpers/backend/dashboard-evidence-seeds.js";
import { addedClaim, cleanup, fixture, reopenReview, replacement } from "../../support/helpers/backend/onbase-import-world.js";

afterEach(cleanup);

type Fixture = Awaited<ReturnType<typeof fixture>>;

function assertHeld(f: Pick<Fixture, "database" | "canonical">, command: ReturnType<Fixture["approval"]>) {
  const { runId, gateId } = command.target;
  const { ocrReviews, gateResults, runs } = f.database.authority;
  const result = f.canonical.kernel.execute(command);
  assert.ok(result.state === "rejected" && result.code === "OCR_REVIEW_REFUSED");
  assert.equal(result.message, ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  assert.deepEqual(ocrReviews.snapshots(runId), []);
  assert.equal(gateResults.get(`${runId}:${gateId}`), undefined);
  assert.equal(runs.get(runId)?.lifecycle.state, "parked-gate");
}

it("holds Emergency Contact filing when an operator adds a different employee to the same selected page", async () => {
  const f = await fixture(false, false, "emergency-contact");
  const added = addedClaim(f, f, 1);
  const first = f.review.records[0];
  assert.ok(first?.assertedEid);
  assert.notEqual(added.assertedEid, first.assertedEid);
  const { kernel } = f.canonical;
  assert.equal(kernel.execute(f.command("correct-ocr-record", 4)).state, "applied");
  const correction = f.command("correct-ocr-record", 5);
  assert.equal(kernel.execute({ ...correction, payload: { ...correction.payload, ...added } }).state, "applied");
  const selected = [first.recordId, added.recordId];
  assertHeld(f, f.approval(selected));
  assert.deepEqual(f.children().map(child => child.envelope.workflow), ["ocr"]);
  for (const system of ["ucpath", "onbase"]) assert.deepEqual(f.database.authority.writeIntents.listBySystem(system, "recorded"), []);
  assert.equal(f.filing.imports(), 0);

  const sameOwner = f.command("correct-ocr-record", 6);
  assert.equal(kernel.execute({ ...sameOwner, payload: { ...sameOwner.payload, recordId: added.recordId } }).state, "applied");
  assert.equal(kernel.execute(f.approval(selected)).state, "applied");
});

it("holds a single selected claimant until the competing extracted record is discarded", async () => {
  const f = await fixture();
  const added = addedClaim(f, f, 1);
  const first = f.review.records[0];
  assert.ok(first);
  assertHeld(f, f.approval([added.recordId]));
  assertHeld(f, f.approval([first.recordId]));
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
  assertHeld(f, f.approval([first.recordId]));
  assert.equal(f.canonical.kernel.execute(f.approval([second.recordId])).state, "applied");
});

function approveFirst(f: Fixture) {
  const first = f.review.records[0];
  assert.ok(first);
  assert.equal(f.canonical.kernel.execute(f.approval([first.recordId])).state, "applied");
}

async function assertReplacementHeld(f: Fixture) {
  const intents = () => f.database.authority.writeIntents.listBySystem("onbase", "recorded");
  const before = intents();
  assert.equal(before.length, 1);
  assert.equal(f.filing.imports(), 1);
  const { next, recordId } = await replacement(f);
  assertHeld(f, next.approval([recordId]));
  assert.deepEqual(f.database.authority.runs.listChildren(next.restart.envelope.runId).map(run => run.envelope.workflow), ["ocr"]);
  assert.deepEqual(intents(), before);
  assert.equal(f.filing.imports(), 1);
}

async function deletedFiling() {
  const f = await fixture();
  approveFirst(f);
  const { run } = await f.canonical.execute(f.parentRun, new AbortController().signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  assert.equal(f.filing.imports(), 1);
  const filing = f.children().find(child => child.envelope.workflow === "onbase");
  assert.ok(filing);
  const { commandId, requestedAt, requestedBy, source } = f.command("discard-ocr-record", 1);
  const result = f.canonical.kernel.execute({ commandId, requestedAt, requestedBy, source, family: "run", type: "delete",
    target: { runId: run.envelope.runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const { runs, writeIntents } = f.database.authority;
  assert.equal(runs.get(run.envelope.runId), undefined);
  assert.equal(runs.get(filing.envelope.runId), undefined);
  assert.deepEqual(writeIntents.listByRun(filing.envelope.runId).map(intent => intent.status), ["committed"]);
  const [intent] = writeIntents.listByRun(filing.envelope.runId);
  assert.ok(intent?.status === "committed");
  return { f, intent };
}

it.each(["shifted digest", "leading zero", "wrong owner", "wrong prefix", "wrong kind", "missing page", "trailing field", "invalid digest"] as const)(
  "refuses a retained import key with %s after deletion without exposing evidence", async fault => {
    const { f, intent } = await deletedFiling();
    const { workflowId, itemId, taskId, system, createdAt, completionProof, idempotencyKey: key } = intent;
    const digest = f.filing.document.sha256;
    const idempotencyKey = {
      "shifted digest": key.replace(digest, `extra|${digest}`), "leading zero": key.replace(/1$/u, "01"),
      "wrong owner": key.replace("10800000", "10800001").replace(/1$/u, "2"),
      "wrong prefix": key.replace("onbase:", "absent:"),
      "wrong kind": key.replace("emergency-contact", "other"), "missing page": key.slice(0, -2),
      "trailing field": `${key}|extra`, "invalid digest": key.replace(digest, "invalid"),
    }[fault];
    const { writeIntents, runs } = f.database.authority;
    const next = await reopenReview(f);
    const first = f.review.records[0];
    assert.ok(first);
    const added = writeIntents.recordObservedPresent({ workflowId, itemId, taskId, system, createdAt, updatedAt: createdAt,
      writeIntentId: randomUUID(), generation: 1, version: 1, status: "observed-present", observedProof: completionProof,
      observedAt: createdAt, idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest(system, idempotencyKey) });
    assert.equal(added.state, "recorded-observed-present");
    const before = writeIntents.listBySystem("onbase", "recorded");
    assertHeld(f, next.approval([first.recordId]));
    assert.deepEqual(runs.listChildren(next.restart.envelope.runId).map(child => child.envelope.workflow), ["ocr"]);
    assert.deepEqual(writeIntents.listBySystem("onbase", "recorded"), before);
    assert.equal(f.filing.imports(), 1);
  });

it.each(["standalone", "emergency-contact", "deleted"] as const)("holds a replacement after a %s filing of the same PDF", async owner => {
  if (owner === "deleted") {
    const { f } = await deletedFiling();
    await assertReplacementHeld(f);
    return;
  }
  const f = await fixture(false, false, owner === "emergency-contact" ? owner : undefined);
  if (owner === "emergency-contact") assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  approveFirst(f);
  const { run } = await f.canonical.execute(f.parentRun, new AbortController().signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  assert.equal(f.filing.imports(), 1);
  const { runs, writeIntents } = f.database.authority;
  const member = f.children().find(child => child.envelope.workflow === "emergency-contact-member");
  if (owner === "emergency-contact") assert.ok(member);
  const filing = runs.listChildren((member ?? run).envelope.runId).find(child => child.envelope.workflow === "onbase");
  assert.ok(filing);
  assert.deepEqual(writeIntents.listByRun(filing.envelope.runId).map(intent => intent.status), ["committed"]);
  await assertReplacementHeld(f);
});

it.each(["emergency-contact", "onbase-import"] as const)("holds the other approval when %s claims the page before filing", async first => {
  const f = await fixture(false, false, "emergency-contact");
  const { runs, ocrReviews, writeIntents } = f.database.authority;
  const { next, recordId } = await replacement(f);
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  const record = f.review.records[0];
  assert.ok(record);
  const contact = f.approval([record.recordId]);
  const standalone = next.approval([recordId]);
  const [accepted, refused] = first === "emergency-contact" ? [contact, standalone] as const : [standalone, contact] as const;
  assert.equal(f.canonical.kernel.execute(accepted).state, "applied");
  assertHeld(f, refused);
  assert.equal(ocrReviews.snapshots(accepted.target.runId).length, 1);
  for (const root of [f.parentRun, next.restart]) {
    assert.deepEqual(runs.listChildren(root.envelope.runId).map(child => child.envelope.workflow), ["ocr"]);
  }
  for (const system of ["ucpath", "onbase"]) assert.deepEqual(writeIntents.listBySystem(system, "recorded"), []);
  assert.equal(f.filing.imports(), 0);
});

it.each(["preview", "skip", "omitted"] as const)("leaves the page available during an Emergency Contact %s", async mode => {
  const f = await fixture(mode === "preview", false, mode === "preview" ? "emergency-contact" : mode);
  const { next, recordId } = await replacement(f);
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  approveFirst(f);
  assert.equal(f.canonical.kernel.execute(next.approval([recordId])).state, "applied");
  assert.deepEqual(f.database.authority.writeIntents.listBySystem("onbase", "recorded"), []);
  assert.equal(f.filing.imports(), 0);
});

it("holds the durable approval after interruption before any filing child starts", async () => {
  const f = await fixture(false, true);
  const { next, recordId } = await replacement(f);
  const command = next.approval([recordId]);
  approveFirst(f);
  assert.deepEqual(f.children().map(child => child.envelope.workflow), ["ocr"]);
  assert.equal(f.database.authority.ocrReviews.snapshots(f.run.envelope.runId).length, 1);
  await f.harness.manager.closeAll("worker-stop");
  f.database.close();
  const database = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 500, migrationOwner: "onbase-approval-restart" },
    { clock: f.clock, credentials: boundProfileCredentials(f.admission) });
  f.harness.authority.replaceClosedDatabase(database);
  const canonical = canonicalChildExecution(f.harness.deps, database, f.path, f.resolve);
  assertHeld({ canonical, database }, command);
  assert.deepEqual(database.authority.runs.listChildren(next.restart.envelope.runId).map(run => run.envelope.workflow), ["ocr"]);
  assert.deepEqual(database.authority.writeIntents.listBySystem("onbase", "recorded"), []);
  assert.equal(f.filing.imports(), 0);
});

it.each(["members", "emergency-contact"] as const)("holds a replacement while %s Import confirmation is unresolved", async owner => {
  const f = await fixture(false, owner === "members", owner === "emergency-contact" ? owner : undefined);
  if (owner === "emergency-contact") assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  f.filing.next.page = { lostClick: true };
  approveFirst(f);
  const result = await f.canonical.execute(f.parentRun, new AbortController().signal);
  assert.equal(result.outcomes.at(-1)?.state, "parked-write");
  assert.deepEqual(f.database.authority.writeIntents.listBySystem("onbase", "recorded").map(intent => intent.status), ["parked"]);
  await assertReplacementHeld(f);
});

it.each(["preview", "failure before save"])("allows reassignment after %s", async outcome => {
  const f = await fixture(outcome === "preview");
  if (outcome !== "preview") f.filing.next.page = { noMatch: true };
  approveFirst(f);
  const signal = new AbortController().signal;
  const first = await f.canonical.execute(f.parentRun, signal);
  if (outcome !== "preview") {
    assert.equal(first.outcomes.at(-1)?.state, "failed");
    await f.canonical.execute(f.parentRun, signal);
  }
  const filing = f.children().find(child => child.envelope.workflow === "onbase");
  assert.ok(filing?.lifecycle.state === "terminal");
  assert.equal(filing.lifecycle.outcome, outcome === "preview" ? "done" : "failed");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(filing.envelope.runId), []);
  const { next, recordId } = await replacement(f);
  assert.equal(f.canonical.kernel.execute(next.approval([recordId])).state, "applied");
  assert.equal(f.filing.imports(), 0);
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
