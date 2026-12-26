import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { stepProofModuleOf } from "../../../src/backend/app/registries/step-proof-modules.js";
import { workflowModuleOf, childWorkflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { readQueueRecordMembers } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { lifecycleCommandId } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { requireCurrentOcrSnapshot } from "../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { RunAbandonedError } from "../../../src/backend/runtime/execution/run-execution-outcome.js";
import { OcrReviewRecordSchema } from "../../../src/models/ocr/review-record.js";
import { runClaim, type RunRecord } from "../../../src/models/run/record.js";
import { terminalEvidenceResult } from "../../../src/models/run/result.js";
import type { WriteIntentRecord } from "../../../src/rules/write-safety/write-safety.js";
import { OnbaseImportInputSchema } from "../../../src/models/workflows/onbase-import/input.js";
import { ReadOnbaseImportResult } from "../../../src/models/workflows/onbase-import/read-result.js";
import { approvedOnbasePage } from "../../../src/models/workflows/onbase-import/approved-page.js";
import { reviewCommands } from "../../support/helpers/backend/ocr-review-input.js";
import { extractOnbasePage } from "../../../src/backend/systems/onbase/tasks/read-source-page.js";
import { SearchPersonOrgOutputSchema } from "../../../src/models/systems/ucpath/search-person-org.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../src/models/workflows/onbase/input.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { onbaseFilingFixture } from "../../support/helpers/backend/onbase-filing-fixture.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

const people = [
  { emplId: "10800000", name: "Example, Avery" },
  { emplId: "10800001", name: "Example, Riley" },
] as const;

function lookupDriver() {
  const refuseContact = () => { throw new Error("Standalone import reached a UCPath contact operation"); };
  return { ...healthyUcpathDriver(), readEmergencyContacts: refuseContact, stageEmergencyContact: refuseContact, saveEmergencyContact: refuseContact,
    async searchPersonOrg(input: Parameters<ReturnType<typeof healthyUcpathDriver>["searchPersonOrg"]>[0]) {
      const person = people.find(entry => input.kind === "by-name" ? entry.name === input.name : "emplId" in input && entry.emplId === input.emplId);
      assert.ok(person);
      const candidate = { ...person, department: "Housing Dining Hospitality", jobTitle: "Fixture employee", employeeStatus: "active", hdh: true,
        hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
      return SearchPersonOrgOutputSchema.parse({ results: [candidate], selection: { status: "resolved", selected: candidate, candidateEids: [person.emplId] } });
    },
  };
}

async function fixture(dryRun = false, proof = false) {
  const filing = await onbaseFilingFixture();
  let clock: Parameters<typeof filing.session>[0] = () => { throw new Error("Fixture clock unavailable"); };
  const parent = proof ? stepProofModuleOf("onbase-import-members") : workflowModuleOf("onbase-import");
  assert.ok(parent);
  const member = childWorkflowModuleOf("onbase-import", "onbase");
  const f = await world.fixture({
    parent, member, release: true, record: true, pageCount: 2, dryRun, documentBytes: filing.bytes,
    employeeIds: people.map(person => person.emplId), lookupNames: people.map(person => person.name),
    sessions: sessionFactoryHarness({ onbase: filing.session(() => clock()), ucpath: lookupDriver, crm: healthyCrmDriver }),
    onHarness: harness => { clock = () => harness.authority.clock; },
  });
  const { database, parentRun, run } = f;
  const children = () => database.authority.runs.listChildren(parentRun.envelope.runId);
  assert.deepEqual(children().map(child => child.envelope.workflow), ["ocr"]);
  assert.equal(filing.pages.length, 0);
  const review = database.authority.ocrReviews.latest(run.envelope.runId);
  assert.ok(review);
  assert.equal(review.records.length, 2);
  return { ...f, filing, children, review };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const signal = () => new AbortController().signal;
function approve(f: Fixture, ids?: readonly string[]) {
  assert.equal(f.canonical.kernel.execute(f.approval(ids)).state, "applied");
}
type Stepped = Awaited<ReturnType<Fixture["canonical"]["step"]>>;
const requestOf = (f: Fixture) => ({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" }) as const;
const versionOf = (run: RunRecord) => ({ runId: run.envelope.runId, expectedVersion: run.version });
const isOnbase = (run: RunRecord) => run.envelope.workflow === "onbase";
const isDone = (run: RunRecord) => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done";
const sourcePageOf = (run: RunRecord) => OnbaseWorkflowCanonicalInputSchema.parse(run.input.parsed.value).sourcePage;

function current(f: Fixture, runId: string) {
  const run = f.database.authority.runs.get(runId);
  assert.ok(run);
  return run;
}

function writeTarget(run: RunRecord, intent: Extract<WriteIntentRecord, { status: "parked" }>) {
  return { target: { ...versionOf(run), writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
    writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
  payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } };
}

function recordRows(f: Fixture, parent: RunRecord) {
  return f.database.withAuthorityReadSnapshot(() => readQueueRecordMembers(
    { repositories: f.database.authority, reader: f.canonical.lifecycle }, parent, f.children(), f.resolve));
}

function readAccounting(f: Fixture, run: RunRecord) {
  const { workflow, itemId, attempt, runId } = run.envelope;
  const checkpoint = f.database.authority.runCheckpoints.listByAttempt(workflow, itemId, "read-result", attempt).find(entry => entry.runId === runId);
  assert.ok(checkpoint);
  return ReadOnbaseImportResult.output.parse(checkpoint.output.value);
}

function receiptsOf(f: Fixture) {
  const filing = f.resolve("onbase");
  assert.ok(filing);
  return createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor, filing] });
}

async function reapprove(f: Fixture, ids?: readonly string[]) {
  const original = OnbaseImportInputSchema.parse(f.parentRun.input.raw);
  assert.ok(f.workbookReferences);
  const restart = f.canonical.start(f.root.descriptor, { ...original, roster: null, readingId: randomUUID() },
    { dryRun: false, workbookReferences: f.workbookReferences });
  const waiting = await f.canonical.execute(restart, signal());
  assert.equal(waiting.outcomes.at(-1)?.state, "parked-gate");
  const ocr = f.database.authority.runs.listChildren(restart.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(ocr);
  const review = f.database.authority.ocrReviews.latest(ocr.envelope.runId);
  assert.ok(review);
  assert.notEqual(review.seed.review.accounting.readingId, f.review.seed.review.accounting.readingId);
  assert.deepEqual(review.seed.review.accounting.manifest, f.review.seed.review.accounting.manifest);
  assert.deepEqual(review.records, f.review.records);
  assert.equal(f.canonical.kernel.execute(reviewCommands(f, ocr, f.readings).approval(ids)).state, "applied");
  return restart;
}

async function assertEachPageSavedOnce(f: Fixture, rows: readonly { bytes: Uint8Array }[]) {
  const pages = await Promise.all([1, 2].map(page => extractOnbasePage(f.filing.bytes, page)));
  const order = (values: readonly Uint8Array[]) => values.map(value => Buffer.from(value)).sort((left, right) => Buffer.compare(left, right));
  assert.deepEqual(order(rows.map(row => row.bytes)), order(pages));
}

it("onbase-import/approved-pages — files only the exact released PDF page through the child and retains its receipt", async () => {
  const f = await fixture();
  const selected = f.review.records[1];
  assert.ok(selected);
  approve(f, [selected.recordId]);
  const result = await f.canonical.execute(f.parentRun, signal());
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  assert.deepEqual(f.children().map(child => child.envelope.workflow).sort(), ["ocr", "onbase"]);
  const filed = f.children().find(child => child.envelope.workflow === "onbase");
  assert.ok(filed);
  const input = OnbaseWorkflowCanonicalInputSchema.parse(filed.input.parsed.value);
  assert.equal(input.ucpathId, selected.assertedEid);
  assert.equal(input.document.sha256, f.filing.document.sha256);
  assert.equal(input.sourcePage, 2);
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual(Buffer.from(f.filing.saved()[0]?.bytes ?? []), Buffer.from(await extractOnbasePage(f.filing.bytes, 2)));
  assert.equal(f.database.authority.writeIntents.listByRun(filed.envelope.runId)[0]?.status, "committed");
  const rows = recordRows(f, result.run);
  assert.deepEqual(rows?.members.map(row => row.statusLabel), ["Not approved", "Saved"]);
  assert.equal(rows?.members[1]?.target.runId, filed.envelope.runId);
});

it("onbase-import/restart — reapproves the exact page on a fresh run without filing twice", async () => {
  const f = await fixture();
  const selected = f.review.records[1];
  assert.ok(selected);
  approve(f, [selected.recordId]);
  const first = await f.canonical.execute(f.parentRun, signal());
  assert.ok(first.run?.lifecycle.state === "terminal" && first.run.lifecycle.outcome === "done");
  assert.equal(f.filing.imports(), 1);
  const filed = f.children().find(isOnbase);
  assert.ok(filed && isDone(filed));
  const receipts = receiptsOf(f);
  const originalReceipt = receipts.ensureReceipt(filed.envelope.runId);
  const { writeIntents } = f.database.authority;
  const originalIntents = writeIntents.listByRun(filed.envelope.runId);
  assert.deepEqual(originalIntents.map(intent => intent.status), ["committed"]);
  f.filing.next.page = { saved: f.filing.saved() };
  const restart = await reapprove(f, [selected.recordId]);
  const repeated = await f.canonical.execute(restart, signal());
  assert.ok(repeated.run?.lifecycle.state === "terminal" && repeated.run.lifecycle.outcome === "done");
  assert.equal(f.filing.imports(), 1);
  const filings = f.database.authority.runs.listChildren(restart.envelope.runId).filter(isOnbase);
  assert.equal(filings.length, 1);
  const [duplicate] = filings;
  assert.ok(duplicate && isDone(duplicate));
  assert.deepEqual(duplicate.input.parsed, filed.input.parsed);
  assert.deepEqual(writeIntents.listByRun(duplicate.envelope.runId), []);
  assert.deepEqual(writeIntents.listByRun(filed.envelope.runId), originalIntents);
  assert.deepEqual(receipts.ensureReceipt(filed.envelope.runId), originalReceipt);
});

it("onbase-import/dry-run — carries dry run from the PDF parent through approval and stops before Import", async () => {
  const f = await fixture(true);
  approve(f);
  const result = await f.canonical.execute(f.parentRun, signal());
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done");
  const filings = f.children().filter(child => child.envelope.workflow === "onbase");
  assert.equal(filings.length, 2);
  assert.ok(filings.every(child => child.envelope.dryRun));
  assert.ok(f.filing.pages.flatMap(page => page.actions).includes("upload"));
  assert.equal(f.filing.imports(), 0);
  assert.deepEqual(filings.flatMap(child => f.database.authority.writeIntents.listByRun(child.envelope.runId)), []);
});

it("refuses a delayed approval after the reviewed revision changes", async () => {
  const f = await fixture();
  const approval = f.approval();
  const revision = f.review.revision;
  assert.equal(f.canonical.kernel.execute(f.command("discard-ocr-record", revision)).state, "applied");
  const { runs, ocrReviews, gateResults } = f.database.authority;
  const { runId, gateId, expectedVersion } = approval.target;
  assert.equal(ocrReviews.latest(runId)?.revision, revision + 1);
  const current = runs.get(runId);
  assert.ok(current?.lifecycle.state === "parked-gate" && current.version > expectedVersion);
  const refusal = f.canonical.kernel.execute(approval);
  assert.ok(refusal.state === "conflict");
  assert.equal(refusal.currentVersion, current.version);
  assert.deepEqual(ocrReviews.snapshots(runId), []);
  assert.equal(gateResults.get(`${runId}:${gateId}`), undefined);
  assert.deepEqual(f.children().map(child => child.envelope.workflow), ["ocr"]);
  assert.equal(f.filing.pages.length, 0);
});

it("cancels the independent PDF run before approval without opening an OnBase session", async () => {
  const f = await fixture();
  const parent = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(parent);
  const approval = f.approval();
  const commandId = randomUUID();
  const cancelled = f.canonical.kernel.execute({ commandId, requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "cancel",
    reason: "The wrong PDF was attached.", target: { runId: parent.envelope.runId, expectedVersion: parent.version } });
  assert.equal(cancelled.state, "applied");
  const { ocrReviews, gateResults, runResults } = f.database.authority;
  const { runId, gateId, expectedVersion } = approval.target;
  const [ocr] = f.children();
  assert.deepEqual(f.children().map(child => child.envelope.workflow), ["ocr"]);
  assert.ok(ocr?.lifecycle.state === "terminal" && ocr.lifecycle.outcome === "cancelled" && ocr.version > expectedVersion);
  const refusal = f.canonical.kernel.execute(approval);
  assert.ok(refusal.state === "conflict");
  assert.equal(refusal.currentVersion, ocr.version);
  assert.deepEqual(ocrReviews.snapshots(runId), []);
  assert.equal(gateResults.get(`${runId}:${gateId}`), undefined);
  const result = runResults.get(parent.envelope.runId);
  assert.ok(result);
  const proof = terminalEvidenceResult(result);
  assert.ok(proof?.kind === "lifecycle-evidence" && proof.outcome === "cancelled");
  assert.equal(proof.commandId, lifecycleCommandId("operator-cancel", { commandId, runId: parent.envelope.runId }));
  const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor] });
  const receipt = receipts.ensureReceipt(parent.envelope.runId);
  assert.equal(receipt.result, "cancelled");
  assert.equal(receipt.actions.some(action => action.kind === "commit"), false);
  assert.equal(f.filing.pages.length, 0);
});

