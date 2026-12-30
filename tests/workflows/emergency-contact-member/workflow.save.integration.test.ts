import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { deriveRunEvidenceReceipt } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { readDelegationEvidence } from "../../../src/backend/storage/sqlite/delegation-authority.js";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { readRunPanel, resolveGateArmAnswer } from "../../../src/backend/runs/queries/run-detail.js";
import { projectTypedSteps } from "../../../src/backend/runs/queries/run-detail/typed-values.js";
import { readRerunValues } from "../../../src/backend/runs/start/rerun-values.js";
import { projectStartRows, projectStartSteps, startRowWire } from "../../../src/backend/runs/start/step-selection.js";
import { snapshotOfPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { logPlainText } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { sourceBadge, startRowsOf } from "../../../src/dashboard/surfaces/run-start/run-steps-model.js";
import { EmergencyContactMemberResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach,it } from "vitest";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { releaseSeededWriteOwners } from "../../support/helpers/timeline-write-fixture.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { interpretContactPage } from "../../../src/backend/systems/ucpath/driver/contact-operation.js";
import { UcpathContactPageSnapshotSchema } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { FingerprintSchema, RunIdSchema } from "../../../src/rules/identity/ids.js";
import { GateArmAnswerRequestSchema, type GateArmAnswerRequest } from "../../../src/rules/commands/commands.js";
import { approvedEmergencyContact,contactEffect } from "../../../src/rules/ucpath/emergency-contact.js";
import fixture from "../../support/fixtures/ui/ucpath/emergency-contact.fixture.json";
import { testRunService, testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { contactSaveMember as compiled, createEmergencyContactSaveWorld } from "../../support/helpers/backend/emergency-contact-save-world.js";
import { referenceCheckLines } from "../../support/helpers/backend/reference-check-lines.js";

const world = createEmergencyContactSaveWorld();
afterEach(world.cleanup);
const { memberFixture } = world;
const contact = approvedEmergencyContact(EMERGENCY_CONTACT_MEMBER_EXAMPLE.record);
const desired = contactEffect(contact);
assert.ok(desired.address.kind === "explicit");
assert.equal(desired.address.fields.country, "United States");

function receiptFor(f: Awaited<ReturnType<typeof memberFixture>>) {
  return createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [compiled.descriptor] })
    .ensureReceipt(f.run.envelope.runId);
}

it("emergency-contact/verified-save — commits the declared primary demotion and addition once, then independently verifies and durably settles the persisted whole set", async () => {
  const f = await memberFixture();
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  const stored = f.database.authority.runResults.get(f.run.envelope.runId); assert.ok(stored);
  const saved = EmergencyContactMemberResultSchema.parse(stored.result.value);
  assert.ok(saved.disposition !== "omitted");
  const output = saved.proof;
  const original = interpretContactPage(UcpathContactPageSnapshotSchema.parse(fixture.page), contact).rows[0]; assert.ok(original?.kind === "contact");
  assert.deepEqual(output.contacts.rows, [{ kind: "contact", rowIndex: 0, effect: { ...original.effect, primary: false } }, { kind: "contact", rowIndex: 1, effect: desired }]);
  assert.equal(output.contacts.observation, "persisted");
  assert.ok(f.captures.some(snapshot => snapshot.observation === "staged" && snapshot.rows[0]?.primary === false && snapshot.rows[1]?.primary === true));
  const receipts = createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [compiled.descriptor] });
  const receipt = receipts.ensureReceipt(f.run.envelope.runId);
  assert.equal(receipt.result, "verified-done");
  assert.equal(receipt.verification.find(row => row.obligation === "node.onbase-filing")?.verdict, "verified");
  assert.deepEqual(receipts.ensureReceipt(f.run.envelope.runId), receipt);
  assert.equal(f.reads, 4, "initial read, native probe, mandatory native verifier and the re-entry read after filing");
  const intents = f.database.authority.writeIntents.listByRun(f.run.envelope.runId);
  assert.equal(intents.length, 1); assert.equal(intents[0]?.status, "committed");
  assert.ok(f.database.authority.runCheckpoints.latest(f.run.envelope.workflow, f.run.envelope.itemId, "contact-preview"));
  const date = f.clock.now().toISOString().slice(0, 10);
  assert.equal(createTransactionHistory(f.database.authority).query({ from: date, to: date, runId: f.run.envelope.runId }).rows.length, 1);
  assert.equal(f.filing.imports(), 1, "a committed Save files exactly one Import");
  const children = f.children(); assert.equal(children.length, 1);
  assert.deepEqual(children[0]?.input.parsed.value, { ucpathId: contact.emplId, referenceName: contact.expectedName, document: f.filing.document, sourcePage: 2 });
  assert.ok(children[0]?.lifecycle.state === "terminal" && children[0].lifecycle.outcome === "done");
  assert.equal(f.database.authority.writeIntents.listByRun(children[0].envelope.runId)[0]?.status, "committed");
});

