import assert from "node:assert/strict";
import { loseCheckAtEntry } from "../../support/helpers/backend/held-check-renewal.js";
import { requireReplayProof } from "../../support/helpers/backend/held-check-replays.js";
import { selectRunRuntime } from "../../../src/backend/runs/settings/run-settings.js";
import { recoverInterruptedCheck } from "../../support/helpers/backend/held-check-interrupts.js";
import { lifecycleCommandId, requireLifecycleApplied, RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { randomUUID } from "node:crypto";
import { testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { requestOathResolution, staleOathResolutionDescriptor } from "../../support/helpers/backend/oath-signature-recovery.js";
import { afterEach, expect, it, vi } from "vitest";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import { observationLeafPaths } from "../../../src/models/events/data-observation-origin.js";
import { UcpathReadOathProfile } from "../../../src/models/systems/ucpath/read-oath-profile.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { JsonValueSchema } from "../../../src/rules/validation/canonical-json.js";
import { createOathSignatureWorld, oathCompiled, type OathWorldOptions } from "../../support/helpers/backend/oath-signature-world.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { OathSignatureResultSchema } from "../../../src/models/workflows/oath-signature/result.js";
import { buildApprovedOathSignerInput } from "../../../src/models/workflows/oath-signature/input.js";
import { OATH_APPROVAL, OATH_PROFILE, OATH_TARGET, OATH_WITNESS, approvedOathRecord } from "../../support/fixtures/oath-signature.js";
import { CrmOathWitnessSchema } from "../../../src/models/systems/crm/read-oath-witness.js";

const world = createOathSignatureWorld();
afterEach(world.cleanup);
type OathRun = Awaited<ReturnType<typeof world.run>>;

function parkedSave(f: OathRun) {
  const intent = f.intents[0];
  if (intent?.status !== "parked") throw new Error("Expected a parked signer Save intent");
  return intent;
}

function answerSave(f: OathRun, answer: Parameters<typeof requestOathResolution>[1]) {
  const parked = f.database.authority.runs.get(f.runId);
  if (parked === undefined) throw new Error("Expected a retained parked signer");
  return requestOathResolution({ database: f.database, clock: f.clock, parked, descriptor: oathCompiled.descriptor }, answer);
}

async function finishAnswer(f: OathRun) {
  const run = f.database.authority.runs.get(f.runId);
  if (run === undefined) throw new Error("Expected a queued signer");
  return f.execution.freshExecutor().execute(run, new AbortController().signal);
}

function expectStillParked(f: OathRun, message: string) {
  const intent = parkedSave(f);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toMatchObject({
    status: "parked", generation: intent.generation, currentAttemptId: intent.currentAttemptId, message,
  });
  expect(f.database.authority.writeIntents.getPublication(intent.writeIntentId)).toBeUndefined();
  expect(f.database.authority.runs.get(f.runId)?.lifecycle.state).toBe("parked-write");
  expect(f.database.authority.runResults.get(f.runId)).toBeUndefined();
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
}

it("oath-signature/saved — saves one exact date through the protected execution path", async () => {
  const f = await world.run();
  expect(f.failures).toEqual([]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.intents).toHaveLength(1);
  expect(f.intents[0]?.status).toBe("committed");
  expect(OathSignatureResultSchema.parse(f.result?.result.value)).toMatchObject({ disposition: "committed", emplId: OATH_TARGET.emplId,
    signatureDate: OATH_TARGET.signatureDate, proof: { source: "reopened-person-profile", profile: { observation: "persisted", date: OATH_TARGET.signatureDate, dateCount: 1 } } });
  const receipt = createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [oathCompiled.descriptor] }).ensureReceipt(f.runId);
  expect(receipt.result).toBe("verified-done");
  expect(receipt.verification.find(row => row.obligation === "node.signature-save")?.verdict).toBe("verified");
});
it("oath-signature/existing — accepts exactly one saved matching date without Save", async () => {
  const f = await world.run({ dates: [OATH_TARGET.signatureDate] });
  expect(f.failures).toEqual([]);
  expect(f.events).not.toContain("prepare");
  expect(f.events).not.toContain("save");
  expect(OathSignatureResultSchema.parse(f.result?.result.value).disposition).toBe("already-present");
});
it.each([
  { label: "different date", dates: ["2026-11-02"] }, { label: "duplicate rows", dates: ["2026-11-01", "2026-11-01"] },
])("oath-signature/conflict — refuses $label before any Save", async ({ dates }) => {
  const f = await world.run({ dates });
  expect(f.events).not.toContain("save");
  expect(f.events).not.toContain("prepare");
  expect(f.failures.length).toBeGreaterThan(0);
  expect(f.result?.result.value).toMatchObject({ kind: "failed-evidence" });
});
it("oath-signature/dry-run — prepares and reads back without a write intent or Save", async () => {
  const f = await world.run({ dryRun: true });
  expect(f.failures).toEqual([]);
  expect(f.events).toContain("prepare");
  expect(f.events).not.toContain("save");
  expect(f.intents).toEqual([]);
});
it.each(["before", "after", "wrong-date"] as const)("oath-signature/unknown — never retries an uncertain Save: %s", async failSave => {
  const f = await world.run({ failSave });
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.intents).toHaveLength(1);
  expect(f.intents[0]?.status).toBe("parked");
  expect(f.run?.lifecycle.state).toBe("parked-write");
  expect(f.result).toBeUndefined();
  await expect(f.again()).rejects.toThrow(/active-run-exists/u);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});
