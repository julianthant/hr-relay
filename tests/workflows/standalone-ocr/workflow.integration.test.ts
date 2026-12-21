import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { childWorkflowModuleOf, descriptorSetHash, workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { hostedOcrRun } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { buildOcrReviewSection } from "../../../src/backend/runs/queries/ocr-review.js";
import { previewPdfRun } from "../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { correctedOcrRecord } from "../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { ocrChildRetryAvailable, readOcrReviewAuthority } from "../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { authenticateRootRun } from "../../../src/backend/storage/sqlite/delegation-root-authority.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { ocrReviewDigest } from "../../../src/models/ocr/review.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { OcrCanonicalInputSchema } from "../../../src/models/workflows/ocr/input.js";
import { StandaloneOcrCanonicalValue, StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { reviewCommands } from "../../support/helpers/backend/ocr-review-input.js";
import { prepareReview } from "../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { sourceFixture, submittedPage } from "../../support/fixtures/ocr/source-pages.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function fixture(record: boolean, partial = false, savedRoster = false) {
  const parent = workflowModuleOf("standalone-ocr");
  const sample = submittedPage(sourceFixture(1).inputs[0], "Example, Alex").record;
  assert.ok(sample);
  const context = await prepareReview(world, {
    parent, ocrProviderAvailable: () => true, ...(partial ? { failSubscriptionPageOnce: 2 } : {}),
    ...(savedRoster ? { rosterSheets: "agreeing" } : {}),
    ...(record ? { subscriptionAnswers: savedRoster ? sample.answers
      : { ...sample.answers, "employee.name": { state: "absent", reason: "blank" } } } : {}),
  });
  const upload = await context.sources.upload({ actorId: "local-operator", fileName: "sample.pdf", mediaType: "application/pdf",
    bytes: new TextEncoder().encode("%PDF-1.7\nSynthetic renderer fixture\n%%EOF") });
  const image = await context.artifacts.put(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64"), { mediaType: "image/png" });
  const pages = partial ? [{ sourcePage: 1, image }, { sourcePage: 2, image }] : [{ sourcePage: 1, image }];
  context.rendered.value = { pageCount: pages.length, pages };
  const surface = parent.descriptor.surfaces.uploadRun;
  assert.ok(surface);
  const { submissions: [submission] } = previewPdfRun(surface, {
    files: [{ source: { artifact: upload.artifact, fileName: upload.fileName }, readingId: randomUUID() }], asOf: "", reviewer: "",
  }, { formType: "emergency-contact" });
  assert.ok(submission && typeof submission === "object" && !Array.isArray(submission));
  return { ...context, input: { ...submission, rosterMode: "none" }, submission, image, parent };
}

type Standalone = Awaited<ReturnType<typeof fixture>>;

function publicRecords({ database, harness, clock, canonical, resolve, parent }: Standalone, run: RunRecord) {
  const reader = canonical.lifecycle, { stateRoot } = harness.authority;
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash([parent.descriptor.contractFingerprint]), ledger: createTransactionHistory(database.authority),
    descriptors: { resolve } });
  const deps = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader,
    canonical: { reader, database, descriptors: { resolve } } });
  return () => {
    const section = buildOcrReviewSection(deps, run.envelope.runId);
    assert.ok(section.section === "review" && section.payload.ocr);
    return { ...section.payload, ocr: section.payload.ocr };
  };
}