it.each(["child", "attempt"] as const)("keeps the receipt partial when the OnBase settlement has a different %s", async mismatch => {
  const f = await memberFixture();
  const { authority } = f.database;
  const { runId, workflow, itemId } = f.run.envelope;
  const run = authority.runs.get(runId);
  const result = authority.runResults.get(runId);
  assert.ok(run && result);
  const filing = readDelegationEvidence(authority, runId, "onbase-filing");
  const child = filing.children[0]; assert.ok(child);
  const wrongResult = mismatch === "child"
    ? { ...child.result, runId: RunIdSchema.parse(randomUUID()) }
    : { ...child.result, attempt: child.result.attempt + 1 };
  const { receipt } = deriveRunEvidenceReceipt({ descriptor: compiled.descriptor, run, result,
    checkpoints: authority.runCheckpoints.listByItem(workflow, itemId), gateResults: authority.gateResults.listByRun(runId),
    writes: authority.writeIntents.listByRun(runId).map(intent => ({ intent, attempts: authority.writeAttempts.listByIntent(intent.writeIntentId) })),
    delegations: [{ ...filing, children: [{ ...child, result: wrongResult }] }],
  });
  assert.equal(receipt.result, "partial");
  assert.equal(receipt.verification.find(row => row.obligation === "node.onbase-filing")?.verdict, "unknown");
  authority.evidenceReceipts.insert(receipt);
  assert.deepEqual(receiptFor(f), receipt, "the issued receipt stays identical when authenticated evidence becomes available");
});

