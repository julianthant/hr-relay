import { randomUUID } from "node:crypto";
import type { AuthorityRepositories } from "../../../src/backend/storage/sqlite/authority-repositories.js";
import { lifecycleCommandId, RunLifecycleRefusedError } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { pauseAtPrerequisite, recoverInterruptedCheck, requireTaskProof } from "../../support/helpers/backend/held-check-interrupts.js";
import { emergencyContactVerdict } from "../../../src/backend/systems/ucpath/contact-verdict.js";
import { composeCommandRequest } from "../../../src/dashboard/app/commands/command-dispatch.js";
import { contactExample } from "../../../src/models/workflows/emergency-contact-member/contact-plan.js";
import { example } from "../../../src/models/systems/ucpath/contact-contract.js";
import { contactEffect, planEmergencyContact } from "../../../src/rules/ucpath/emergency-contact.js";
import { seedUnknownContactWrite } from "../../support/helpers/backend/unknown-contact-write.js";
import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { cancelledAnswerAudit } from "../../../src/backend/runs/commands/command-kernel.js";
import { resolveWriteCommandTarget } from "../../../src/backend/runs/commands/write-command-target.js";
import { parseCommand } from "../../../src/rules/commands/parse-command.js";
import { SavedWriteAnswerRequestSchema } from "../../../src/rules/commands/commands.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { buildReceiptFailureSection } from "../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { OcrReviewRecordSchema } from "../../../src/models/ocr/review-record.js";
import { buildGateParkSection, resolveSavedWriteAnswer } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import type { UcpathContactPageRow } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { EmergencyContactMemberResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { contactSaveMember as compiled, createEmergencyContactSaveWorld } from "../../support/helpers/backend/emergency-contact-save-world.js";
import { claimAnsweredRun, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";

const world = createEmergencyContactSaveWorld();
type SaveOptions = NonNullable<Parameters<typeof world.memberFixture>[0]>;
type Fixture = Awaited<ReturnType<typeof world.memberFixture>>;

afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

async function unclearSave(failure: "save-before" | "save-after", stepOmissions?: SaveOptions["stepOmissions"]) {
  const options: SaveOptions = { failure, stepOmissions, useRunClock: true };
  const f = await world.memberFixture(options);
  delete options.failure;
  const { runId } = f.run.envelope;
  return { f, options, runId, original: parkedSaveOf(f.database, runId).intent };
}

async function queueAnswer(f: Fixture, runId: string, choice: "Saved" | "resolve-write-absent" | "fail-read-back" = "Saved") {
  const client = dashboard(f);
  const section = await client.runSection(runId, "parked-write");
  assert.ok(section.section === "parked-write");
  const parkedWrite = section.payload;
  const action = parkedWrite.actions.find(candidate => candidate.kind === "command"
    && (choice === "Saved" ? candidate.confirmsSaved === true : candidate.command === choice));
  assert.ok(action?.kind === "command");
  const command = composeCommandRequest(action, { runId, expectedVersion: action.expectedVersion },
    { actorId: "local-operator", source: "run-detail", requestedAt: f.clock.now().toISOString(), parkedWrite });
  assert.ok(command.state === "ready");
  const result = await client.executeCommand(command.request);
  assert.equal(result.state, "applied");
}

async function answerSave(f: Fixture, runId: string, choice: "Saved" | "resolve-write-absent" | "fail-read-back" = "Saved") {
  await queueAnswer(f, runId, choice);
  if (choice === "fail-read-back") {
    assert.deepEqual(claimAnsweredRun({ database: f.database, lifecycle: f.execution.lifecycle }, runId),
      { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  }
  return f.execution.execute(f.run, world.SIGNAL);
}

function replaceRows(f: Fixture, change: (rows: UcpathContactPageRow[]) => UcpathContactPageRow[]) {
  const page = f.persistence.snapshot();
  const rows = change(page.rows).map((row, rowIndex) => ({ ...row, rowIndex }));
  f.persistence.replacePersisted({ ...page, rows, totalRows: rows.length });
}

function changeSavedContact(f: Fixture, change: (row: UcpathContactPageRow) => Partial<UcpathContactPageRow>) {
  replaceRows(f, rows => rows.map(row => row.primary ? { ...row, ...change(row) } : row));
}

function changeSavedAddress(f: Fixture, fields: Partial<NonNullable<UcpathContactPageRow["address"]>>) {
  changeSavedContact(f, ({ address }) => {
    assert.ok(address);
    return { address: { ...address, ...fields } };
  });
}

function dashboard(f: Fixture, descriptors = { resolve: (id: string) => id === compiled.descriptor.id ? compiled.descriptor : undefined }) {
  const { database, clock } = f;
  const { stateRoot } = f.authority;
  const reader = testRunService(database, clock);
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
  const detail = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader, cancelledAnswerAudit, canonical: { database, reader, descriptors },
    trust: { getFailure: id => database.authority.failures.get(id), countFailuresByFingerprint: () => 1,
      ensureReceipt: () => { throw new Error("Unexpected receipt request"); } } });
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (input, init) => {
    if (typeof init?.body === "string") {
      const body: unknown = JSON.parse(init.body);
      const answer = SavedWriteAnswerRequestSchema.safeParse(body);
      const resolved = answer.success ? resolveSavedWriteAnswer(detail, answer.data, undefined) : undefined;
      if (resolved !== undefined) assert.ok(resolved.state === "accepted");
      const request = resolved === undefined ? parseCommand(body) : resolved.request;
      return Response.json(f.execution.kernel.execute(resolveWriteCommandTarget(request, database.authority)));
    }
    const path = new URL(String(input)).pathname.split("/");
    const runId = path.at(-2);
    assert.ok(runId);
    return Response.json(path.at(-1) === "failure" ? buildReceiptFailureSection(detail, runId, "failure") : buildGateParkSection(detail, runId, "parked-write"));
  } });
}