function correctWithoutApproval(context: Standalone, run: RunRecord) {
  const { database: { authority }, canonical, clock } = context;
  const child = hostedOcrRun(authority, run);
  const publicRun = authority.runs.get(run.envelope.runId);
  assert.ok(child && publicRun?.lifecycle.state === "terminal" && publicRun.lifecycle.outcome === "done");
  const childId = child.envelope.runId;
  const read = publicRecords(context, run);
  const initial = read();
  assert.equal(initial.runId, childId);
  assert.equal(initial.ocr.revision.revision, authority.ocrReviews.latest(childId)?.revision);
  assert.ok(initial.ocr.editing?.state === "available");
  assert.equal(initial.ocr.approval, undefined);
  assert.deepEqual(initial.ocr.approvedSnapshots, []);
  const children = () => [run.envelope.runId, childId].map(owner => authority.runs.listChildren(owner).map(entry => entry.envelope.runId));
  const before = children();
  const [record] = initial.ocr.revision.records;
  assert.ok(record);
  const { revision } = initial.ocr.revision;
  const correction = (runId: string) => CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type: "correct-ocr-record",
    target: { runId, expectedRevision: revision },
    payload: correctedOcrRecord(initial, record.recordId, { "employee.name": "Example, Alex", "employee.employeeId": "10800000" }) });
  const misdirected = canonical.kernel.execute(correction(run.envelope.runId));
  assert.ok(misdirected.state === "rejected" && misdirected.code === "OCR_REVIEW_REFUSED");
  assert.equal(canonical.kernel.execute(correction(initial.runId)).state, "applied");
  assert.equal(canonical.kernel.execute(correction(initial.runId)).state, "conflict");
  const corrected = read();
  assert.equal(corrected.ocr.revision.revision, revision + 1);
  const name = corrected.ocr.revision.records[0]?.fields.answers.find(answer => answer.path === "employee.name");
  assert.ok(name?.state === "read" && name.raw === "Example, Alex");
  assert.deepEqual(corrected.ocr.revision.seed, initial.ocr.revision.seed);
  const correctedChild = authority.runs.get(childId);
  assert.ok(correctedChild && corrected.ocr.editing?.state === "available");
  assert.equal(corrected.ocr.editing.runVersion, correctedChild.version);
  assert.ok(corrected.ocr.editing.runVersion > initial.ocr.editing.runVersion);
  assert.equal(corrected.ocr.approval, undefined);
  const ready = authority.ocrReviews.latest(childId)?.records.find(entry => entry.recordId === record.recordId);
  assert.ok(ready && !ready.discarded && ready.assertedEid === "10800000");
  assert.deepEqual(ready.fields.blockingPaths, []);
  refuseApproval(context, publicRun, correctedChild, ready.recordId);
  assert.deepEqual(read(), corrected);
  assert.deepEqual(children(), before);
}

function refuseApproval(context: Standalone, publicRun: RunRecord, child: RunRecord, recordId: string) {
  const { database: { authority }, canonical } = context;
  const review = authority.ocrReviews.latest(child.envelope.runId);
  assert.ok(review);
  const approval = reviewCommands(context, child, []).approval([recordId]);
  assert.deepEqual(approval.payload.ocrApproval,
    { expectedRevision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: [recordId] });
  const retarget = (runId: string, expectedVersion: number) => CommandRequestSchema.parse({ ...approval, commandId: randomUUID(),
    target: { ...approval.target, runId, expectedVersion } });
  const attempts = [[CommandRequestSchema.parse(approval), "rejected"], [retarget(child.envelope.runId, child.version - 1), "conflict"],
    [retarget(publicRun.envelope.runId, publicRun.version), "rejected"], [retarget(publicRun.envelope.runId, publicRun.version - 1), "conflict"]] as const;
  for (const [attempt, state] of attempts) {
    const refused = canonical.kernel.execute(attempt);
    assert.equal(refused.state, state);
    if (refused.state === "rejected") assert.equal(refused.code, "invalid-state");
  }
  for (const run of [publicRun, child]) {
    assert.deepEqual(authority.runs.get(run.envelope.runId), run);
    assert.deepEqual(authority.gateResults.listByRun(run.envelope.runId), []);
    assert.deepEqual(authority.ocrReviews.snapshots(run.envelope.runId), []);
    assert.deepEqual(authority.writeIntents.listByRun(run.envelope.runId), []);
  }
}