it.each(["no-record", "not-signed"] as const)("oath-signature/crm — skips %s before UCPath opens", async state => {
  const witness = CrmOathWitnessSchema.parse(state === "no-record" ? { state, emplId: OATH_TARGET.emplId }
    : { state, emplId: OATH_TARGET.emplId, displayedName: OATH_TARGET.expectedName, employmentDate: "2026-10-01" });
  const f = await world.run({ witness });
  expect(f.failures).toEqual([]);
  expect(f.events).toEqual(["crm"]);
  expect(OathSignatureResultSchema.parse(f.result?.result.value).disposition).toBe("skipped");
});
it("authenticates approved OCR signers before reading CRM or UCPath", async () => {
  const f = await world.run({ input: buildApprovedOathSignerInput(OATH_APPROVAL, approvedOathRecord()) });
  expect(f.failures).toEqual([]);
  expect(f.events.slice(0, 2)).toEqual(["approval", "crm"]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});
it("refuses an unavailable OCR approval without opening HR systems", async () => {
  const f = await world.run({ input: buildApprovedOathSignerInput(OATH_APPROVAL, approvedOathRecord()), refuseApproval: true });
  expect(f.events).toEqual(["approval"]);
  expect(f.intents).toEqual([]);
  expect(f.failures.length).toBeGreaterThan(0);
});
it("cancels after preparation and before fencing without saving", async () => {
  const f = await world.run({ cancelBeforeSave: true });
  expect(f.events).toContain("prepare");
  expect(f.events).not.toContain("save");
  expect(f.intents).toEqual([]);
  expect(f.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
});
it.each(["before", "after"] as const)("rechecks a lost Save response without another click: %s persistence", async failSave => {
  const f = await world.run({ failSave });
  const intent = f.intents[0];
  if (intent?.status !== "parked") throw new Error("Expected a parked signer Save intent");
  const before = f.events.length;
  const report = await f.recheck();
  expect(f.events.slice(before)).toEqual(["profile-read"]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  const settled = f.database.authority.writeIntents.get(intent.writeIntentId);
  expect(settled?.status).toBe("parked");
  expect(report.outcomes[0]?.state).toBe("parked-write");
  expect(settled).toMatchObject({ generation: intent.generation, currentAttemptId: intent.currentAttemptId });
  expect(f.database.authority.writeIntents.listByRun(f.runId)).toHaveLength(1);
  expect(f.database.authority.runResults.get(f.runId)).toBeUndefined();
});

it.each([
  { label: "the same date", signatureDate: OATH_TARGET.signatureDate },
  { label: "another date", signatureDate: "2026-11-02" },
])("stops a second run for the same employee with $label while the first Save is unresolved", async ({ signatureDate }) => {
  const f = await world.run({ failSave: "before" });
  const intent = parkedSave(f);
  const attempts = f.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const competing = await f.again({ emplId: OATH_TARGET.emplId, signatureDate });
  if (competing.run === undefined) throw new Error("Expected a second signer run");
  expect(competing.run.envelope.runId).not.toBe(f.runId);
  expect(competing.run.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.database.authority.writeIntents.listByRun(competing.run.envelope.runId)).toEqual([]);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toEqual(intent);
  expect(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId)).toEqual(attempts);
});

it("reuses a verified exact persisted date without repeating Save", async () => {
  const f = await world.run();
  const rerun = await f.again();
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(rerun.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
});

it("refuses a current conflicting date despite a historical verified Save", async () => {
  const options: OathWorldOptions = { input: OATH_TARGET };
  const f = await world.run(options);
  expect(f.failures).toEqual([]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.intents).toHaveLength(1);
  expect(f.intents[0]?.status).toBe("committed");
  expect(OathSignatureResultSchema.parse(f.result?.result.value)).toMatchObject({ disposition: "committed", signatureDate: OATH_TARGET.signatureDate });
  const receipt = createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [oathCompiled.descriptor] }).ensureReceipt(f.runId);
  expect(receipt.result).toBe("verified-done");
  expect(receipt.verification.find(row => row.obligation === "node.signature-save")?.verdict).toBe("verified");

  options.externalDates = ["2026-11-02"];
  const before = f.events.length;
  const rerun = await f.again();
  if (rerun.run === undefined) throw new Error("Expected a fresh signer run");
  expect(rerun.run.envelope.runId).not.toBe(f.runId);
  expect(f.events.slice(before)).toEqual(["crm", "employment", "profile-read"]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.database.authority.evidenceReceipts.findByRun(f.runId)).toEqual(receipt);
  expect(f.database.authority.writeIntents.listByRun(f.runId)).toEqual(f.intents);
  expect(f.database.authority.writeIntents.listByRun(rerun.run.envelope.runId)).toEqual([]);
  expect(rerun.run.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(f.database.authority.failures.listByRun(rerun.run.envelope.runId).map(failure => failure.code)).toContain("OATH_DATE_CONFLICT");
});

it.each([{ dates: [] }, { dates: [OATH_TARGET.signatureDate] }])("refuses a different date against a completed employee slot: %j", async ({ dates }) => {
  const f = await world.run({ dates });
  const before = f.events.filter(event => event === "save").length;
  const competing = await f.again({ emplId: OATH_TARGET.emplId, signatureDate: "2026-11-02" });
  expect(competing.run?.lifecycle).not.toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.events.filter(event => event === "save")).toHaveLength(before);
  expect(f.database.authority.writeIntents.listByRun(f.runId)).toEqual(f.intents);
});

it("keeps the original date on recheck after a changed CRM witness and a fresh executor", async () => {
  const options = { failSave: "wrong-date" as const, witness: CrmOathWitnessSchema.parse({
    state: "signed", emplId: OATH_TARGET.emplId, displayedName: OATH_TARGET.expectedName,
    employmentDate: "2026-10-01", signatureDate: OATH_TARGET.signatureDate, signatureTime: "1:27 PM", recordId: "fixture-oath-record",
  }) };
  const f = await world.run(options);
  const intent = f.intents[0];
  if (intent?.status !== "parked") throw new Error("Expected an uncertain signer Save");
  options.witness = CrmOathWitnessSchema.parse({ ...options.witness, signatureDate: "2026-11-02" });
  const before = f.events.length;
  const report = await f.recheck();
  expect(report.outcomes[0]?.state).toBe("parked-write");
  expect(f.events.slice(before)).toEqual(["profile-read"]);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toMatchObject({ status: "parked", generation: intent.generation, currentAttemptId: intent.currentAttemptId });
});

it.each([{ employmentName: "Other, Person" }, { unknownEmployment: true }, { wrongEmployee: true }])("refuses unproved independent UCPath identity or employment: %j", async options => {
  const f = await world.run(options);
  expect(f.failures.length).toBeGreaterThan(0);
  expect(f.events).not.toContain("prepare");
  expect(f.events).not.toContain("save");
  expect(f.intents).toEqual([]);
});

it("rejects operator absence resolution when a missing row cannot prove a lost Save never happened", async () => {
  const f = await world.run({ failSave: "before" });
  const intent = f.intents[0];
  expect(intent?.status).toBe("parked");
  const parked = f.run;
  if (parked === undefined || intent === undefined) throw new Error("Expected a retained parked signer and intent");
  const result = requestOathResolution({ database: f.database, clock: f.clock, parked, descriptor: oathCompiled.descriptor }, "resolve-write-absent");
  if (result.state !== "rejected") throw new Error("Oath absence resolution must be rejected");
  expect(result.code).toBe("policy-refused");
  expect(result.message).toContain("An empty Oath Signature row cannot prove");
  expect(result.message).toBe("An empty Oath Signature row cannot prove that a previous Save failed. The write remains parked. "
    + "If the record is in UCPath, answer Saved. Otherwise choose Mark as failed.");
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toEqual(intent);
  expect(f.database.authority.runs.get(parked.envelope.runId)).toEqual(parked);
});

it("keeps the original fence when a stale absence command reaches the current signer executor", async () => {
  await expectOriginalFenceAfterStaleAbsence("before");
});

it("keeps the original fence on stale absence when the saved date matches the updated CRM witness", async () => {
  await expectOriginalFenceAfterStaleAbsence("wrong-date");
});

async function expectOriginalFenceAfterStaleAbsence(failSave: "before" | "wrong-date") {
  const options = { failSave, witness: OATH_WITNESS };
  const f = await world.run(options);
  options.witness = CrmOathWitnessSchema.parse({ ...options.witness, signatureDate: "2026-11-02" });
  const intent = f.intents[0];
  const parked = f.run;
  if (parked === undefined || intent?.status !== "parked") throw new Error("Expected a retained parked signer and intent");
  const attempts = f.database.authority.writeAttempts.listByIntent(intent.writeIntentId);
  const result = requestOathResolution({ database: f.database, clock: f.clock, parked, descriptor: staleOathResolutionDescriptor() }, "resolve-write-absent");
  expect(result.state).toBe("applied");
  expect(f.database.authority.runs.get(f.runId)?.lifecycle.state).toBe("queued");
  const observed = await f.execution.execute(parked, new AbortController().signal);
  expect(observed.outcomes[0]?.state).toBe("parked-write");
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toMatchObject({
    status: "parked", generation: intent.generation, currentAttemptId: intent.currentAttemptId,
  });
  expect(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId)).toEqual(attempts);
}