async function parkedDecision(f: Fixture, runId: string) {
  const section = await dashboard(f).runSection(runId, "parked-write");
  assert.ok(section.section === "parked-write");
  assert.ok(section.payload.decision);
  return section.payload.decision;
}

it("offers Saved for an unclear contact save and settles it from one complete matching read", async () => {
  const { f, runId, original } = await unclearSave("save-after", [{ step: "onbase-filing", facts: {} }]);
  const { writeIntents, writeAttempts, runResults } = f.database.authority;
  const saved = (await parkedDecision(f, runId)).options.find(({ id }) => id === "saved");
  assert.equal(saved?.label, "Saved in UCPath");
  assert.equal(saved.hint, "Relay checks for a match and records confirmation.");
  assert.deepEqual(f.children(), []);

  const { run } = await answerSave(f, runId);

  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run?.lifecycle));
  assert.partialDeepStrictEqual(writeIntents.get(original.writeIntentId), { status: "committed", generation: original.generation });
  assert.equal(writeIntents.getPublication(original.writeIntentId)?.ledger.proofSource, "operator-attestation");
  assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, 1);
  assert.equal(EmergencyContactMemberResultSchema.parse(runResults.get(runId)?.result.value).disposition, "committed");
  assert.equal(f.filing.imports(), 0);
});

it.each<{ difference: string; change: (f: Fixture) => void }>([
  { difference: "the employee's address instead of the contact's own", change: f => { changeSavedContact(f, () => ({ sameAddressAsEmployee: true })); } },
  { difference: "another second address line", change: f => { changeSavedAddress(f, { address2: "Unit 9" }); } },
  { difference: "another country", change: f => { changeSavedAddress(f, { country: "Canada" }); } },
  { difference: "another relationship", change: f => { changeSavedContact(f, () => ({ relationship: "Friend" })); } },
  { difference: "another phone", change: f => { changeSavedContact(f, () => ({ phone: "2025550123" })); } },
  { difference: "only the change to the earlier primary contact", change: f => { replaceRows(f, rows => rows.filter(row => !row.primary)); } },
  { difference: "the contact twice", change: f => { replaceRows(f, rows => [...rows, ...rows.filter(row => row.primary)]); } },
])("keeps Saved parked when UCPath shows $difference", async ({ change }) => {
  const { f, runId, original } = await unclearSave("save-after");
  change(f);
  await answerSave(f, runId);
  expectStillParked(f, original, "inline-recovery-unknown");
});

it("keeps Saved parked when UCPath still shows the contacts from before the save", async () => {
  const { f, runId, original } = await unclearSave("save-before");
  await answerSave(f, runId);
  expectStillParked(f, original, "inline-recovery-absent", 0);
});