it("standalone-ocr/no-roster-review — starts through the dashboard plan and binds a private review-only OCR child to the actual parent", async () => {
  const context = await fixture(true);
  const { canonical, database, input, image, parent } = context;
  const { authority } = database;
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  const { rosterMode, roster, rosterChoice } = StandaloneOcrCanonicalValue.parse(run.input.parsed.value);
  assert.equal(rosterMode, "none");
  assert.equal(roster, null);
  assert.equal(rosterChoice, "not-required");
  assert.deepEqual(run.input.workbookReferences ?? [], []);
  const { command } = authenticateRootRun(authority, run);
  assert.equal(command.source, "dashboard");
  assert.equal(command.requestedBy, "local-operator");
  const result = await canonical.execute(run, new AbortController().signal);
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  const children = authority.runs.listChildren(run.envelope.runId);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.equal(child.envelope.workflow, childWorkflowModuleOf(parent.descriptor.id, "ocr").descriptor.id);
  assert.equal(child.envelope.parent?.runId, run.envelope.runId);
  assert.equal(hostedOcrRun(authority, run)?.envelope.runId, child.envelope.runId);
  const childInput = OcrCanonicalInputSchema.parse(child.input.parsed.value);
  assert.equal(childInput.approval, "review-only");
  assert.equal(childInput.roster, null);
  assert.deepEqual(childInput.document, StandaloneOcrInput.parse(input).document);
  const review = readOcrReviewAuthority(authority, canonical.lifecycle, child.envelope.runId);
  assert.ok(review);
  assert.equal(review.revision.sourceRunId, child.envelope.runId);
  assert.equal(review.revision.records.length, 1);
  assert.equal(review.revision.seed.review.roster, null);
  assert.equal(review.revision.seed.review.records[0]?.rosterMatch, null);
  assert.deepEqual(review.revision.seed.review.accounting.manifest.pages[0]?.image, image);
  assert.deepEqual(authority.gateResults.listByRun(child.envelope.runId), []);
  assert.deepEqual(authority.ocrReviews.snapshots(child.envelope.runId), []);
  assert.deepEqual(authority.writeIntents.listByRun(run.envelope.runId), []);
  correctWithoutApproval(context, run);
});

it("standalone-ocr/saved-roster-match — captures the selected roster and enriches the review from its matched row", async () => {
  const { canonical, database, roster, workbooks, submission, image, parent } = await fixture(true, false, true);
  assert.ok(roster);
  const expectedVersion = workbooks.read(roster.libraryId).version;
  const run = canonical.start(parent.descriptor, submission, { dryRun: false, workbookReferences: [
    { entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion },
  ] });
  const result = await canonical.execute(run, new AbortController().signal);
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  const { authority } = database;
  const child = hostedOcrRun(authority, run);
  assert.ok(child);
  const { roster: captured, approval } = OcrCanonicalInputSchema.parse(child.input.parsed.value);
  assert.ok(captured);
  assert.equal(captured.workbookId, roster.libraryId);
  assert.equal(captured.workbookVersion, expectedVersion);
  assert.equal(approval, "review-only");
  const review = readOcrReviewAuthority(authority, canonical.lifecycle, child.envelope.runId);
  assert.ok(review);
  const { accounting, records } = review.revision.seed.review;
  assert.equal(records.length, 1);
  const [record] = records;
  const row = captured.rows.find(row => row.name === "Example, Alex");
  assert.ok(row?.eid);
  assert.equal(record.assertedEid, null);
  assert.equal(record.rosterMatch?.matchedEid, row.eid);
  assert.deepEqual(record.lookup, { state: "required", name: row.name, eid: row.eid });
  assert.deepEqual(accounting.manifest.pages[0]?.image, image);
  assert.deepEqual(authority.ocrReviews.snapshots(child.envelope.runId), []);
});

it("standalone-ocr/roster-admission — requires the selected roster version and refuses caller-supplied release", async () => {
  const { canonical, database, roster, workbooks, input, submission, parent } = await fixture(false);
  assert.ok(roster);
  const pick = { entry: 1, libraryId: roster.libraryId, sheetId: "people",
    expectedVersion: workbooks.read(roster.libraryId).version };
  const start = (submission: unknown, workbookReferences = [pick]) =>
    canonical.start(parent.descriptor, submission, { dryRun: false, workbookReferences });
  assert.throws(() => start({ ...input, approval: "release" }, []), /input-invalid/u);
  assert.throws(() => start({ ...input, rosterChoice: "required" }, []), /input-invalid/u);
  assert.throws(() => start(input), /capability-unavailable/u);
  assert.throws(() => start({ ...input, rosterMode: "saved" }, []), /capability-unavailable/u);
  assert.throws(() => start({ ...input, rosterMode: "saved" }, [{ ...pick, expectedVersion: pick.expectedVersion + 1 }]),
    /capability-unavailable/u);
  assert.deepEqual(database.authority.runs.listByWorkflow(parent.descriptor.id), []);
  const { roster: captured } = StandaloneOcrCanonicalValue.parse(start(submission).input.parsed.value);
  assert.ok(captured);
  assert.equal(captured.workbookId, pick.libraryId);
  assert.equal(captured.workbookVersion, pick.expectedVersion);
});