it("settles Saved as the operator's confirmation when UCPath shows the original date", async () => {
  const options: OathWorldOptions = { failSave: "after", witness: OATH_WITNESS };
  const f = await world.run(options);
  const intent = parkedSave(f);
  options.witness = CrmOathWitnessSchema.parse({ ...OATH_WITNESS, signatureDate: "2026-11-02" });
  const before = f.events.length;
  expect(answerSave(f, "Saved").state).toBe("applied");
  const report = await finishAnswer(f);
  expect(report.outcomes[0]?.state).toBe("done");
  expect(f.events.slice(before)).toEqual(["profile-read"]);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toMatchObject({ status: "committed", generation: intent.generation });
  expect(f.database.authority.writeIntents.getPublication(intent.writeIntentId)?.ledger.proofSource).toBe("operator-attestation");
  expect(f.database.authority.writeAttempts.listByIntent(intent.writeIntentId)).toHaveLength(1);
  expect(OathSignatureResultSchema.parse(f.database.authority.runResults.get(f.runId)?.result.value))
    .toMatchObject({ disposition: "committed", emplId: OATH_TARGET.emplId, signatureDate: OATH_TARGET.signatureDate });
  const receipt = createReceiptService({ database: f.database, runReader: f.execution.lifecycle, descriptors: [oathCompiled.descriptor] }).ensureReceipt(f.runId);
  expect(receipt.result).toBe("operator-confirmed");
});