it("do-not-file-save — a run picked \"do not file\" commits its Save, admits no filing child, clicks no Import and settles done with no failure", async () => {
  const f = await memberFixture({ onbaseFiling: "skip" });
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.result.outcomes.map(outcome => outcome.state), ["done"]);
  assert.equal(f.persistence.submissions.length, 1);
  const stored = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(stored?.lifecycle.state === "terminal" && stored.lifecycle.outcome === "done");
  assert.equal(f.database.authority.writeIntents.listByRun(f.run.envelope.runId)[0]?.status, "committed");
  const saved = EmergencyContactMemberResultSchema.parse(f.database.authority.runResults.get(f.run.envelope.runId)?.result.value);
  assert.ok(saved.disposition !== "omitted");
  assert.equal(saved.proof.contacts.observation, "persisted");
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
  const unavailable = await memberFixture({ onbaseFiling: "skip", onbaseUnavailable: true });
  assert.deepEqual(unavailable.failures, []);
  assert.deepEqual(unavailable.result.outcomes.map(outcome => outcome.state), ["done"]);
  assert.equal(unavailable.persistence.submissions.length, 1);
  assert.equal(unavailable.database.authority.writeIntents.listByRun(unavailable.run.envelope.runId)[0]?.status, "committed");
  assert.deepEqual(unavailable.children(), []);
});
it("shared-page-save — a committed Save with no page to file admits no filing child and clicks no Import", async () => {
  const f = await memberFixture({ sourcePage: null });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  assert.equal(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "terminal");
  assert.equal(f.database.authority.writeIntents.listByRun(f.run.envelope.runId)[0]?.status, "committed");
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});
it("imports nothing again when Not saved is answered on a filing whose member was stopped", async () => {
  const f = await memberFixture({ stopDuringFiling: true });
  const [parked] = f.children();
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { runId } = parked.envelope;
  const { runs, writeIntents, writeAttempts } = f.database.authority;
  const [intent] = writeIntents.listByRun(runId);
  assert.ok(intent?.status === "parked");
  assert.equal(f.filing.imports(), 1);
  f.filing.next.page = {};
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "resolve-write-absent", source: "run-detail",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId,
      intentGeneration: intent.generation, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } }).state, "applied");

  const stepped = await f.execution.step(f.run, world.SIGNAL);
  assert.deepEqual(stepped.outcome, { state: "abandoned", runId, reason: "cancelled" });
  assert.equal(writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.equal(writeAttempts.listByIntent(intent.writeIntentId).length, 1);
  const runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = runtime;
  const { workflow } = f.run.envelope;
  assert.deepEqual(f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId: testWorkerLifetime(f.database, workflow, 1).workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } }),
  { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  for (const id of [runId, f.run.envelope.runId]) {
    const run = runs.get(id);
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled", JSON.stringify(run?.lifecycle));
  }
  assert.equal(f.filing.imports(), 1);
  assert.equal(f.persistence.submissions.length, 1);
});
it("failed-filing-save — a failed OnBase filing leaves the member Done with its one verified Save and filing evidence", async () => {
  const f = await memberFixture({ onbaseUnavailable: true });
  const child = f.children()[0]; assert.ok(child);
  assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  const member = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(member?.lifecycle.state === "terminal" && member.lifecycle.outcome === "done");
  const stored = f.database.authority.runResults.get(f.run.envelope.runId);
  assert.ok(stored);
  const saved = EmergencyContactMemberResultSchema.parse(stored.result.value);
  assert.ok(saved.disposition === "committed");
  assert.equal(saved.proof.contacts.observation, "persisted");
  const filing = stored.dependencies.find(entry => entry.nodeId === "onbase-filing");
  assert.ok(filing?.state === "delegation-resolved");
  assert.deepEqual(filing.members.map(entry => [entry.runId, entry.lifecycle]), [[child.envelope.runId, "failed"]]);
  const receipt = receiptFor(f);
  assert.equal(receipt.result, "partial");
  assert.equal(receipt.verification.find(row => row.obligation === "node.onbase-filing")?.verdict, "unknown");
  assert.equal(f.persistence.submissions.length, 1);
  assert.equal(f.database.authority.writeIntents.listByRun(f.run.envelope.runId)[0]?.status, "committed");
  assert.equal(f.filing.imports(), 0);
});
for (const failure of ["identity-before-click", "timeout", "lost-page", "unknown-response", "foreign-eid", "foreign-name", "staged-page-drift", "pending", "save-before", "save-after", "partial", "primary-conflict", "unreadable", "mismatch", "staged-readback", "stale-readback", "verifier", "capture-after"] as const) it(`parks ${failure} after the fence without a forged output or retry`, async () => {
  const f = await memberFixture({ failure });
  const intents = f.database.authority.writeIntents.listByRun(f.run.envelope.runId);
  assert.equal(intents.length, 1); assert.equal(intents[0]?.status, "parked");
  const intent = intents[0]; assert.ok(intent);
  assert.equal(f.database.authority.writeAttempts.get(intent.currentAttemptId)?.outcome.state, "parked");
  assert.equal(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "parked-write");
  if (failure === "partial") assert.equal(f.persistence.snapshot().rows.length, 1);
  if (failure === "primary-conflict") assert.deepEqual(f.persistence.snapshot().rows.map(row => row.primary), [true, true]);
  assert.equal(f.database.authority.runResults.get(f.run.envelope.runId), undefined);
  const date = f.clock.now().toISOString().slice(0, 10);
  assert.deepEqual(createTransactionHistory(f.database.authority).query({ from: date, to: date, runId: f.run.envelope.runId }).rows, []);
  assert.equal(f.database.authority.runCheckpoints.latest(f.run.envelope.workflow, f.run.envelope.itemId, "contact-preview"), undefined);
  assert.deepEqual(f.children(), [], "a parked Save admits no filing child");
  assert.equal(f.filing.imports(), 0);
  const submissions = f.persistence.submissions.length;
  assert.equal(submissions, failure === "identity-before-click" || failure === "staged-page-drift" || failure === "save-before" || failure === "pending" ? 0 : 1);
  const retry = f.execution.start(compiled.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, 1), { dryRun: false });
  await f.execution.execute(retry, world.SIGNAL);
  assert.equal(f.persistence.submissions.length, submissions);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(retry.envelope.runId), []);
  if (failure === "save-after" || failure === "staged-page-drift") assert.match(f.database.authority.failures.listByRun(retry.envelope.runId)[0]?.summary ?? "", /parked/u);
});
for (const failure of ["read", "probe", "prepare", "identity", "drift", "capture-prepare", "capture-before"] as const) it(`refuses ${failure} before the fence with zero Save and intents`, async () => {
  const f = await memberFixture({ failure });
  assert.ok(f.failures.length > 0);
  assert.equal(f.persistence.submissions.length, 0);
  assert.deepEqual(f.children(), [], "a refused Save admits no filing child");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(f.run.envelope.runId), []);
});
it("uses complete persisted exact presence without a new intent or Save", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows;
  rows[0] = { ...rows[0], primary: false };
  rows[1] = { ...rows[1], rowIndex: 1, name: desired.name, relationship: desired.relationship, primary: true, phone: desired.phone ?? "", sameAddressAsEmployee: false,
    address: desired.address.kind === "explicit" ? desired.address.fields : null };
  const f = await memberFixture({ rows });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 0);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(f.run.envelope.runId), []);
  assert.equal(f.filing.imports(), 1, "an already-present Save still files exactly one Import");
  assert.equal(f.children().length, 1);
});