it("keeps Saved parked when the contact page cannot be read", async () => {
  const { f, options, runId, original } = await unclearSave("save-after");
  options.failure = "read";
  await answerSave(f, runId);
  expectStillParked(f, original, "inline-recovery-probe-exception");
});

function expectStillParked(f: Fixture, original: ReturnType<typeof parkedSaveOf>["intent"], reason: string, submissions = 1) {
  const { intent } = parkedSaveOf(f.database, original.runId);
  const { writeIntents, writeAttempts, runResults } = f.database.authority;
  assert.equal(intent.writeIntentId, original.writeIntentId);
  assert.equal(intent.generation, original.generation);
  assert.equal(intent.currentAttemptId, original.currentAttemptId);
  assert.equal(intent.authorityReason.code, reason);
  assert.equal(writeIntents.getPublication(original.writeIntentId), undefined);
  assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, submissions);
  assert.equal(runResults.get(original.runId), undefined);
  assert.deepEqual(f.children(), []);
}

it("still blocks a second save of the same contact after a Relay update", async () => {
  const { f, original } = await unclearSave("save-before");
  const { failures, writeIntents, writeAttempts } = f.database.authority;
  const updated = FingerprintSchema.parse("b".repeat(64));
  vi.spyOn(buildId, "currentBuildId").mockReturnValue(updated);

  const second = f.execution.start(compiled.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, 1), { dryRun: false });
  assert.equal(second.envelope.buildId, updated);
  assert.notEqual(original.runId, second.envelope.runId);
  await f.execution.execute(second, world.SIGNAL);

  assert.deepEqual(failures.listByRun(second.envelope.runId).map(({ code }) => code), ["EARLIER_SAVE_UNRESOLVED"]);
  assert.deepEqual(writeIntents.listByRun(second.envelope.runId), []);
  assert.deepEqual(writeIntents.get(original.writeIntentId), original);
  assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, 0);
});

it.each<{ change: (f: Fixture) => void; message: string }>([
  { change: f => { changeSavedContact(f, () => ({ phone: "2025550123" })); },
    message: "UCPath shows this contact with a different phone" },
  { change: f => {
    changeSavedAddress(f, { address1: "1 Example Street", address2: "Unit 9", city: "Example", state: "CA", postalCode: "90000", country: "Canada" });
    changeSavedContact(f, () => ({ sameAddressAsEmployee: true, relationship: "Friend", phone: "2025550123", primary: false }));
  }, message: "UCPath shows this contact with a different address choice, address line 1, address line 2, city, state, postal code, country, relationship, phone and primary contact" },
  { change: f => { replaceRows(f, rows => rows.filter(row => !row.primary)); },
    message: "UCPath does not show this contact, and the contact list changed since the save" },
  { change: f => { replaceRows(f, rows => rows.filter(row => row.primary)); },
    message: "UCPath shows this contact, but the other contacts changed since the save" },
  { change: f => { replaceRows(f, rows => [...rows, ...rows.filter(row => row.primary)]); },
    message: "UCPath shows this contact more than once" },
])("explains a parked contact without exposing values when $message", async ({ change, message }) => {
  const { f, runId, original } = await unclearSave("save-after");
  change(f);
  await answerSave(f, runId);
  expectStillParked(f, original, "inline-recovery-unknown");
  const expected = `${message}. Check UCPath, then answer again.`;
  assert.equal(parkedSaveOf(f.database, runId).intent.message, expected);
  assert.equal((await parkedDecision(f, runId)).context, expected);
});

const differentPhone = "UCPath shows this contact with a different phone";
const missingContact = "UCPath does not show this contact, and the contact list changed since the save";