it("onbase-import/unknown — retains a parked lost acknowledgement with one Import and refuses a retry", async () => {
  const f = await fixture();
  f.filing.next.page = { lostClick: true };
  const selected = f.review.records[0];
  assert.ok(selected);
  approve(f, [selected.recordId]);
  const result = await f.canonical.execute(f.parentRun, signal());
  assert.equal(result.outcomes.at(-1)?.state, "parked-write");
  const parked = f.children().find(child => child.envelope.workflow === "onbase");
  assert.ok(parked?.lifecycle.state === "parked-write");
  const [intent] = f.database.authority.writeIntents.listByRun(parked.envelope.runId);
  assert.ok(intent?.status === "parked");
  const parent = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(parent);
  const rows = recordRows(f, parent);
  assert.equal(rows?.members[0]?.statusLabel, "Needs review");
  assert.equal(rows?.members[0]?.target.runId, parked.envelope.runId);
  const retry = f.canonical.kernel.execute({ ...requestOf(f), family: "run", type: "retry", target: versionOf(parked) });
  assert.equal(retry.state, "rejected");
  assert.equal(f.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  assert.equal(f.filing.imports(), 1);
});

async function partialFiling() {
  const f = await fixture();
  f.filing.next.onOpen = () => { f.filing.next.page = { noMatch: f.filing.pages.length > 0 }; };
  approve(f);
  const firstPass = await f.canonical.execute(f.parentRun, signal());
  assert.equal(firstPass.outcomes.at(-1)?.state, "failed");
  const parent = await f.canonical.execute(f.parentRun, signal());
  assert.ok(parent.run?.lifecycle.state === "terminal" && parent.run.lifecycle.outcome === "done");
  const members = f.children().filter(child => child.envelope.workflow === "onbase");
  assert.equal(members.length, 2);
  const verified = members.find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
  const failed = members.find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.ok(verified && failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
  return { f, parent: parent.run, verified, failed };
}

it("onbase-import/partial-failure — persists both settled outcomes in the parent accounting", async () => {
  const { f, parent, verified, failed } = await partialFiling();
  const accounting = readAccounting(f, parent);
  assert.deepEqual(accounting.members.map(member => [member.state, member.runId]), [
    ["done", verified.envelope.runId], ["failed", failed.envelope.runId],
  ]);
  const parentResult = f.database.authority.runResults.get(parent.envelope.runId);
  assert.ok(parentResult);
  assert.deepEqual(parentResult.result.value, accounting);
});

it("keeps the verified page and records the rejected sibling without filing proof", async () => {
  const { f, verified, failed } = await partialFiling();
  const { sourcePage } = OnbaseWorkflowCanonicalInputSchema.parse(verified.input.parsed.value);
  assert.ok(f.database.authority.runResults.get(verified.envelope.runId));
  assert.deepEqual(Buffer.from(f.filing.saved()[0]?.bytes ?? []), Buffer.from(await extractOnbasePage(f.filing.bytes, sourcePage)));
  const { runResults, writeIntents } = f.database.authority;
  const failedResult = runResults.get(failed.envelope.runId);
  assert.ok(failedResult);
  const failure = terminalEvidenceResult(failedResult);
  assert.ok(failure?.kind === "failed-evidence");
  const { lifecycle } = failed;
  assert.ok(lifecycle.state === "terminal" && lifecycle.outcome === "failed");
  assert.equal(failure.authorization.failureId, lifecycle.failureId);
  assert.deepEqual(writeIntents.listByRun(failed.envelope.runId), []);
  const [intent] = writeIntents.listByRun(verified.envelope.runId);
  assert.ok(intent?.status === "committed");
  const descriptor = f.resolve("onbase");
  assert.ok(descriptor);
  const receipts = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [descriptor] });
  const saved = receipts.ensureReceipt(verified.envelope.runId);
  const commits = saved.actions.filter(action => action.kind === "commit");
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.writeState, "verified");
  assert.equal(commits[0]?.proofRef, intent.bindingProof.proofId);
  assert.equal(commits[0]?.proved?.completion, "upload-verify");
  const refused = receipts.ensureReceipt(failed.envelope.runId);
  assert.equal(refused.result, "failed");
  assert.equal(refused.actions.some(action => action.kind === "commit"), false);
  assert.equal(f.filing.imports(), 1);
});