it("standalone-ocr/blank-document — fails a blank document while retaining the original page reading", async () => {
  const { canonical, database, input, parent } = await fixture(false);
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  const signal = new AbortController().signal;
  await canonical.execute(run, signal);
  const { authority } = database;
  const child = hostedOcrRun(authority, run);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  assert.equal(authority.failures.get(child.lifecycle.failureId)?.code, "OCR_NO_REVIEWABLE_RECORDS");
  const [page] = authority.runs.listChildren(child.envelope.runId);
  assert.ok(page?.lifecycle.state === "terminal" && page.lifecycle.outcome === "done");
  const { run: settled } = await canonical.execute(run, signal);
  assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
});

it("standalone-ocr/page-recovery — retains successful pages and refreshes Records only from the current failed page replacement", async () => {
  const context = await fixture(true, true);
  const { canonical, database, input, parent, resolve, clock, ocrCalls } = context;
  const { authority } = database;
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  const signal = new AbortController().signal;
  await canonical.execute(run, signal);
  const settled = await canonical.execute(run, signal);
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "done");
  const child = hostedOcrRun(authority, run);
  assert.ok(child);
  const original = authority.ocrReviews.latest(child.envelope.runId);
  assert.ok(original);
  assert.deepEqual(original.seed.review.pages.map(page => page.disposition), ["record", "failed"]);
  const failed = authority.runs.listChildren(child.envelope.runId).find(page => page.lifecycle.state === "terminal" && page.lifecycle.outcome === "failed");
  assert.ok(failed);
  assert.equal(ocrChildRetryAvailable(authority, canonical.lifecycle, failed, resolve), true);
  const retry = { commandId: randomUUID(), family: "run", type: "retry", requestedBy: "local-operator", source: "run-detail",
    requestedAt: clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: failed.version } };
  assert.equal(canonical.kernel.execute(retry).state, "applied");
  const replacement = authority.runs.listChildren(child.envelope.runId).find(page => page.envelope.retryOf === failed.envelope.runId);
  assert.ok(replacement);
  assert.equal((await canonical.step(run, signal)).run.envelope.runId, replacement.envelope.runId);
  assert.equal((await canonical.step(run, signal)).run.envelope.runId, child.envelope.runId);
  const current = authority.ocrReviews.latest(child.envelope.runId);
  assert.ok(current);
  assert.equal(current.revision, original.revision + 1);
  assert.deepEqual(current.seed.review.accounting.outcomes[0], original.seed.review.accounting.outcomes[0]);
  assert.deepEqual(current.seed.review.pages.map(page => page.disposition), ["record", "record"]);
  assert.equal(ocrCalls(), 3);
  assert.deepEqual(authority.ocrReviews.snapshots(child.envelope.runId), []);
  const refreshed = authority.runs.get(child.envelope.runId);
  assert.ok(refreshed?.lifecycle.state === "terminal" && refreshed.lifecycle.outcome === "done");
  const finished = authority.runs.get(run.envelope.runId);
  assert.ok(finished?.lifecycle.state === "terminal" && finished.lifecycle.outcome === "done");
  assert.deepEqual(finished.completion, settled.run.completion);
  const records = publicRecords(context, run)();
  assert.equal(records.runId, child.envelope.runId);
  assert.equal(records.ocr.revision.revision, current.revision);
  assert.deepEqual(records.ocr.editing, { state: "available", runVersion: refreshed.version });
  correctWithoutApproval(context, run);
});

it("standalone-ocr/cancel — cascades a dashboard cancellation to the private OCR child", async () => {
  const { canonical, database, input, parent, clock, ocrCalls } = await fixture(true);
  const { authority } = database;
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  const { outcome } = await canonical.step(run, new AbortController().signal);
  assert.equal(outcome.state, "yielded-delegation");
  const child = hostedOcrRun(authority, run);
  const pending = authority.runs.get(run.envelope.runId);
  assert.ok(child && pending);
  assert.equal(canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: clock.now().toISOString(),
    target: { runId: pending.envelope.runId, expectedVersion: pending.version } }).state, "applied");
  const stopped = authority.runs.get(child.envelope.runId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "cancelled");
  assert.equal(ocrCalls(), 0);
  assert.deepEqual(authority.ocrReviews.snapshots(child.envelope.runId), []);
});