const UNREAD = "Relay could not check UCPath, so the result is still unknown. Try again.";
it.each([
  { label: "no row", read: { externalDates: [] }, message: "Relay found no saved record in UCPath, and nothing was saved again. Check UCPath, then answer again." },
  { label: "another date", read: { externalDates: ["2026-11-02"] }, message: UNREAD },
  { label: "two rows", read: { externalDates: [OATH_TARGET.signatureDate, OATH_TARGET.signatureDate] }, message: UNREAD },
  { label: "an unreadable page", read: { failRead: true }, message: UNREAD },
])("keeps Saved parked when UCPath shows $label", async ({ read, message }) => {
  const options: OathWorldOptions = { failSave: "after" };
  const f = await world.run(options);
  Object.assign(options, read);
  const before = f.events.length;
  expect(answerSave(f, "Saved").state).toBe("applied");
  await finishAnswer(f);
  expect(f.events.slice(before)).toEqual(["profile-read"]);
  expectStillParked(f, message);
});

it("compares Saved with the original date after the CRM witness changed to the date in UCPath", async () => {
  const options: OathWorldOptions = { failSave: "wrong-date", witness: OATH_WITNESS };
  const f = await world.run(options);
  options.witness = CrmOathWitnessSchema.parse({ ...OATH_WITNESS, signatureDate: "2026-11-02" });
  const before = f.events.length;
  expect(answerSave(f, "Saved").state).toBe("applied");
  await finishAnswer(f);
  expect(f.events.slice(before)).toEqual(["profile-read"]);
  expectStillParked(f, UNREAD);
});