it("the registered OnBase members proof consumes its own approval and projects the selected page", async () => {
  const f = await fixture(false, true);
  const selected = f.review.records[0];
  assert.ok(selected?.assertedEid);
  f.filing.next.page = { saved: [{ id: "900001", eid: selected.assertedEid, bytes: await extractOnbasePage(f.filing.bytes, 1) }] };
  approve(f, [selected.recordId]);
  const result = await f.canonical.execute(f.parentRun, signal());
  assert.ok(result.run && isDone(result.run));
  const accounting = readAccounting(f, result.run);
  const snapshot = requireCurrentOcrSnapshot(f.database.authority, f.canonical.lifecycle, accounting.approval, f.resolve);
  assert.deepEqual(snapshot.selectedRecordIds, [selected.recordId]);
  assert.equal(accounting.members.length, 1);
  const [member] = accounting.members;
  assert.ok(member?.state === "done");
  assert.equal(member.output.disposition, "already-present");
  assert.deepEqual(f.children().filter(isOnbase).map(sourcePageOf), [1]);
  assert.ok(recordRows(f, current(f, f.parentRun.envelope.runId))?.members.some(row =>
    row.kind === "record" && row.record.recordId === selected.recordId && row.status === "done"));
  assert.equal(f.filing.imports(), 0);
});