it("keeps interrupted Save ownership until callback settlement, verifies and commits it once, then abandons the run without a result or another click", async () => {
  const f = await memberFixture({ interrupt: true });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  assert.equal(f.reads, 3, "initial read, native probe and mandatory native verifier");
  const intents = f.database.authority.writeIntents.listByRun(f.run.envelope.runId);
  assert.equal(intents.length, 1); assert.equal(intents[0]?.status, "committed");
  assert.ok(f.database.authority.runCheckpoints.latest(f.run.envelope.workflow, f.run.envelope.itemId, "contact-preview"));
  const date = f.clock.now().toISOString().slice(0, 10);
  assert.equal(createTransactionHistory(f.database.authority).query({ from: date, to: date, runId: f.run.envelope.runId }).rows.length, 1);
  assert.deepEqual(f.result.outcomes.map(outcome => outcome.state), ["abandoned"]);
  assert.equal(f.database.authority.runResults.get(f.run.envelope.runId), undefined);
  assert.notEqual(f.database.authority.runs.get(f.run.envelope.runId)?.lifecycle.state, "terminal");
  releaseSeededWriteOwners(f.database, f.clock.now().toISOString());
  const retry = f.execution.start(compiled.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, 1), { dryRun: false });
  await f.execution.execute(retry, world.SIGNAL);
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(retry.envelope.runId), []);
  assert.deepEqual(f.database.authority.failures.listByRun(retry.envelope.runId), []);
  const reused = f.database.authority.runResults.get(retry.envelope.runId); assert.ok(reused);
  assert.equal(EmergencyContactMemberResultSchema.parse(reused.result.value).disposition, "already-present");
});

it("saves an addition with no demotion when the complete original set has no primary", async () => {
  const rows = UcpathContactPageSnapshotSchema.parse(fixture.page).rows.map(row => ({ ...row, primary: false }));
  const f = await memberFixture({ rows });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.persistence.snapshot().rows.map(row => row.primary), [false, true]);
});

it("prepares the real production workflow in dry run with zero Save clicks and no write intent", async () => {
  const f = await memberFixture({ dryRun: true });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 0);
  assert.equal(f.filing.imports(), 0, "a dry run never clicks Import");
  assert.ok(f.children().every(child => child.envelope.dryRun && f.database.authority.writeIntents.listByRun(child.envelope.runId).length === 0));
  assert.ok(f.captures.some(snapshot => snapshot.observation === "staged"));
  assert.deepEqual(f.database.authority.writeIntents.listByRun(f.run.envelope.runId), []);
  const receipt = receiptFor(f);
  assert.equal(receipt.result, "partial");
  assert.equal(receipt.verification.find(row => row.obligation === "node.onbase-filing")?.verdict, "unknown");
});

