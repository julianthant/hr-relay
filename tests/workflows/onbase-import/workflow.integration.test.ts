import { OnbaseCommitImport } from "../../../src/models/systems/onbase/upload-import.js";
import { ONBASE_EXAMPLE_PROOF, OnbaseSavedDocumentSchema, onbaseImportKey } from "../../../src/models/systems/onbase/import-document.js";
import { deriveIdempotencyKeyDigest } from "../../../src/rules/write-safety/write-safety.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { workflowModuleOf, childWorkflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { readQueueRecordMembers } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { lifecycleCommandId } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { OcrReviewRecordSchema } from "../../../src/models/ocr/review-record.js";
import { terminalEvidenceResult } from "../../../src/models/run/result.js";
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

async function fixture(dryRun = false) {
  const filing = await onbaseFilingFixture();
  let clock: Parameters<typeof filing.session>[0] = () => { throw new Error("Fixture clock unavailable"); };
  const parent = workflowModuleOf("onbase-import");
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
  const settled = result.run;
  const rows = f.database.withAuthorityReadSnapshot(() => readQueueRecordMembers(
    { repositories: f.database.authority, reader: f.canonical.lifecycle }, settled, f.children(), f.resolve));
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
  f.filing.next.page = { saved: f.filing.saved() };
  const restart = f.canonical.start(f.root.descriptor, f.parentRun.input.raw, { dryRun: false });
  const waiting = await f.canonical.execute(restart, signal());
  assert.equal(waiting.outcomes.at(-1)?.state, "parked-gate");
  const ocr = f.database.authority.runs.listChildren(restart.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(ocr);
  const approval = reviewCommands(f, ocr, f.readings).approval([selected.recordId]);
  assert.equal(f.canonical.kernel.execute(approval).state, "applied");
  const repeated = await f.canonical.execute(restart, signal());
  assert.ok(repeated.run?.lifecycle.state === "terminal" && repeated.run.lifecycle.outcome === "done");
  assert.equal(f.filing.imports(), 1);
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
  const rows = f.database.withAuthorityReadSnapshot(() => readQueueRecordMembers(
    { repositories: f.database.authority, reader: f.canonical.lifecycle }, parent, f.children(), f.resolve));
  assert.equal(rows?.members[0]?.statusLabel, "Needs review");
  assert.equal(rows?.members[0]?.target.runId, parked.envelope.runId);
  const retry = f.canonical.kernel.execute({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry",
    target: { runId: parked.envelope.runId, expectedVersion: parked.version } });
  assert.equal(retry.state, "rejected");
  const absent = f.canonical.kernel.execute({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "resolve-write-absent",
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } });
  assert.ok(absent.state === "rejected" && absent.code === "policy-refused");
  const failedReadBack = f.canonical.kernel.execute({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "fail-read-back",
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } });
  assert.ok(failedReadBack.state === "rejected" && failedReadBack.code === "policy-refused");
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
  const { runResults, runCheckpoints } = f.database.authority;
  const { workflow, itemId, attempt, runId } = parent.envelope;
  const checkpoint = runCheckpoints.listByAttempt(workflow, itemId, "read-result", attempt).find(entry => entry.runId === runId);
  assert.ok(checkpoint);
  const accounting = ReadOnbaseImportResult.output.parse(checkpoint.output.value);
  assert.deepEqual(accounting.members.map(member => [member.state, member.runId]), [
    ["done", verified.envelope.runId], ["failed", failed.envelope.runId],
  ]);
  const parentResult = runResults.get(runId);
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
  assert.equal(failure.authorization.failureId, failed.lifecycle.failureId);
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

it("onbase-import/ambiguous-page — refuses a substituted PDF or two approved people claiming the same original page", async () => {
  const f = await fixture();
  const { review } = f.review.seed;
  const [first, second] = f.review.records;
  assert.ok(first && second);
  const document = review.accounting.manifest.document;
  assert.ok(approvedOnbasePage(document, first, review, [first, second]));
  const another = await onbaseFilingFixture(1);
  assert.equal(approvedOnbasePage(another.document, first, review, [first]), undefined);
  const duplicate = OcrReviewRecordSchema.parse({ ...second, provenance: { kind: "operator-added", commandId: randomUUID(),
    createdAt: f.review.createdAt, pages: [{ pageKind: "emergency-contact", sourcePage: 1 }] } });
  assert.equal(approvedOnbasePage(document, first, review, [first, duplicate]), undefined);
});

it.each([
  { dryRun: true, mismatch: "employee" },
  { dryRun: false, mismatch: "employee" },
  { dryRun: true, mismatch: "page digest" },
  { dryRun: false, mismatch: "page digest" },
])("refuses retained proof for a different $mismatch with dryRun=$dryRun", async ({ dryRun, mismatch }) => {
  const f = await fixture(dryRun);
  const selected = f.review.records[0];
  assert.ok(selected?.assertedEid);
  const key = onbaseImportKey({ ucpathId: selected.assertedEid, document: f.filing.document, sourcePage: 1 });
  const bytes = await extractOnbasePage(f.filing.bytes, mismatch === "employee" ? 1 : 2);
  const proof = OnbaseSavedDocumentSchema.parse({ ...ONBASE_EXAMPLE_PROOF,
    ucpathId: mismatch === "employee" ? "10800009" : selected.assertedEid,
    pageSha256: createHash("sha256").update(bytes).digest("hex") });
  const now = f.clock.now().toISOString();
  const { writeIntents, writeAttempts, failures } = f.database.authority;
  const retained = writeIntents.recordObservedPresent({
    writeIntentId: randomUUID(), workflowId: "onbase", itemId: randomUUID(), taskId: OnbaseCommitImport.id,
    system: "onbase", idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("onbase", key),
    generation: 1, version: 1, status: "observed-present", observedAt: now, createdAt: now, updatedAt: now,
    observedProof: { schemaHash: deriveSchemaHash(OnbaseSavedDocumentSchema, "output"), value: proof },
  });
  assert.ok(retained.state === "recorded-observed-present");
  approve(f, [selected.recordId]);
  await f.canonical.execute(f.parentRun, signal());
  const child = f.children().find(run => run.envelope.workflow === "onbase");
  assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.match(failures.listByRun(child.envelope.runId)[0]?.summary ?? "", /retained proof does not match/u);
  assert.deepEqual(writeIntents.findByPermanentKey("onbase", key), retained.intent);
  assert.deepEqual(writeAttempts.listByIntent(retained.intent.writeIntentId), []);
  assert.equal(f.filing.imports(), 0);
});