it.each([
  ["René Example", "RENE\u0301 Example", differentPhone],
  ["René Example", "Example, René.", differentPhone],
  ["René Example", "Rene Example", missingContact],
  ["Robin Example, Jr.", "Robin Example Jr", differentPhone],
  ["Robin Example, Jr.", "Example, Robin, Jr.", differentPhone],
  ["Example, Robin Sr.", "Robin Example, SR", differentPhone],
  ["Robin Example II", "Example, Robin, II.", differentPhone],
  ["Robin Example III.", "Example, Robin, III", differentPhone],
  ["Robin Example, IV", "Example, Robin IV.", differentPhone],
  ["Robin Example, V.", "Example, Robin, V", differentPhone],
  ["Robin Example, Jr.", "Robin Example Sr", missingContact],
  ["Robin Example Jr", "Robin Example", missingContact],
  ["Robin V", "Robin, V", missingContact],
  ["Robin I", "Robin, I", missingContact],
  ["Robin V", "V, Robin", differentPhone],
  ["Robin Example V", "Example, Robin V", missingContact],
] as const)("compares %s with %s when explaining a different contact read", (requested, name, reason) => {
  const input = { ...contactExample, contact: { ...contactExample.contact, name: requested } };
  const effect = contactEffect(input);
  const plan = planEmergencyContact(example.contacts, effect);
  const result = emergencyContactVerdict({ ...input, plan }, { ...example.contacts,
    rows: [{ kind: "contact", rowIndex: 0, effect: { ...effect, name, phone: "2025550123" } }] });
  assert.ok(result.state === "unknown");
  assert.equal(result.reason, `${reason}. Check UCPath, then answer again.`);
});

it("keeps a name-only formatting change unknown without blaming other contacts", async () => {
  const { f, runId, original } = await unclearSave("save-after");
  changeSavedContact(f, row => ({ name: row.name.toUpperCase() }));
  await answerSave(f, runId);
  expectStillParked(f, original, "inline-recovery-unknown");
  assert.equal(parkedSaveOf(f.database, runId).intent.message, "Relay could not read the result in UCPath. Try again.");
});

async function approveAgain(f: Fixture, options: SaveOptions, name = "EXAMPLE   Contact", eid = "10000001") {
  const member = f.member(`${"b".repeat(64)}#emergency-contact#2`, 1);
  const fields = member.record.fields;
  const answers = fields.answers.map(answer => {
    const value = answer.path === "contact.name" ? name : answer.path === "contact.cellPhone" ? "2025550123" : undefined;
    return value === undefined ? answer : { state: "read", path: answer.path, raw: value, value, confidence: 1 };
  });
  const record = OcrReviewRecordSchema.parse({ ...member.record, assertedEid: eid, fields: { ...fields, answers } });
  options.nextRecord = record;
  f.persistence.replacePersisted({ ...f.persistence.snapshot(), displayedEid: eid });
  const second = f.execution.start(compiled.descriptor, { ...member, record }, { dryRun: false });
  await f.execution.execute(second, world.SIGNAL);
  return second.envelope.runId;
}

async function expectRefusal(f: Fixture, runId: string, earlier: Pick<ReturnType<typeof parkedSaveOf>["intent"], "runId" | "writeIntentId">) {
  const { failures, writeIntents, writeAttempts } = f.database.authority;
  const [failure] = failures.listByRun(runId);
  assert.equal(failure?.code, "EARLIER_SAVE_UNRESOLVED");
  assert.equal(failure.earlierWriteIntentId, earlier.writeIntentId);
  assert.deepEqual(writeIntents.listByRun(runId), []);
  assert.equal(writeAttempts.listByIntent(earlier.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, 0);
  const section = await dashboard(f).runSection(runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  assert.equal(section.payload.value.decision?.earlierRun?.runId, earlier.runId);
  return section.payload.value.decision?.context;
}

async function expectReadOnlyContact(f: Fixture, runId: string, ownerId: string) {
  const client = dashboard(f, { resolve: () => undefined });
  const refusal = await client.runSection(runId, "failure");
  assert.ok(refusal.section === "failure" && refusal.payload.state === "available");
  const { decision, retry } = refusal.payload.value;
  assert.equal(retry, undefined);
  assert.equal(decision?.context, "Ask support to check the earlier contact save");
  assert.equal(decision?.earlierRun?.runId, ownerId);
  const linked = await client.runSection(ownerId, "parked-write");
  assert.ok(linked.section === "parked-write");
  assert.equal(linked.payload.workflowUnavailable, true);
  assert.deepEqual(linked.payload.actions, []);
  assert.deepEqual(linked.payload.decision?.options, []);
}

it.each(["attempting", "parked", "terminal"] as const)("refuses a different contact when the %s save has no plan", async status => {
  const f = await world.memberFixture({ dryRun: true });
  const input = { ...contactExample, contact: { ...contactExample.contact, name: "Another Contact" } };
  const prior = seedUnknownContactWrite(f.database, { ...input, plan: planEmergencyContact(example.contacts, contactEffect(input)) },
    f.clock.now().toISOString(), status !== "attempting");
  assert.ok(prior.status === "attempting" || prior.status === "parked");
  if (status === "terminal") {
    const owner = f.database.authority.runs.get(prior.runId);
    assert.ok(owner?.lifecycle.state === "parked-write");
    const now = f.clock.now().toISOString();
    assert.equal(f.database.authority.runs.transition({ runId: prior.runId, expectedVersion: owner.version, now,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } }).state, "applied");
  }
  const next = f.execution.start(compiled.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, 1), { dryRun: false });
  await f.execution.execute(next, world.SIGNAL);
  const context = await expectRefusal(f, next.envelope.runId, prior);
  assert.equal(context, status === "terminal" ? "Ask support to check the earlier contact save" : "Check the earlier record because Relay cannot tell whose save it was");
});