it("onbase-import/ambiguous-page — refuses a substituted PDF or two approved people claiming the same original page", async () => {
  const f = await fixture();
  const { review } = f.review.seed;
  const [first, second] = f.review.records;
  assert.ok(first && second);
  const document = review.accounting.manifest.document;
  assert.ok(approvedOnbasePage(document, first, review, [first, second]));
  for (const invalid of [{ assertedEid: null }, { discarded: true }, { assertedEid: second.assertedEid }]) {
    assert.equal(approvedOnbasePage(document, { ...first, ...invalid }, review, [first]), undefined);
  }
  const another = await onbaseFilingFixture(1);
  assert.equal(approvedOnbasePage(another.document, first, review, [first]), undefined);
  const duplicate = OcrReviewRecordSchema.parse({ ...second, provenance: { kind: "operator-added", commandId: randomUUID(),
    createdAt: f.review.createdAt, pages: [{ pageKind: "emergency-contact", sourcePage: 1 }] } });
  assert.equal(approvedOnbasePage(document, first, review, [first, duplicate]), undefined);
});

async function stepUntilStopped(f: Fixture): Promise<Stepped> {
  for (let steps = 0; steps < 16; steps++) {
    const stepped = await f.canonical.step(f.parentRun, signal());
    if (stepped.outcome.state !== "done" && stepped.outcome.state !== "yielded-delegation") return stepped;
  }
  return assert.fail("The PDF run never stopped");
}