it("keeps Saved parked when Relay had read the same date before this Save", async () => {
  const f = await world.run({ failSave: "after" });
  const intent = parkedSave(f);
  const { runCheckpoints } = f.database.authority;
  const earlier = runCheckpoints.listByItem(intent.workflowId, intent.itemId).find(({ nodeId }) => nodeId === "signature-profile");
  const origin = earlier?.observationOrigins?.[0]?.origin;
  if (earlier === undefined || origin === undefined) throw new Error("Expected the profile read before the Save");
  const profile = { ...OATH_PROFILE, dates: [OATH_TARGET.signatureDate], explicitEmpty: false };
  const value = JsonValueSchema.parse(UcpathReadOathProfile.output.parse({ profile }));
  expect(runCheckpoints.insert({ ...earlier, nodeId: "earlier-profile", output: { ...earlier.output, value },
    observationOrigins: observationLeafPaths(value).map(path => ({
      path: [...path],
      origin: { ...origin, nodeId: "earlier-profile", field: String(path[0]), path: path.slice(1) },
    })),
  }).state).toBe("inserted");
  expect(answerSave(f, "Saved").state).toBe("applied");
  await finishAnswer(f);
  expectStillParked(f, "Relay found a record indistinguishable from one it read before this write was sent. The write stays parked.");
});

it("changes nothing when an answer is repeated or arrives after Saved settled", async () => {
  const f = await world.run({ failSave: "after" });
  const original = parkedSave(f);
  const stale = f.run;
  if (stale === undefined) throw new Error("Expected a retained parked signer");
  expect(answerSave(f, "Saved").state).toBe("applied");
  const target = { database: f.database, clock: f.clock, descriptor: oathCompiled.descriptor, original };
  expect(requestOathResolution({ ...target, parked: stale }, "Saved").state).toBe("conflict");
  await finishAnswer(f);
  const { writeIntents, writeAttempts, runs, runResults } = f.database.authority;
  const retained = () => ({ intent: writeIntents.get(original.writeIntentId), publication: writeIntents.getPublication(original.writeIntentId),
    attempts: writeAttempts.listByIntent(original.writeIntentId), run: runs.get(f.runId), result: runResults.get(f.runId), events: [...f.events] });
  const settled = retained();
  expect(settled.intent?.status).toBe("committed");
  if (settled.run === undefined) throw new Error("Expected the settled signer");
  const reloaded = { ...stale, version: settled.run.version };
  for (const answer of ["Saved", "recheck-write", "resolve-write-absent", "fail-read-back"] as const) {
    expect(requestOathResolution({ ...target, parked: stale }, answer).state).toBe("conflict");
    expect(requestOathResolution({ ...target, parked: reloaded }, answer).state).toBe("rejected");
    expect(retained()).toEqual(settled);
  }
});

