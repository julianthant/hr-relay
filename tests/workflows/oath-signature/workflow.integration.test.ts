import { requestOathResolution, staleOathResolutionDescriptor } from "../../support/helpers/backend/oath-signature-recovery.js";
import { afterEach, expect, it } from "vitest";
import { createOathSignatureWorld, oathCompiled, type OathWorldOptions } from "../../support/helpers/backend/oath-signature-world.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { OathSignatureResultSchema } from "../../../src/models/workflows/oath-signature/result.js";
import { buildApprovedOathSignerInput } from "../../../src/models/workflows/oath-signature/input.js";
import { OATH_APPROVAL, OATH_TARGET, OATH_WITNESS, approvedOathRecord } from "../../support/fixtures/oath-signature.js";
import { CrmOathWitnessSchema } from "../../../src/models/systems/crm/read-oath-witness.js";

const world = createOathSignatureWorld();
afterEach(world.cleanup);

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
  expect(settled?.status).toBe(failSave === "after" ? "committed" : "parked");
  expect(report.outcomes[0]?.state).toBe(failSave === "after" ? "done" : "parked-write");
  expect(settled).toMatchObject({ generation: intent.generation, currentAttemptId: intent.currentAttemptId });
  expect(f.database.authority.writeIntents.listByRun(f.runId)).toHaveLength(1);
  if (failSave === "after") {
    const result = f.database.authority.runResults.get(f.runId);
    expect(OathSignatureResultSchema.parse(result?.result.value)).toMatchObject({ disposition: "committed",
      signatureDate: OATH_TARGET.signatureDate, proof: { profile: { observation: "persisted", date: OATH_TARGET.signatureDate, dateCount: 1 } } });
  }
});

it("keeps an uncertain employee slot fenced against a competing date", async () => {
  const f = await world.run({ failSave: "before" });
  const competing = await f.again({ emplId: OATH_TARGET.emplId, signatureDate: "2026-11-02" });
  expect(f.events.filter(event => event === "save")).toHaveLength(1);
  expect(competing.run?.lifecycle).not.toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.intents[0]?.status).toBe("parked");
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

  options.externalDate = "2026-11-02";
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