it("turns off the UCPath Save without preparing, fencing or clicking it and logs Done outside Relay", async () => {
  const f = await memberFixture({ stepOmissions: [{ step: "contact-preview", facts: {} }] });
  using logs = bindFixtureLogFiles(f.database, f.authority.profile, true);
  const timeline = { ...f.database.authority.timelineEvents, ...logs.reader };
  const runId = f.run.envelope.runId;
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 0);
  assert.ok(!f.captures.some(snapshot => snapshot.observation === "staged"));
  assert.deepEqual(f.database.authority.writeIntents.listByRun(runId), []);
  assert.equal(f.filing.imports(), 1, "an included OnBase filing still runs after a manually completed Save");
  assert.deepEqual(f.database.authority.runResults.get(runId)?.result.value, { disposition: "omitted", step: "contact-preview" });
  const receipt = receiptFor(f);
  assert.partialDeepStrictEqual(receipt.output.find(fact => fact.field === "step"), { state: "satisfied", value: { value: "contact-preview" } });

  const { stateRoot } = f.authority;
  const reader = testRunService(f.database, f.clock);
  const descriptors = { resolve: (id: string) => id === compiled.descriptor.id ? compiled.descriptor : undefined };
  const projection = createOperatorProjection({ database: f.database, timeline, stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
  projection.ingestFromTimeline();
  const panel = await readRunPanel(createOperatorRunDetail({ database: f.database, timeline, stateRoot, projection, runReader: reader,
    canonical: { database: f.database, reader, descriptors } }), runId, world.SIGNAL);
  assert.match(logPlainText(projectRunLogs(snapshotOfPanel(panel), { artifactUrl: () => "unused" }).steps), /Done outside Relay/u);
});

it.each([
  { selection: "with no sheet", reference: undefined },
  { selection: "with a selected sheet that OnBase misses", reference: "missing" },
  { selection: "with a matching Employee ID and a different name in OnBase", reference: "name-mismatch" },
] as const)("opens the typed reference review before Save $selection", async ({ reference }) => {
  const f = await memberFixture({ ...(reference === undefined ? {} : { reference }), stepOmissions: [{ step: "reference-check", facts: { referenceResult: "Unconfirmed" } }] });
  using logs = bindFixtureLogFiles(f.database, f.authority.profile, true);
  const timeline = { ...f.database.authority.timelineEvents, ...logs.reader };
  const runId = f.run.envelope.runId;
  const blocked = f.database.authority.runs.get(runId);
  assert.ok(blocked?.lifecycle.state === "parked-gate");
  assert.equal(blocked.lifecycle.gateId, "reference-field-review-read-contacts");
  const asserted = f.database.authority.runCheckpoints.latest(f.run.envelope.workflow, f.run.envelope.itemId, "reference-fields-read-contacts");
  assert.equal(asserted?.assertion?.step, "reference-check");
  assert.deepEqual(asserted?.output.value, { captured: null, matches: [], mismatches: [], review: true });
  assert.deepEqual(f.failures, []);
  assert.deepEqual(f.children(), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(runId), []);
  const { stateRoot } = f.authority;
  const reader = testRunService(f.database, f.clock);
  const descriptors = { resolve: (id: string) => id === compiled.descriptor.id ? compiled.descriptor : undefined };
  const projection = createOperatorProjection({ database: f.database, timeline, stateRoot, clock: f.clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(f.database.authority), descriptors });
  projection.ingestFromTimeline();
  const detail = createOperatorRunDetail({ database: f.database, timeline, stateRoot, projection, runReader: reader,
    canonical: { database: f.database, reader, descriptors } });
  const panel = await readRunPanel(detail, runId, world.SIGNAL);
  const { gate } = panel.detail;
  assert.ok(gate.state === "open" && gate.decision !== undefined);
  assert.ok(gate.decision.options.some(option => option.id === "continue"));
  assert.equal(gate.decision.context, "Reference spreadsheet result: Unconfirmed");
  if (reference === undefined) return;

  const continueGate = (target: GateArmAnswerRequest["target"]) => {
    const answer = resolveGateArmAnswer(detail, GateArmAnswerRequestSchema.parse({
      commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "gate", type: "answer-gate-arm", target, payload: { arm: "continue" },
    }), undefined);
    assert.ok(answer.state === "accepted", JSON.stringify(answer));
    assert.equal(f.execution.kernel.execute(answer.request).state, "applied");
  };
  continueGate({ runId, gateId: blocked.lifecycle.gateId, expectedVersion: blocked.version });
  const { run: settled } = await f.execution.execute(f.run, world.SIGNAL);
  const [filing] = f.children();
  assert.ok(filing);
  assert.equal(f.run.input.workbookReferences?.length, 1);
  assert.deepEqual(filing.input.workbookReferences, f.run.input.workbookReferences);
  const events = logs.reader.page({ runId: filing.envelope.runId });
  assert.deepEqual(f.database.authority.gateResults.listByRun(runId).map(result => result.gateId), ["reference-field-review-read-contacts"]);
  assert.deepEqual(f.database.authority.gateResults.listByRun(filing.envelope.runId), []);
  if (reference === "name-mismatch") {
    assert.ok(filing.lifecycle.state === "parked-gate", JSON.stringify(filing.lifecycle));
    assert.equal(filing.lifecycle.gateId, "reference-field-review-start");
    assert.deepEqual(referenceCheckLines(events), ["Issued, row 2: Employee ID matches", "Issued, row 2: Legal name differs"]);
    assert.equal(f.filing.imports(), 0);

    continueGate({ runId: filing.envelope.runId, gateId: filing.lifecycle.gateId, expectedVersion: filing.version });
    const resumed = await f.execution.execute(f.run, world.SIGNAL);
    assert.ok(resumed.run?.lifecycle.state === "terminal" && resumed.run.lifecycle.outcome === "done");
    assert.equal(f.filing.imports(), 1);
    return;
  }
  assert.ok(filing.lifecycle.state === "terminal" && filing.lifecycle.outcome === "done", JSON.stringify(filing.lifecycle));
  assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  assert.deepEqual(referenceCheckLines(events), ["Not in Issued"]);
  assert.ok(events.some(({ payload }) => payload.kind === "note" && payload.note.message === "Reference review accepted by the parent run"));
  assert.equal(f.filing.imports(), 1);
});

it("records the receipt after a confirmed manual reference read", async () => {
  const f = await memberFixture({ onbaseFiling: "skip", stepOmissions: [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }] });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  assert.partialDeepStrictEqual(receiptFor(f).output.find(fact => fact.field === "disposition"),
    { state: "satisfied", value: { value: "committed" } });
});

