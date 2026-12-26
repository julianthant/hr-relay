import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { childWorkflowModuleOf, descriptorSetHash, workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { CHATGPT_OCR_MODEL } from "../../../src/backend/processing/providers/chatgpt-ocr-adapter.js";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { resolveConfigWithProvenance } from "../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../src/backend/runs/commands/settings-service.js";
import { hostedOcrRun } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { buildOcrReviewSection } from "../../../src/backend/runs/queries/ocr-review.js";
import { buildReceiptFailureSection } from "../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { previewPdfRun } from "../../../src/dashboard/surfaces/run-start/run-start-pdfs.js";
import { correctedOcrRecord } from "../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { ocrChildRetryAvailable, readOcrReviewAuthority } from "../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { standaloneOcrRetryRefusal } from "../../../src/backend/runs/lifecycle/standalone-ocr-page-replay.js";
import { authenticateRootRun } from "../../../src/backend/storage/sqlite/delegation-root-authority.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { ocrReviewDigest } from "../../../src/models/ocr/review.js";
import { hostConfigFacts } from "../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH } from "../../../src/models/config/settings.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { FailureRecordSchema } from "../../../src/models/trust/failure.js";
import { OcrPageWorkflowInputSchema } from "../../../src/models/workflows/ocr-page/input.js";
import { bindOcrPageReading, OcrPageReadingSchema } from "../../../src/models/workflows/ocr/page-accounting.js";
import { OcrCanonicalInputSchema } from "../../../src/models/workflows/ocr/input.js";
import { StandaloneOcrCanonicalValue, StandaloneOcrInput } from "../../../src/models/workflows/standalone-ocr/input.js";
import { CommandRequestSchema, RunCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import type { RunId } from "../../../src/rules/identity/ids.js";
import { reviewCommands } from "../../support/helpers/backend/ocr-review-input.js";
import { prepareReview, type ReviewOptions } from "../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { sourceFixture, submittedPage } from "../../support/fixtures/ocr/source-pages.js";
const world = createRunExecutorTestWorld();
afterEach(world.cleanup);
async function fixture(record: boolean | readonly number[], partial = false, savedRoster = false, onSpan?: ReviewOptions["onSpan"]) {
  const parent = workflowModuleOf("standalone-ocr");
  const sample = submittedPage(sourceFixture(1).inputs[0], "Example, Alex").record;
  assert.ok(sample);
  const context = await prepareReview(world, {
    parent, subscriptionModel: CHATGPT_OCR_MODEL, ocrProviderAvailable: () => true, ...(partial ? { disconnectSubscriptionPageOnce: 2 } : {}),
    ...(savedRoster ? { rosterSheets: "agreeing" } : {}),
    ...(onSpan === undefined ? {} : { onSpan }),
    ...(typeof record === "boolean" ? {} : { recordPages: record }),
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
function operatorDetail({ database, harness, clock, canonical, resolve, parent, verifyOcrRerunPdf }: Standalone) {
  const reader = canonical.lifecycle, { stateRoot } = harness.authority;
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: descriptorSetHash([parent.descriptor.contractFingerprint]), ledger: createTransactionHistory(database.authority),
    descriptors: { resolve } });
  const { failures } = database.authority;
  return createOperatorRunDetail({ database, stateRoot, projection, runReader: reader,
    trust: { getFailure: failures.get, countFailuresByFingerprint: failures.countByFingerprint,
      ensureReceipt: () => { throw new Error("Unexpected receipt read"); } },
    canonical: { reader, database, descriptors: { resolve }, verifyOcrRerunPdf } });
}
function publicRecords(context: Standalone, run: RunRecord) {
  const deps = operatorDetail(context);
  return () => {
    const section = buildOcrReviewSection(deps, run.envelope.runId);
    assert.ok(section.section === "review" && section.payload.ocr);
    return { ...section.payload, ocr: section.payload.ocr };
  };
}
function servedRetry(deps: ReturnType<typeof operatorDetail>, run: RunRecord) {
  const section = buildReceiptFailureSection(deps, run.envelope.runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  const { retry, decision } = section.payload.value;
  assert.deepEqual(decision?.options.find(option => option.id === "retry")?.send,
    retry === undefined ? undefined : { via: "action", actionKey: retry.key });
  return retry;
}
function correctionDraft(page: ReturnType<ReturnType<typeof publicRecords>>, clock: Standalone["clock"], runId = page.runId) {
  const [record] = page.ocr.revision.records;
  assert.ok(record);
  return CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "ocr-review", type: "correct-ocr-record",
    target: { runId, expectedRevision: page.ocr.revision.revision },
    payload: correctedOcrRecord(page, record.recordId, { "employee.name": "Example, Alex", "employee.employeeId": "10800000" }) });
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
  const correction = (runId: RunId) => correctionDraft(initial, clock, runId);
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
function startWithSavedRoster({ canonical, roster, workbooks, submission, parent }: Standalone) {
  assert.ok(roster);
  const expectedVersion = workbooks.read(roster.libraryId).version;
  const run = canonical.start(parent.descriptor, submission, { dryRun: false, workbookReferences: [
    { entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion },
  ] });
  return { run, roster, expectedVersion };
}
it("standalone-ocr/saved-roster-match — captures the selected roster and enriches the review from its matched row", async () => {
  const context = await fixture(true, false, true);
  const { canonical, database, image } = context;
  const { run, roster, expectedVersion } = startWithSavedRoster(context);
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
  const context = await fixture(false), { canonical, database: { authority }, input, parent } = context;
  const run = canonical.start(parent.descriptor, input, { dryRun: false }), signal = new AbortController().signal;
  await canonical.execute(run, signal);
  const child = hostedOcrRun(authority, run);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
  assert.equal(authority.failures.get(child.lifecycle.failureId)?.code, "OCR_NO_REVIEWABLE_RECORDS");
  const [page] = authority.runs.listChildren(child.envelope.runId);
  assert.ok(page?.lifecycle.state === "terminal" && page.lifecycle.outcome === "done");
  const { run: settled } = await canonical.execute(run, signal);
  assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
  const original = retryWork(context);
  assert.equal(servedRetry(operatorDetail(context), settled), undefined);
  const refused = canonical.kernel.execute(retryCommand(context, settled));
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state" && /Rerun/u.test(refused.message), JSON.stringify(refused));
  assert.deepEqual(retryWork(context), original);
});
async function executeCompletedRetry({ canonical, database: { authority }, ocrCalls }: Standalone, retry: RunRecord, signal: AbortSignal) {
  const { run: finished, outcomes } = await canonical.execute(retry, signal);
  const failureCode = (id: string | undefined) => id === undefined ? undefined : authority.failures.get(id)?.code;
  const describe = ({ envelope, lifecycle }: RunRecord) => ({ workflow: envelope.workflow, state: lifecycle.state,
    ...(lifecycle.state === "terminal" ? { outcome: lifecycle.outcome, code: failureCode(lifecycle.failureId) } : {}) });
  assert.ok(finished?.lifecycle.state === "terminal" && finished.lifecycle.outcome === "done", JSON.stringify({
    run: finished === undefined ? null : describe(finished), ocrCalls: ocrCalls(),
    children: authority.runs.listChildren(retry.envelope.runId).map(reader => ({
      ...describe(reader), children: authority.runs.listChildren(reader.envelope.runId).map(describe),
    })),
    outcomes: outcomes.map(outcome => ({ state: outcome.state,
      ...(outcome.state === "failed" ? { code: failureCode(outcome.failureId) } : {}),
      ...(outcome.state === "parked-write" ? { code: outcome.code } : {}) })),
  }));
  return finished;
}
async function failedBlankSibling() {
  const context = await fixture([2], true);
  const { canonical, database: { authority }, input, parent, resolve, ocrCalls } = context;
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  const signal = new AbortController().signal;
  const pageOutcome = (await canonical.execute(run, signal)).outcomes.at(-1);
  const ocrOutcome = (await canonical.execute(run, signal)).outcomes.at(-1);
  const settled = await canonical.execute(run, signal);
  const failed = settled.run;
  assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed",
    JSON.stringify({ lifecycle: failed?.lifecycle, outcomes: [pageOutcome, ocrOutcome, ...settled.outcomes] }));
  const child = hostedOcrRun(authority, failed);
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  const pages = authority.runs.listChildren(child.envelope.runId);
  assert.equal(pages.length, 2);
  const blank = pages.find(page => page.lifecycle.state === "terminal" && page.lifecycle.outcome === "done");
  const failedPage = pages.find(page => page.lifecycle.state === "terminal" && page.lifecycle.outcome === "failed");
  assert.ok(blank && failedPage);
  assert.ok(pageOutcome?.state === "failed" && pageOutcome.runId === failedPage.envelope.runId);
  assert.ok(ocrOutcome?.state === "failed" && ocrOutcome.runId === child.envelope.runId);
  assert.equal(authority.ocrReviews.latest(child.envelope.runId), undefined);
  const original = authority.runResults.get(blank.envelope.runId);
  assert.ok(original);
  const { extraction } = OcrPageReadingSchema.parse(original.result.value);
  assert.equal(extraction.pageKind, "blank");
  assert.equal(extraction.record, null);
  assert.equal(ocrCalls(), 1);
  assert.equal(ocrChildRetryAvailable(authority, canonical.lifecycle, failedPage, resolve), false);
  return { context, signal, failed, child, blank, failedPage, original };
}
function retryCommand({ clock }: Standalone, run: RunRecord, expectedVersion: number = run.version) {
  return RunCommandRequestSchema.parse({ commandId: randomUUID(), family: "run", type: "retry", requestedBy: "local-operator", source: "run-detail",
    requestedAt: clock.now().toISOString(), target: { runId: run.envelope.runId, expectedVersion } });
}
function retryWork({ database: { authority }, ocrCalls }: Standalone) {
  return { runs: ["standalone-ocr", "ocr", "ocr-page"].map(workflow => authority.runs.listByWorkflow(workflow)), calls: ocrCalls() };
}
it.each(["missing", "unrelated", "stale", "unknown"] as const)("refuses public Standalone OCR Retry with a %s failure receipt", async scenario => {
  const { context: { database: { authority }, resolve }, failed, failedPage } = await failedBlankSibling();
  const failureId = failed.lifecycle.state === "terminal" ? failed.lifecycle.failureId : undefined;
  const pageFailureId = failedPage.lifecycle.state === "terminal" ? failedPage.lifecycle.failureId : undefined;
  assert.ok(failureId && pageFailureId);
  const failure = authority.failures.get(failureId), pageFailure = authority.failures.get(pageFailureId);
  assert.ok(failure && pageFailure);
  const receipts = {
    missing: undefined,
    unrelated: FailureRecordSchema.parse({ ...pageFailure, failureId }),
    stale: FailureRecordSchema.parse({ ...failure, occurredAt: "2000-01-01T00:00:00.000Z" }),
    unknown: FailureRecordSchema.parse({ ...failure, writeState: "unknown", action: { operation: "commit" } }),
  };
  assert.equal(standaloneOcrRetryRefusal(authority, failed, resolve), undefined);
  const repositories = { ...authority, failures: { ...authority.failures, get: () => receipts[scenario] } };
  assert.deepEqual(standaloneOcrRetryRefusal(repositories, failed, resolve), { reason: "policy-refused" });
});
it.each(["current", "superseded"] as const)("requires Rerun for completed Standalone OCR with a %s roster revision", async revision => {
  const context = await fixture(true, false, true);
  const { canonical, workbooks, database: { authority } } = context;
  const { run, roster, expectedVersion } = startWithSavedRoster(context);
  const { run: completed } = await canonical.execute(run, new AbortController().signal);
  assert.ok(completed?.lifecycle.state === "terminal" && completed.lifecycle.outcome === "done");
  const runtime = authority.runtimeConfig.get();
  assert.ok(runtime);
  assert.equal(runtime.configFingerprint, completed.envelope.configFingerprint);
  if (revision === "superseded") {
    const original = workbooks.read(roster.libraryId);
    assert.equal(original.version, expectedVersion);
    const edited = structuredClone(original.workbook);
    edited.sheets[0].rows[1].cells[1].value = "Example, Robin";
    const updated = workbooks.save(roster.libraryId, original.version, edited);
    assert.equal(updated.version, expectedVersion + 1);
  }
  assert.deepEqual(authority.runtimeConfig.get(), runtime);
  const before = retryWork(context);
  const refused = canonical.kernel.execute(retryCommand(context, completed));
  assert.ok(refused.state === "rejected" && refused.code === "invalid-state", JSON.stringify(refused));
  assert.match(refused.message, /Rerun/u);
  assert.deepEqual(retryWork(context), before);
  const { projection } = operatorDetail(context);
  const row = projection.queueSurface(completed.envelope.runId);
  assert.ok(row);
  assert.ok(row.actions.some(action => action.kind === "navigation" && action.navigate.kind === "rerun"));
  assert.ok(row.actions.every(action => action.kind !== "command" || action.command !== "retry"));
});
function activateDifferentSettings({ database, clock }: Standalone, failed: RunRecord) {
  const { runtimeConfig } = database.authority;
  const before = runtimeConfig.get();
  assert.ok(before);
  const patch = { "actor.label": { set: "Synthetic OCR retry operator" } } as const;
  const unexpected = (): never => { throw new Error("Unexpected credential operation during ordinary Settings Apply"); };
  const settings = createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, hostConfigFacts({}), clock), {
    read: unexpected, acceptedAt: unexpected, ownsCommandId: unexpected, apply: unexpected,
    lastEntryWriters: unexpected, verifyReplay: unexpected,
  });
  const result = executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID }, settings }, {
    commandId: randomUUID(), family: "settings", type: "apply-settings", requestedAt: clock.now().toISOString(),
    requestedBy: "local-operator", source: "settings-surface", target: { expectedRevision: before.settingsRevision },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
  assert.equal(result.state, "applied", JSON.stringify(result));
  runtimeConfig.requireSettingsCurrent();
  const after = runtimeConfig.get();
  assert.ok(after);
  assert.equal(after.settingsRevision, before.settingsRevision + 1);
  assert.equal(before.configFingerprint, failed.envelope.configFingerprint);
  assert.notEqual(after.configFingerprint, failed.envelope.configFingerprint);
}
it.each(["before presentation", "after presentation"] as const)("refuses public Standalone OCR Retry after settings activate %s", async timing => {
  const { context, failed } = await failedBlankSibling();
  const detail = operatorDetail(context);
  const before = retryWork(context);
  const presented = timing === "after presentation" ? servedRetry(detail, failed) : undefined;
  if (timing === "after presentation") {
    assert.ok(presented?.command === "retry");
    assert.equal(presented.expectedVersion, failed.version);
  }
  activateDifferentSettings(context, failed);
  if (timing === "before presentation") assert.equal(servedRetry(detail, failed), undefined);
  const refused = context.canonical.kernel.execute(retryCommand(context, failed, presented?.expectedVersion));
  assert.ok(refused.state === "rejected" && refused.code === "schema-mismatch", JSON.stringify(refused));
  assert.equal(servedRetry(detail, failed), undefined);
  assert.deepEqual(retryWork(context), before);
});
it("retries the public Standalone OCR run when the successful page was blank and the failed page contains a record", async () => {
  const { context, signal, failed, child, blank, failedPage, original } = await failedBlankSibling();
  const { canonical, database: { authority }, parent, ocrCalls } = context;
  const detail = operatorDetail(context), before = retryWork(context);
  for (const privateRun of [failedPage, child]) {
    assert.equal(servedRetry(detail, privateRun), undefined);
    const refused = canonical.kernel.execute(retryCommand(context, privateRun));
    assert.ok(refused.state === "rejected" && refused.code === "RUN_CONTINUATION_REFUSED", JSON.stringify(refused));
  }
  assert.deepEqual(retryWork(context), before);
  const action = servedRetry(detail, failed);
  assert.ok(action?.command === "retry");
  assert.equal(action.expectedVersion, failed.version);
  const request = retryCommand(context, failed, action.expectedVersion), command = canonical.kernel.execute(request);
  assert.equal(command.state, "applied", JSON.stringify(command));
  assert.deepEqual(canonical.kernel.execute(request), { ...command, state: "already-applied" });
  const retry = authority.runs.listByWorkflow(parent.descriptor.id).find(attempt => attempt.envelope.retryOf === failed.envelope.runId);
  assert.ok(retry);
  assert.deepEqual(retry.input, failed.input);
  const finished = await executeCompletedRetry(context, retry, signal);
  const recovered = hostedOcrRun(authority, finished);
  assert.ok(recovered && recovered.envelope.runId !== child.envelope.runId);
  assert.equal(recovered.envelope.parent?.runId, retry.envelope.runId);
  assert.equal(recovered.envelope.retryOf, undefined);
  for (const run of [child, blank, failedPage]) assert.deepEqual(authority.runs.get(run.envelope.runId), run);
  const review = readOcrReviewAuthority(authority, canonical.lifecycle, recovered.envelope.runId);
  assert.ok(review);
  const { pages: recoveredPages, accounting: { outcomes: [replayedBlank] } } = review.revision.seed.review;
  assert.deepEqual(recoveredPages.map(page => page.disposition), ["blank", "record"]);
  assert.ok(replayedBlank?.state === "done");
  assert.ok(authority.timelineEvents.page({ runId: replayedBlank.runId, after: 0, limit: 1000 }).some(({ payload }) =>
    payload.kind === "checkpoint-replayed" && payload.checkpoint.nodeId === "read-page-reading" && payload.checkpoint.runId === blank.envelope.runId));
  assert.equal(review.revision.records.length, 1);
  assert.deepEqual(authority.runResults.get(blank.envelope.runId), original);
  assert.deepEqual(authority.ocrReviews.snapshots(recovered.envelope.runId), []);
  correctWithoutApproval(context, finished);
  assert.equal(ocrCalls(), 2, "Retry must read the failed page once and retain the successful blank reading");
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
  const read = publicRecords(context, run);
  const beforeRecovery = read();
  assert.equal(beforeRecovery.runId, child.envelope.runId);
  assert.equal(beforeRecovery.ocr.revision.revision, original.revision);
  const draft = correctionDraft(beforeRecovery, clock);
  const failed = authority.runs.listChildren(child.envelope.runId).find(page => page.lifecycle.state === "terminal" && page.lifecycle.outcome === "failed");
  assert.ok(failed);
  assert.equal(ocrChildRetryAvailable(authority, { read: id => canonical.lifecycle.read(id), verifyOcrRerunPdf: context.verifyOcrRerunPdf }, failed, resolve), true);
  const action = servedRetry(operatorDetail(context), failed);
  assert.ok(action);
  assert.equal(action.expectedVersion, failed.version);
  const retry = { commandId: randomUUID(), family: "run", type: action.command, requestedBy: "local-operator", source: "run-detail",
    requestedAt: clock.now().toISOString(), target: { runId: failed.envelope.runId, expectedVersion: action.expectedVersion } };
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
  assert.equal(ocrCalls(), 2);
  assert.deepEqual(authority.ocrReviews.snapshots(child.envelope.runId), []);
  const refreshed = authority.runs.get(child.envelope.runId);
  assert.ok(refreshed?.lifecycle.state === "terminal" && refreshed.lifecycle.outcome === "done");
  const finished = authority.runs.get(run.envelope.runId);
  assert.ok(finished?.lifecycle.state === "terminal" && finished.lifecycle.outcome === "done");
  assert.deepEqual(finished.completion, settled.run.completion);
  const records = read();
  assert.equal(records.runId, child.envelope.runId);
  assert.equal(records.ocr.revision.revision, current.revision);
  assert.deepEqual(records.ocr.editing, { state: "available", runVersion: refreshed.version });
  assert.equal(canonical.kernel.execute(draft).state, "conflict");
  assert.deepEqual(read(), records);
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
it.each(["extract", "read-page-reading"] as const)("retries a cancelled Standalone OCR after %s without another provider read", async nodeId => {
  const publicationHook: { onPublication?: (runId: string) => void } = {};
  const context = await fixture(true, false, false, event => {
    if (event.t === "span.ended" && event.kind === "task" && event.workflow === "ocr-page"
      && event.outcome === "done" && event.spanPath.includes(`/${nodeId}#`)) publicationHook.onPublication?.(event.runId);
  });
  const { canonical, database: { authority }, input, parent, clock, ocrCalls, resolve } = context;
  const run = canonical.start(parent.descriptor, input, { dryRun: false });
  let publication: { page: RunRecord; extractionId: string; cancellation: string } | undefined;
  publicationHook.onPublication = pageId => {
    const page = authority.runs.get(pageId), root = authority.runs.get(run.envelope.runId);
    if (page?.lifecycle.state !== "running" || root === undefined || authority.runResults.get(pageId) !== undefined) return;
    const checkpoint = authority.runCheckpoints.listByAttempt("ocr-page", page.envelope.itemId, nodeId, page.envelope.attempt)
      .find(row => row.runId === pageId && Number(row.claimGeneration) === Number(page.claimGeneration));
    if (checkpoint === undefined) return;
    const { extractionId } = nodeId === "extract" ? bindOcrPageReading(OcrPageWorkflowInputSchema.parse(page.input.parsed.value).page, checkpoint.output.value)
      : OcrPageReadingSchema.parse(checkpoint.output.value);
    assert.equal(authority.ocrExtractions.get(extractionId) === undefined, nodeId === "extract");
    const result = canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
      requestedBy: "local-operator", requestedAt: clock.now().toISOString(),
      target: { runId: root.envelope.runId, expectedVersion: root.version } });
    publication = { page, extractionId, cancellation: result.state };
  };
  const signal = new AbortController().signal;
  const execution = await canonical.execute(run, signal);
  assert.ok(publication?.page.lifecycle.state === "running" && publication.cancellation === "applied");
  assert.equal(execution.outcomes.at(-1)?.state, "abandoned");
  const runtime = authority.runtimeConfig.get();
  assert.ok(runtime);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = runtime;
  for (let turn = 0; turn < 2 && authority.runs.get(run.envelope.runId)?.lifecycle.state !== "terminal"; turn++) {
    const next = canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: parent.descriptor.id,
      workerId: publication.page.lifecycle.workerId, runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
    assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  }
  const cancelled = authority.runs.get(run.envelope.runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  const pageId = publication.page.envelope.runId;
  const stopped = authority.runs.get(pageId);
  assert.ok(stopped?.lifecycle.state === "terminal" && stopped.lifecycle.outcome === "cancelled");
  assert.equal(ocrCalls(), 1);
  const checkpoints = authority.runCheckpoints;
  const damaged = { ...authority, runCheckpoints: { ...checkpoints, listByAttempt: (...args: Parameters<typeof checkpoints.listByAttempt>) =>
    checkpoints.listByAttempt(...args).map(row => row.runId === pageId && row.nodeId === "extract" ? { ...row, provenance: [] } : row) } };
  assert.partialDeepStrictEqual(standaloneOcrRetryRefusal(damaged, cancelled, resolve), { reason: "illegal-transition", message: "Page 1 has no confirmed reading · Rerun" });
  const missingCompletion = { ...authority, runStateFacts: { ...authority.runStateFacts, list: (id: string) =>
    authority.runStateFacts.list(id).filter(({ fact }) => id !== pageId || fact.kind !== "step-finished"
      || !fact.execution.includes(`/${nodeId}#`)) } };
  const staleClaim = { ...authority, runStateFacts: { ...authority.runStateFacts, list: (id: string) =>
    authority.runStateFacts.list(id).filter(({ fact }) => id !== pageId || fact.kind !== "claimed") } };
  const missingArtifact = { ...authority, ocrExtractions: { ...authority.ocrExtractions, get: () => undefined } };
  for (const repositories of [missingCompletion, staleClaim, ...nodeId === "extract" ? [] : [missingArtifact]]) {
    assert.deepEqual(standaloneOcrRetryRefusal(repositories, cancelled, resolve), { reason: "policy-refused" });
  }
  const { projection } = operatorDetail(context);
  const action = () => projection.queueSurface(cancelled.envelope.runId)?.actions
    .find(candidate => candidate.kind === "command" && candidate.command === "retry");
  const served = action();
  assert.ok(served?.kind === "command" && served.command === "retry");
  assert.equal(served.expectedVersion, cancelled.version);
  const command = canonical.kernel.execute(retryCommand(context, cancelled, served.expectedVersion));
  assert.equal(command.state, "applied", JSON.stringify(command));
  const retry = authority.runs.listByWorkflow(parent.descriptor.id).find(attempt => attempt.envelope.retryOf === run.envelope.runId);
  assert.ok(retry);
  assert.deepEqual(retry.input, cancelled.input);
  assert.equal(action(), undefined);
  const active = canonical.kernel.execute(retryCommand(context, cancelled, served.expectedVersion));
  assert.partialDeepStrictEqual(active, { state: "rejected", code: "policy-refused" });
  const completed = await executeCompletedRetry(context, retry, signal);
  const document = hostedOcrRun(authority, completed);
  assert.ok(document);
  const [replayed] = authority.runs.listChildren(document.envelope.runId);
  assert.ok(replayed);
  const result = authority.runResults.get(replayed.envelope.runId);
  assert.ok(result);
  assert.equal(OcrPageReadingSchema.parse(result.result.value).extractionId, publication.extractionId);
  assert.ok(authority.timelineEvents.page({ runId: replayed.envelope.runId, after: 0, limit: 1000 }).some(({ payload }) =>
    payload.kind === "checkpoint-replayed" && payload.checkpoint.nodeId === nodeId && payload.checkpoint.runId === pageId));
  assert.equal(ocrCalls(), 1);
  assert.deepEqual(authority.runs.get(cancelled.envelope.runId), cancelled);
  assert.equal(action(), undefined);
  assert.partialDeepStrictEqual(canonical.kernel.execute(retryCommand(context, cancelled, served.expectedVersion)), { state: "rejected", code: "policy-refused" });
  activateDifferentSettings(context, cancelled);
  assert.equal(action(), undefined);
  assert.partialDeepStrictEqual(canonical.kernel.execute(retryCommand(context, cancelled, served.expectedVersion)), { state: "rejected", code: "schema-mismatch" });
});