function expectSingleSave(f: Fixture, runId: string, total: number) {
  const { writeIntents, writeAttempts } = f.database.authority;
  const saves = writeIntents.listByRun(runId);
  assert.equal(saves.length, 1);
  const [save] = saves;
  assert.equal(save?.status, "committed");
  assert.equal(writeAttempts.listByIntent(save.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, total);
}

it.each([
  ["another employee", "Example Contact", "10000002"],
  ["another name", "Another Contact", "10000001"],
] as const)("admits a contact for %s while the earlier save stays parked", async (_case, name, eid) => {
  const { f, options, runId, original } = await unclearSave("save-before");
  expectSingleSave(f, await approveAgain(f, options, name, eid), 1);
  assert.equal(parkedSaveOf(f.database, runId).intent.writeIntentId, original.writeIntentId);
});

it("keeps the contact parked after Not saved when the new observation changes the plan", async () => {
  const { f, options, runId, original } = await unclearSave("save-before");
  const attempts = f.database.authority.writeAttempts.listByIntent(original.writeIntentId);
  await answerSave(f, runId, "resolve-write-absent");
  expectStillParked(f, original, "inline-recovery-probe-exception", 0);
  assert.deepEqual(f.database.authority.writeAttempts.listByIntent(original.writeIntentId), attempts);
  const second = await approveAgain(f, options);
  assert.equal(await expectRefusal(f, second, original), "Answer the earlier contact save before trying again");
});

it.each(["Saved"] as const)("releases the contact after %s settles the first save", async choice => {
  const { f, options, runId, original } = await unclearSave("save-after");
  await answerSave(f, runId, choice);
  assert.equal(f.database.authority.writeIntents.get(original.writeIntentId)?.status, "committed");
  assert.equal(f.database.authority.writeAttempts.listByIntent(original.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, 1);
  replaceRows(f, rows => rows.filter(row => !row.primary).map(row => ({ ...row, primary: true })));
  expectSingleSave(f, await approveAgain(f, options), 2);
});

it("waits for a queued check and offers Answer again after an unclear read", async () => {
  const { f, options, runId, original } = await unclearSave("save-before");
  const second = await approveAgain(f, options);
  await queueAnswer(f, runId);
  assert.equal(f.database.authority.runs.get(runId)?.lifecycle.state, "queued");
  assert.equal(await expectRefusal(f, second, original), "Wait for the earlier contact save to finish");
  await f.execution.execute(f.run, world.SIGNAL);
  expectStillParked(f, original, "inline-recovery-absent", 0);
  assert.equal(await expectRefusal(f, second, original), "Answer the earlier contact save before trying again");
  await expectReadOnlyContact(f, second, runId);
});

it("links a corrected phone to the answerable save on a cancelled run", async () => {
  const { f, options, runId, original } = await unclearSave("save-before");
  const owner = f.database.authority.runs.get(runId);
  assert.ok(owner?.lifecycle.state === "parked-write");
  const now = f.clock.now().toISOString();
  assert.equal(f.execution.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: now, commandId: crypto.randomUUID(), target: { runId, expectedVersion: owner.version } }).state, "applied");
  assert.ok((await parkedDecision(f, runId)).options.some(option => option.id === "saved"));
  const second = await approveAgain(f, options);
  assert.equal(await expectRefusal(f, second, original), "Answer the earlier contact save before trying again");
  await expectReadOnlyContact(f, second, runId);
  await queueAnswer(f, runId);
  assert.equal((await parkedDecision(f, runId)).answer?.optionId, "saved");
  assert.equal(await expectRefusal(f, second, original), "Wait for the earlier contact save to finish");
  assert.equal(f.database.authority.writeIntents.get(original.writeIntentId)?.status, "parked");
});

