import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { buildGateParkSection } from "../../../src/backend/runs/queries/run-detail/gate-park.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import type { UcpathContactPageRow } from "../../../src/models/ui/ucpath-emergency-contact.js";
import { EmergencyContactMemberResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { contactSaveMember as compiled, createEmergencyContactSaveWorld } from "../../support/helpers/backend/emergency-contact-save-world.js";
import { answerParkedSave, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";

const world = createEmergencyContactSaveWorld();
type SaveOptions = NonNullable<Parameters<typeof world.memberFixture>[0]>;
type Fixture = Awaited<ReturnType<typeof world.memberFixture>>;

afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

async function unclearSave(failure: "save-before" | "save-after") {
  const options: SaveOptions = { failure };
  const f = await world.memberFixture(options);
  delete options.failure;
  const { runId } = f.run.envelope;
  return { f, options, runId, original: parkedSaveOf(f.database, runId).intent };
}

async function answerSaved(f: Fixture, runId: string) {
  const { database, clock, execution } = f;
  assert.equal(answerParkedSave({ database, clock, kernel: execution.kernel }, runId, "Saved").state, "applied");
  return execution.execute(f.run, world.SIGNAL);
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

function parkedDecision(f: Fixture, runId: string) {
  const { database, clock } = f;
  const { stateRoot } = f.authority;
  const reader = testRunService(database, clock);
  const descriptors = { resolve: (id: string) => id === compiled.descriptor.id ? compiled.descriptor : undefined };
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
  const detail = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
  const section = buildGateParkSection(detail, runId, "parked-write");
  assert.ok(section.section === "parked-write");
  return section.payload.decision;
}

it("offers Saved for an unclear contact save and settles it from one complete matching read", async () => {
  const { f, runId, original } = await unclearSave("save-after");
  const { writeIntents, writeAttempts, runResults } = f.database.authority;
  const saved = parkedDecision(f, runId).options.find(({ id }) => id === "saved");
  assert.equal(saved?.label, "Saved in UCPath");
  assert.equal(saved.hint, "Relay checks for a match and records confirmation.");
  assert.deepEqual(f.children(), []);

  const { run } = await answerSaved(f, runId);

  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done", JSON.stringify(run?.lifecycle));
  assert.partialDeepStrictEqual(writeIntents.get(original.writeIntentId), { status: "committed", generation: original.generation });
  assert.equal(writeIntents.getPublication(original.writeIntentId)?.ledger.proofSource, "operator-attestation");
  assert.equal(writeAttempts.listByIntent(original.writeIntentId).length, 1);
  assert.equal(f.persistence.submissions.length, 1);
  assert.equal(EmergencyContactMemberResultSchema.parse(runResults.get(runId)?.result.value).disposition, "committed");
  assert.equal(f.filing.imports(), 1);
  const receipt = createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [compiled.descriptor] }).ensureReceipt(runId);
  assert.equal(receipt.result, "operator-confirmed");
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
  await answerSaved(f, runId);
  expectStillParked(f, original, "inline-recovery-unknown");
});

it("keeps Saved parked when UCPath still shows the contacts from before the save", async () => {
  const { f, runId, original } = await unclearSave("save-before");
  await answerSaved(f, runId);
  expectStillParked(f, original, "inline-recovery-absent", 0);
});

it("keeps Saved parked when the contact page cannot be read", async () => {
  const { f, options, runId, original } = await unclearSave("save-after");
  options.failure = "read";
  await answerSaved(f, runId);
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