it("records the Save receipt without releasing a child when OnBase filing is done by hand", async () => {
  const f = await memberFixture({ stepOmissions: [{ step: "onbase-filing", facts: {} }] });
  assert.deepEqual(f.failures, []);
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
  assert.partialDeepStrictEqual(receiptFor(f).output.find(fact => fact.field === "disposition"),
    { state: "satisfied", value: { value: "committed" } });
});

it("authenticates OCR approval, skips both writes and withholds the typed ID from Logs and Rerun", async () => {
  const f = await memberFixture({ stepOmissions: [
    { step: "contact-plan", facts: { emplId: contact.emplId } },
    { step: "contact-preview", facts: {} },
    { step: "onbase-filing", facts: {} },
  ] });
  assert.deepEqual(f.failures, []);
  assert.equal(f.providerCalls, 1);
  assert.equal(f.reads, 0);
  assert.deepEqual(f.children(), []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(f.run.envelope.runId), []);
  assert.deepEqual(f.database.authority.runResults.get(f.run.envelope.runId)?.result.value, { disposition: "omitted", step: "contact-preview" });
  assert.partialDeepStrictEqual(receiptFor(f).output.find(fact => fact.field === "step"),
    { state: "satisfied", value: { value: "contact-preview" } });

  const source = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.outcome === "done");
  const fields = projectTypedSteps(source, compiled.descriptor).get("contact-plan")?.typedValues?.fields;
  assert.deepEqual(fields, [{ key: "emplId", label: "Employee ID", withheld: true, mark: "Typed by hand" }]);
  const values = readRerunValues({ database: f.database, reader: f.execution.lifecycle,
    descriptors: { resolve: id => id === compiled.descriptor.id ? compiled.descriptor : undefined } },
  { runId: source.envelope.runId, expectedVersion: source.version });
  assert.ok(values.state === "available", JSON.stringify(values));
  assert.deepEqual(values.snapshot.typed?.map(({ step }) => step), ["contact-preview", "onbase-filing"]);
  const rows = startRowsOf({ steps: projectStartSteps(compiled.descriptor), rows: projectStartRows(compiled.descriptor).map(startRowWire) });
  const contactPlan = rows.find(({ key }) => key === "contact-plan");
  assert.ok(contactPlan);
  assert.equal(sourceBadge(contactPlan, values.snapshot), "skipped");
});