it("keeps the contact blocked after Mark as failed ends the earlier run", async () => {
  const { f, runId, original } = await unclearSave("save-before");
  await answerSave(f, runId, "fail-read-back");
  assert.equal(f.database.authority.runs.get(runId)?.lifecycle.state, "terminal");
  assert.equal(f.database.authority.writeIntents.get(original.writeIntentId)?.status, "parked");
  const next = f.execution.start(compiled.descriptor, f.member(`${"b".repeat(64)}#emergency-contact#2`, 1), { dryRun: false });
  await f.execution.execute(next, world.SIGNAL);
  assert.equal(await expectRefusal(f, next.envelope.runId, original), "Ask support to check the earlier contact save");
});

it.each(["cold", "held"] as const)("restores Saved after the confirmed reference assertion with %s recovery", async recovery => {
  const { f, runId } = await unclearSave("save-after", [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }]);
  const parked = f.database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  assert.equal(f.persistence.submissions.length, 1);
  await queueAnswer(f, runId);
  const node = "reference-fields-read-contacts";
  await pauseAtPrerequisite(f.execution.kernel, f.clock, [node], () => f.execution.execute(f.run, world.SIGNAL));
  requireTaskProof(f, compiled.descriptor, parked, node);
  recoverInterruptedCheck({ ...f, profile: f.authority }, parked, compiled.descriptor, recovery);
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});

it.each(["entry", "replay"] as const)("restores Saved after worker loss at assertion %s before skip settlement", async boundary => {
  const { f, runId } = await unclearSave("save-after", [{ step: "reference-check", facts: { referenceResult: "Confirmed" } }]);
  await queueAnswer(f, runId);
  const { database, execution } = f;
  const { lifecycle } = execution;
  const nodeId = "reference-fields-read-contacts";
  const transact = database.withAuthorityTransaction.bind(database);
  let released = false;
  const release = () => {
    const run = database.authority.runs.get(runId);
    assert.ok(run?.lifecycle.state === "running" && run.lifecycle.currentNodeId === nodeId);
    released = true;
    const claim = { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
    const result = lifecycle.requeue({ commandId: randomUUID(), runId, claim, expectedVersion: run.version, cause: "recovery" });
    assert.ok(result.state === "recovery-required" && result.parked);
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  };
  const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(<Result>(work: (ports: AuthorityRepositories) => Result) => {
    if (released || database.hasOpenTransaction()) return transact(work);
    if (boundary === "replay") {
      const current = database.authority.runs.get(runId);
      assert.ok(current);
      const key = { runId, nodeId, claimGeneration: current.claimGeneration };
      if (database.authority.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", key))) release();
    }
    const result = transact(work);
    const current = database.authority.runs.get(runId);
    if (boundary === "entry" && current?.lifecycle.state === "running" && current.lifecycle.currentNodeId === nodeId) release();
    return result;
  });
  try {
    await execution.execute(f.run, world.SIGNAL);
  } finally { intercept.mockRestore(); }
  assert.equal(released, true);
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const id = lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: parked.claimGeneration });
  assert.equal(Boolean(database.authority.timelineEvents.get(id)), boundary === "replay");
  assert.equal(database.authority.runStateFacts.list(runId).at(-1)?.fact.kind, "claimed");
  await queueAnswer(f, runId);
  const queued = database.authority.runs.get(runId);
  assert.ok(queued?.lifecycle.state === "queued");
  assert.equal(lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }).state, "applied");
  recoverInterruptedCheck({ ...f, profile: f.authority }, parked, compiled.descriptor, boundary === "entry" ? "cold" : "held");
  assert.equal(f.persistence.submissions.length, 1);
  assert.deepEqual(f.children(), []);
  assert.equal(f.filing.imports(), 0);
});