function settleCancellation(f: Fixture, { workerId }: Stepped["claim"]) {
  const active = f.database.authority.runtimeConfig.get();
  assert.ok(active);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  for (let steps = 0; current(f, f.parentRun.envelope.runId).lifecycle.state !== "terminal"; steps++) {
    assert.ok(steps < 8, "the PDF run must settle");
    const next = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.parentRun.envelope.workflow, workerId,
      runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
    assert.deepEqual(next, { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  }
}

function runTree(f: Fixture, run: RunRecord): RunRecord[] {
  return [run, ...f.database.authority.runs.listChildren(run.envelope.runId).flatMap(child => runTree(f, child))];
}

it("cancels every approved page while the first filing is open and imports nothing after the cancel", async () => {
  const f = await fixture();
  const cancel = () => f.canonical.kernel.execute({ ...requestOf(f), family: "run", type: "cancel",
    reason: "The wrong PDF was attached.", target: versionOf(current(f, f.parentRun.envelope.runId)) });
  let cancelled: ReturnType<typeof cancel> | undefined;
  f.filing.next.onOpen = () => { cancelled ??= cancel(); };
  approve(f);
  const stopped = await stepUntilStopped(f);
  assert.equal(cancelled?.state, "applied");
  assert.ok(isOnbase(stopped.run));
  assert.deepEqual(stopped.outcome, { state: "abandoned", runId: stopped.run.envelope.runId, reason: "cancelled" });
  settleCancellation(f, stopped.claim);
  const parent = current(f, f.parentRun.envelope.runId);
  const filings = f.children().filter(isOnbase);
  assert.equal(filings.length, 2);
  for (const run of [...filings, parent]) {
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", `${run.envelope.workflow} ${JSON.stringify(run.lifecycle)}`);
  }
  assert.deepEqual(runTree(f, parent).filter(run => run.lifecycle.state !== "terminal").map(run => run.envelope.workflow), []);
  assert.deepEqual(filings.flatMap(run => f.database.authority.writeIntents.listByRun(run.envelope.runId)), []);
  assert.deepEqual((await f.canonical.execute(f.parentRun, signal())).outcomes, []);
  assert.equal(f.filing.pages.length, 1);
  assert.equal(f.filing.imports(), 0);
  const receipts = receiptsOf(f);
  for (const run of [...filings, parent]) {
    const receipt = receipts.ensureReceipt(run.envelope.runId);
    assert.equal(receipt.result, "cancelled");
    assert.equal(receipt.actions.some(action => action.kind === "commit"), false);
  }
});

it("refiles only the failed page when the same PDF is reapproved after a partial failure", async () => {
  const { f, verified, failed } = await partialFiling();
  const initialSaved = f.filing.saved();
  const firstPassSessions = f.filing.pages.length;
  const persisted = () => f.filing.pages.slice(firstPassSessions).at(-1)?.saved ?? initialSaved;
  f.filing.next.onOpen = () => { f.filing.next.page = { saved: persisted(), filterSavedByEid: true }; };
  const { runResults, writeIntents, evidenceReceipts } = f.database.authority;
  const receipts = receiptsOf(f);
  const kept = { result: runResults.get(verified.envelope.runId), intents: writeIntents.listByRun(verified.envelope.runId) };
  const originalReceipt = receipts.ensureReceipt(verified.envelope.runId);
  const refusal = receipts.ensureReceipt(failed.envelope.runId);
  const failedResult = runResults.get(failed.envelope.runId);
  assert.ok(failedResult);
  assert.equal(refusal.result, "failed");
  assert.equal(refusal.actions.some(action => action.kind === "commit"), false);
  assert.deepEqual(writeIntents.listByRun(failed.envelope.runId), []);
  assert.equal(f.filing.imports(), 1);
  const restart = await reapprove(f, f.review.records.map(record => record.recordId));
  const repeated = await f.canonical.execute(restart, signal());
  assert.ok(repeated.run?.lifecycle.state === "terminal" && repeated.run.lifecycle.outcome === "done");
  const filings = f.database.authority.runs.listChildren(restart.envelope.runId).filter(isOnbase);
  assert.equal(filings.length, 2);
  assert.ok(filings.every(isDone));
  const filingInputs = (runs: readonly RunRecord[]) => runs.map(run => {
    const { ucpathId, sourcePage, document } = OnbaseWorkflowCanonicalInputSchema.parse(run.input.parsed.value);
    return { ucpathId, sourcePage, sha256: document.sha256 };
  }).sort((left, right) => left.sourcePage - right.sourcePage);
  assert.deepEqual(filingInputs(filings), filingInputs([verified, failed]));
  assert.deepEqual(readAccounting(f, repeated.run).members.map(member => member.state), ["done", "done"]);
  assert.equal(f.filing.imports(), 2);
  assert.deepEqual({ result: runResults.get(verified.envelope.runId), intents: writeIntents.listByRun(verified.envelope.runId) }, kept);
  assert.deepEqual(evidenceReceipts.findByRun(verified.envelope.runId), originalReceipt);
  assert.deepEqual(evidenceReceipts.findByRun(failed.envelope.runId), refusal);
  assert.deepEqual(runResults.get(failed.envelope.runId), failedResult);
  assert.deepEqual(writeIntents.listByRun(failed.envelope.runId), []);
  const deduplicated = filings.find(run => sourcePageOf(run) === sourcePageOf(verified));
  assert.ok(deduplicated);
  assert.deepEqual(writeIntents.listByRun(deduplicated.envelope.runId), []);
  const committed = [verified, failed, ...filings].flatMap(run => writeIntents.listByRun(run.envelope.runId)).filter(intent => intent.status === "committed");
  assert.equal(new Set(committed.map(intent => intent.writeIntentId)).size, 2);
  await assertEachPageSavedOnce(f, persisted());
  const refiled = filings.find(run => sourcePageOf(run) === sourcePageOf(failed));
  assert.ok(refiled);
  const [intent] = writeIntents.listByRun(refiled.envelope.runId);
  assert.ok(intent?.status === "committed");
  const commits = receiptsOf(f).ensureReceipt(refiled.envelope.runId).actions.filter(action => action.kind === "commit");
  assert.deepEqual(commits.map(commit => [commit.writeState, commit.proofRef]), [["verified", intent.bindingProof.proofId]]);
});

it("resumes a filing worker stopped before its Import without importing any page twice", async () => {
  const f = await fixture();
  const worker = new AbortController();
  f.filing.next.onOpen = () => {
    if (f.filing.pages.length === 1) worker.abort(new RunAbandonedError("worker stopped during filing"));
  };
  approve(f);
  const stopped = (await f.canonical.execute(f.parentRun, worker.signal)).outcomes.at(-1);
  assert.ok(stopped?.state === "abandoned");
  const { writeIntents } = f.database.authority;
  const held = f.children().find(run => isOnbase(run) && runClaim(run) !== undefined);
  const claim = held === undefined ? undefined : runClaim(held);
  assert.ok(held && claim);
  assert.equal(stopped.runId, held.envelope.runId);
  const first = f.children().find(run => isOnbase(run) && isDone(run));
  assert.ok(first);
  const kept = writeIntents.listByRun(first.envelope.runId);
  assert.deepEqual(kept.map(intent => intent.status), ["committed"]);
  assert.deepEqual(writeIntents.listByRun(held.envelope.runId), []);
  assert.equal(f.filing.imports(), 1);
  assert.equal(f.canonical.lifecycle.requeue({ commandId: randomUUID(), runId: held.envelope.runId, expectedVersion: held.version,
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, cause: "recovery" }).state, "applied");
  const resumed = await f.canonical.execute(f.parentRun, signal());
  assert.ok(resumed.run?.lifecycle.state === "terminal" && resumed.run.lifecycle.outcome === "done");
  const filings = f.children().filter(isOnbase);
  assert.equal(filings.length, 2);
  assert.ok(filings.every(isDone));
  assert.deepEqual(readAccounting(f, resumed.run).members.map(member => member.state), ["done", "done"]);
  assert.deepEqual(writeIntents.listByRun(first.envelope.runId), kept);
  assert.deepEqual(writeIntents.listByRun(held.envelope.runId).map(intent => intent.status), ["committed"]);
  assert.equal(f.filing.imports(), 2);
  await assertEachPageSavedOnce(f, f.filing.saved());
});

function parkedFiling(f: Fixture) {
  const run = f.children().find(isOnbase);
  assert.ok(run?.lifecycle.state === "parked-write");
  const [intent] = f.database.authority.writeIntents.listByRun(run.envelope.runId);
  assert.ok(intent?.status === "parked");
  return { run, intent };
}

it("holds a lost Import until an independent recheck reads the exact saved page, then settles the page and the PDF run", async () => {
  const f = await fixture();
  f.filing.next.page = { lostClick: true };
  const selected = f.review.records[0];
  assert.ok(selected);
  approve(f, [selected.recordId]);
  assert.equal((await f.canonical.execute(f.parentRun, signal())).outcomes.at(-1)?.state, "parked-write");
  const recheck = () => {
    const { run, intent } = parkedFiling(f);
    return f.canonical.kernel.execute({ ...requestOf(f), family: "run", type: "recheck-write", ...writeTarget(run, intent) });
  };
  f.filing.next.page = {};
  assert.equal(recheck().state, "applied");
  assert.equal((await f.canonical.execute(f.parentRun, signal())).outcomes.at(-1)?.state, "parked-write");
  const held = parkedFiling(f);
  assert.equal(f.filing.imports(), 1);
  f.filing.next.page = { saved: f.filing.saved() };
  assert.equal(recheck().state, "applied");
  const settled = await f.canonical.execute(f.parentRun, signal());
  assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "done");
  const filed = current(f, held.run.envelope.runId);
  assert.ok(isDone(filed));
  const [intent] = f.database.authority.writeIntents.listByRun(filed.envelope.runId);
  assert.ok(intent?.status === "committed");
  assert.equal(intent.writeIntentId, held.intent.writeIntentId);
  assert.equal(f.filing.imports(), 1);
  assert.deepEqual(readAccounting(f, settled.run).members.map(member => [member.state, member.runId]), [["done", filed.envelope.runId]]);
  assert.deepEqual(recordRows(f, settled.run)?.members.map(row => row.statusLabel), ["Saved", "Not approved"]);
  const commits = receiptsOf(f).ensureReceipt(filed.envelope.runId).actions.filter(action => action.kind === "commit");
  assert.deepEqual(commits.map(commit => [commit.writeState, commit.proofRef]), [["verified", intent.bindingProof.proofId]]);
});