function markFailedAfterUpdate(f: OathRun) {
  const { authority } = f.database;
  const original = authority.writeIntents.get(parkedSave(f).writeIntentId);
  const attempts = authority.writeAttempts.listByIntent(parkedSave(f).writeIntentId);
  if (original?.status !== "parked") throw new Error("Expected a parked signer Save intent");
  expect(answerSave(f, "fail-read-back").state).toBe("applied");
  const queued = authority.runs.get(f.runId);
  expect(queued?.lifecycle.state).toBe("queued");
  const active = authority.runtimeConfig.get();
  if (active === undefined) throw new Error("Expected an active runtime configuration");
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  expect(f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: "oath-signature",
    workerId: testWorkerLifetime(f.database, "oath-signature", 1).workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } }))
    .toEqual({ state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  expect(authority.runs.get(f.runId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(authority.failures.listByRun(f.runId).map(failure => failure.code)).toContain("RUN_READ_BACK_FAILED");
  expect(authority.writeIntents.get(original.writeIntentId)).toMatchObject({
    status: "parked", generation: original.generation, currentAttemptId: original.currentAttemptId, bindingProofDigest: original.bindingProofDigest,
  });
  expect(authority.writeAttempts.listByIntent(original.writeIntentId)).toEqual(attempts);
}

it("keeps a Save from an earlier Relay build parked under Saved and lets Mark as failed end the run", async () => {
  const f = await world.run({ failSave: "after" });
  const before = f.events.length;
  expect(answerSave(f, "Saved").state).toBe("applied");
  const updatedBuild = vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    await finishAnswer(f);
    expectStillParked(f, "Saved cannot confirm a write parked by an earlier Relay build.");
    markFailedAfterUpdate(f);
  } finally {
    updatedBuild.mockRestore();
  }
  expect(f.events.slice(before)).toEqual([]);
});

it("does not recommend Saved when Not saved is refused for a Save from an earlier Relay build", async () => {
  const f = await world.run({ failSave: "after" });
  const intent = parkedSave(f);
  const before = f.events.length;
  const updatedBuild = vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    const result = answerSave(f, "resolve-write-absent");
    if (result.state !== "rejected") throw new Error("Oath absence resolution must be rejected");
    expect(result.code).toBe("policy-refused");
    expect(result.message).toBe("An empty Oath Signature row cannot prove that a previous Save failed. The write remains parked. "
      + "Check UCPath, then choose Mark as failed.");
  } finally {
    updatedBuild.mockRestore();
  }
  expect(f.events.slice(before)).toEqual([]);
  expect(f.database.authority.writeIntents.get(intent.writeIntentId)).toEqual(intent);
});

it("ends the run when Mark as failed is the first answer after a Relay update", async () => {
  const f = await world.run({ failSave: "after" });
  const before = f.events.length;
  const updatedBuild = vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    markFailedAfterUpdate(f);
  } finally {
    updatedBuild.mockRestore();
  }
  expect(f.events.slice(before)).toEqual([]);
});

async function pausedSigner() {
  const f = await world.run({ failSave: "after" });
  const parked = f.database.authority.runs.get(f.runId);
  if (parked?.lifecycle.state !== "parked-write") throw new Error("Expected a parked signer");
  const events = [...f.events];
  const transition = Reflect.get(RunRecordService.prototype, "workerTransition");
  assert.ok(transition);
  const nodes: string[] = [];
  const spy = vi.spyOn(RunRecordService.prototype, "workerTransition").mockImplementation(function (this: RunRecordService, input) {
    const result = transition.call(this, input);
    if (result.state !== "applied" || result.run.lifecycle.state !== "running" || !result.run.lifecycle.currentNodeId) return result;
    nodes.push(result.run.lifecycle.currentNodeId);
    if (result.run.lifecycle.currentNodeId === "signer-route") {
      expect(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "pause", source: "dashboard", requestedBy: "local-operator",
        requestedAt: f.clock.now().toISOString(), target: { runId: f.runId, expectedVersion: result.run.version } }).state).toBe("applied");
    }
    return result;
  });
  try {
    expect((await f.recheck()).outcomes[0]).toMatchObject({ state: "abandoned", reason: "paused" });
  } finally { spy.mockRestore(); }
  expect(nodes).toEqual(["signer-route"]);
  return { f, parked, events };
}

it("holds a signer route with the plan but without its unconditional CRM witness", async () => {
  const { f, events } = await pausedSigner();
  requireReplayProof(f, oathCompiled.descriptor, f.runId, "crm-witness");
  expect(f.events).toEqual(events);
});

it.each(["cold", "held"] as const)("restores the signer-route Check prefix after reopen with %s recovery", async recovery => {
  const { f, parked, events } = await pausedSigner();
  recoverInterruptedCheck(f, parked, oathCompiled.descriptor, recovery);
  expect(f.events).toEqual(events);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});

it.each([
  ["foreign", ["unrelated"]], ["reordered", ["signature-save", "signer-route"]],
  ["doubled", ["signer-route", "signer-route"]], ["extra", ["signer-route", "signature-save", "signature-profile"]],
] as const)("refuses a %s signer Check prefix even under its current claim", async (_fault, nodes) => {
  const f = await world.run({ failSave: "after" });
  const { lifecycle } = f.execution;
  const { runs, writeIntents, writeAttempts } = f.database.authority;
  const intent = parkedSave(f);
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  expect(answerSave(f, "recheck-write").state).toBe("applied");
  const pending = writeIntents.get(intent.writeIntentId);
  const workflow = oathCompiled.descriptor.id;
  const { workerId } = testWorkerLifetime(f.database, workflow, 1);
  const claimed = requireLifecycleApplied(lifecycle.claimNext({ commandId: randomUUID(), workerId, workflow, runtimeConfig: selectRunRuntime(f.database.authority) }));
  if (claimed.lifecycle.state !== "claimed") throw new Error("Expected signer claim");
  const { claimedAt } = claimed.lifecycle, { runId } = f, generation = claimed.claimGeneration;
  const claim = { workerId, claimGeneration: generation };
  let current = claimed;
  for (const currentNodeId of [undefined, undefined, ...nodes]) {
    const state = current === claimed ? "validating" : "running";
    current = requireLifecycleApplied(lifecycle.workerTransition({ commandId: lifecycleCommandId("executor-transition", { runId, generation, version: current.version }),
      runId, claim, lifecycle: { state, workerId, claimedAt, heartbeatAt: claimedAt, ...(currentNodeId ? { currentNodeId } : {}) } }));
  }
  const commandId = randomUUID();
  requireLifecycleApplied(lifecycle.pause({ commandId, runId, expectedVersion: current.version, origin: "shutdown" }));
  const paused = requireLifecycleApplied(lifecycle.acknowledgePause({ commandId: lifecycleCommandId("executor-pause", { runId, generation, commandId }), runId, claim }));
  expect(lifecycle.resumePaused({ runId, expectedVersion: paused.version, commandId: randomUUID() })).toMatchObject({ state: "refused", refusal: { reason: "policy-refused" } });
  expect(runs.get(runId)).toEqual(paused);
  expect(writeIntents.get(intent.writeIntentId)).toEqual(pending);
  expect(writeAttempts.listByIntent(intent.writeIntentId)).toEqual(attempts);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});

it.each(["cold", "held"] as const)("restores a Check lost at signer-route entry without crediting the branch through %s", async recovery => {
  const f = await world.run({ failSave: "after" });
  const events = [...f.events];
  const { runId } = f;
  const parked = await loseCheckAtEntry(f, { runId, nodeId: "signer-route", boundary: "entry" }, f.recheck);
  expect(answerSave(f, "recheck-write").state).toBe("applied");
  const queued = f.database.authority.runs.get(runId);
  if (queued?.lifecycle.state !== "queued") throw new Error("Expected the second signer Check");
  requireLifecycleApplied(f.execution.lifecycle.pause({ commandId: randomUUID(), runId, expectedVersion: queued.version, origin: "shutdown" }));
  recoverInterruptedCheck(f, parked, oathCompiled.descriptor, recovery);
  expect(f.events).toEqual(events);
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
});
