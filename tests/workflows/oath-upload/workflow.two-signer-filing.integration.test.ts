import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import type { ServicenowDriver } from "../../../src/backend/systems/servicenow/driver-declaration.js";
import { ocrSnapshotDigest } from "../../../src/models/ocr/review.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { CrmOathWitnessSchema } from "../../../src/models/systems/crm/read-oath-witness.js";
import type { InquiryTarget } from "../../../src/models/systems/servicenow/inquiry.js";
import { OathProfileSchema, OathTargetSchema } from "../../../src/models/systems/ucpath/oath-signature.js";
import { CRM_ONBOARDING_DISPLAYED_EID, CrmSubjectBindingSchema } from "../../../src/models/ui/crm-onboarding.js";
import type { UcpathStoreDriver } from "../../../src/models/ui/ucpath-driver.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../src/models/ui/ucpath-oath-signature.js";
import { buildApprovedOathSignerInput, OathSignatureInputSchema } from "../../../src/models/workflows/oath-signature/input.js";
import { OathSignatureResultSchema } from "../../../src/models/workflows/oath-signature/result.js";
import { OathUploadInputSchema } from "../../../src/models/workflows/oath-upload/input.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";
import { OATH_PROFILE, OATH_TARGET, OATH_WITNESS } from "../../support/fixtures/oath-signature.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { healthyCrmDriver, healthyUcpathDriver, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

const secondSigner = OathTargetSchema.parse({ emplId: "10000002", expectedName: "Example, Jamie", signatureDate: "2026-11-03" });
const signers = [OATH_TARGET, secondSigner];
const documentBytes = Buffer.from("%PDF-1.7\nSynthetic two-signer oath\n%%EOF");
const ticketNumber = "HRC0000001";
const conflictingDate = "2026-11-02";
type Mode = "success" | "conflict" | "unknown";
type Fixture = Awaited<ReturnType<typeof world.fixture>>;

function signerForEid(emplId: string) {
  const signer = signers.find(candidate => candidate.emplId === emplId);
  assert.ok(signer);
  return signer;
}

function crmDriver(): ReturnType<typeof healthyCrmDriver> {
  return { ...healthyCrmDriver(), async readOathWitness({ emplId }) {
    const signer = signerForEid(emplId);
    return {
      binding: CrmSubjectBindingSchema.parse({ state: "displayed-record", observationId: CRM_ONBOARDING_DISPLAYED_EID,
        expectedEid: emplId, observedEid: signer.emplId }),
      output: CrmOathWitnessSchema.parse({ ...OATH_WITNESS, recordId: `fixture-oath-${signer.emplId}`, emplId: signer.emplId,
        displayedName: signer.expectedName, signatureDate: signer.signatureDate }),
    };
  } };
}

function signerDriver(mode: Mode, saves: string[], now: () => string): UcpathStoreDriver {
  const base = healthyUcpathDriver();
  const persisted = new Map(mode === "conflict" ? [[secondSigner.emplId, [conflictingDate]]] : []);
  let displayedEid: string | undefined;
  let staged: typeof OATH_TARGET | undefined;
  const profile = (emplId: string, dates: string[], observation: "persisted" | "staged") => {
    const signer = signerForEid(emplId);
    displayedEid = signer.emplId;
    return OathProfileSchema.parse({ ...OATH_PROFILE, emplId: signer.emplId, displayedName: signer.expectedName, dates,
      observation, explicitEmpty: dates.length === 0, observedAt: now() });
  };
  return {
    ...base,
    async searchPersonOrg(input) {
      const signer = signers.find(candidate => input.kind === "by-eid" ? candidate.emplId === input.emplId : candidate.expectedName === input.name);
      assert.ok(signer);
      const { selection } = await base.searchPersonOrg({ kind: "by-eid", emplId: signer.emplId });
      assert.ok(selection.status === "resolved");
      const selected = { ...selection.selected, name: signer.expectedName };
      return { results: [selected], selection: { ...selection, selected } };
    },
    async read(id) {
      if (id !== UCPATH_OATH_DISPLAYED_EID) return base.read(id);
      assert.ok(displayedEid);
      return displayedEid;
    },
    async readOathProfile({ emplId }) {
      staged = undefined;
      return profile(emplId, persisted.get(emplId) ?? [], "persisted");
    },
    async stageOathSignature(target) {
      assert.deepEqual(target, signerForEid(target.emplId));
      staged = target;
      return profile(target.emplId, [target.signatureDate], "staged");
    },
    async saveOathSignature(target, capability) {
      assertMintedMutationCapability(capability);
      assert.deepEqual(target, staged);
      saves.push(target.emplId);
      if (mode === "unknown" && target.emplId === secondSigner.emplId) throw new Error("Synthetic lost signer Save response");
      persisted.set(target.emplId, [target.signatureDate]);
      return profile(target.emplId, [target.signatureDate], "persisted");
    },
  };
}

function fakeInquiry() {
  const events: string[] = [];
  let bound: InquiryTarget | undefined;
  let submitted: InquiryTarget | undefined;
  const inquiryReceipt = { async readAttachment(ticket: string) {
    events.push("receipt");
    assert.equal(ticket, ticketNumber);
    assert.ok(submitted);
    const { bytes, mediaType, sha256 } = submitted.document;
    return { document: { bytes, mediaType, sha256 }, fileName: submitted.fileName, ticketNumber };
  } };
  const driver: ServicenowDriver = {
    system: "servicenow", inquiryReceipt,
    bindAttachment(target, bytes) {
      events.push("attachment");
      expect(Buffer.from(bytes)).toEqual(documentBytes);
      bound = target;
    },
    async stage(target) {
      events.push("stage");
      expect(target).toEqual(bound);
    },
    async lookup() {
      events.push("lookup");
      throw new Error("Unexpected inquiry lookup");
    },
    async submit(target, capability) {
      events.push("submit");
      assertMintedMutationCapability(capability);
      expect(target).toEqual(bound);
      submitted = target;
      return ticketNumber;
    },
  };
  return { driver, events, inquiryReceipt, submitted: () => submitted };
}

function approve(f: Fixture) {
  const ocrId = f.run.envelope.runId;
  const { ocrReviews } = f.database.authority;
  const original = ocrReviews.latest(ocrId);
  assert.ok(original);
  expect(original.records).toHaveLength(signers.length);
  for (const [index, { emplId }] of signers.entries()) {
    const command = f.command("correct-ocr-record", original.revision + index, index);
    const correction = f.canonical.kernel.execute({ ...command, payload: { ...command.payload, assertedEid: emplId } });
    assert.equal(correction.state, "applied", JSON.stringify(correction));
  }
  const command = f.approval();
  const approval = f.canonical.kernel.execute(command);
  assert.equal(approval.state, "applied", JSON.stringify(approval));
  const snapshot = ocrReviews.snapshot(command.commandId);
  assert.ok(snapshot);
  expect(snapshot.selectedRecordIds).toEqual(original.records.map(record => record.recordId));
  expect(snapshot.records.map(record => record.assertedEid)).toEqual(signers.map(signer => signer.emplId));
  return { original, snapshot, reference: { snapshotId: snapshot.snapshotId, sourceRunId: ocrId,
    revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) } };
}

function expectCommittedSigner(authority: Fixture["database"]["authority"], run: RunRecord) {
  const { runId } = run.envelope;
  const signer = signerForEid(OathSignatureInputSchema.parse(run.input.parsed.value).emplId);
  expect(authority.runs.get(runId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(authority.failures.listByRun(runId)).toEqual([]);
  expect(OathSignatureResultSchema.parse(authority.runResults.get(runId)?.result.value)).toMatchObject({
    disposition: "committed", emplId: signer.emplId, signatureDate: signer.signatureDate,
    proof: { emplId: signer.emplId, signatureDate: signer.signatureDate, source: "reopened-person-profile",
      profile: { displayedName: signer.expectedName, observation: "persisted", date: signer.signatureDate, dateCount: 1 } },
  });
  expect(authority.writeIntents.listByRun(runId)).toMatchObject([{ taskId: "ucpath/save-oath-signature", status: "committed" }]);
}

async function dispatch(f: Fixture) {
  const approval = approve(f);
  const signal = new AbortController().signal;
  const id = f.parentRun.envelope.runId;
  const authority = f.database.authority;
  const ocr = await f.canonical.step(f.parentRun, signal);
  expect(ocr.run.envelope.runId).toBe(f.run.envelope.runId);
  expect(ocr.outcome.state).toBe("done");
  const parent = await f.canonical.step(f.parentRun, signal);
  expect(parent.run.envelope.runId).toBe(id);
  expect(parent.outcome.state).toBe("yielded-delegation");
  const members = authority.runs.listChildren(id).filter(run => run.envelope.workflow === "oath-signature");
  expect(members).toHaveLength(signers.length);
  expect(members.map(run => OathSignatureInputSchema.parse(run.input.parsed.value))).toEqual(expect.arrayContaining(
    approval.snapshot.records.map(record => buildApprovedOathSignerInput(approval.reference, record)),
  ));
  return { ...approval, signal, id, authority, members };
}

async function start(mode: Mode) {
  const saves: string[] = [];
  const inquiry = fakeInquiry();
  let now: () => string = () => OATH_PROFILE.observedAt;
  let verifySigners: () => void = () => assert.fail("Inquiry opened before signer dispatch");
  const ucpath = signerDriver(mode, saves, () => now());
  const sessions = sessionFactoryHarness({ crm: crmDriver, ucpath: () => ucpath, servicenow: () => {
    verifySigners();
    return inquiry.driver;
  } });
  const f = await world.fixture({ parent: workflowModuleOf("oath-upload"), member: workflowModuleOf("oath-signature"),
    formType: "oath", release: true, record: true, operatorEvidence: true, dryRun: false, sessions, documentBytes,
    inquiryReceipt: inquiry.inquiryReceipt, pageCount: signers.length, lookupNames: signers.map(signer => signer.expectedName),
    onHarness: h => { now = () => h.authority.clock.now().toISOString(); } });
  const state = await dispatch(f);
  const { authority, members } = state;
  verifySigners = () => {
    for (const member of members) expectCommittedSigner(authority, member);
  };
  return { ...state, f, sessions, inquiry, saves };
}

async function run(mode: Mode) {
  const state = await start(mode);
  const { authority, f, id, members, signal } = state;
  const pending = new Set(members.map(member => member.envelope.runId));
  for (const _member of members) {
    const step = await f.canonical.step(f.parentRun, signal);
    assert.ok(pending.delete(step.run.envelope.runId), "Expected an outstanding signer claim");
  }
  const signerRecords = () => members.map(({ envelope: { runId } }) => {
    const intents = authority.writeIntents.listByRun(runId);
    return { run: authority.runs.get(runId), result: authority.runResults.get(runId), intents,
      attempts: intents.flatMap(intent => authority.writeAttempts.listByIntent(intent.writeIntentId)) };
  });
  const retained = signerRecords();
  if (mode !== "unknown") {
    const parent = await f.canonical.step(f.parentRun, signal);
    expect(parent.run.envelope.runId).toBe(id);
  }
  expect(signerRecords()).toEqual(retained);
  expect(authority.ocrReviews.revision(state.original.sourceRunId, state.original.revision)).toEqual(state.original);
  expect(authority.ocrReviews.snapshots(state.snapshot.sourceRunId)).toEqual([state.snapshot]);
  return state;
}

function expectNoFiling(f: Fixture, sessions: ReturnType<typeof sessionFactoryHarness>, inquiry: ReturnType<typeof fakeInquiry>) {
  expect(sessions.opens("servicenow")).toBe(0);
  expect(inquiry.events).toEqual([]);
  const { runId, workflow, itemId, attempt } = f.parentRun.envelope;
  const { authority } = f.database;
  expect(authority.writeIntents.listByRun(runId)).toEqual([]);
  expect(authority.runCheckpoints.listByAttempt(workflow, itemId, "read-attachment", attempt)).toEqual([]);
  expect(authority.runCheckpoints.listByAttempt(workflow, itemId, "submit-inquiry", attempt)).toEqual([]);
}

it("files one verified inquiry for the original PDF after both approved signers commit", async () => {
  const { authority, id, f, original, sessions, inquiry, saves } = await run("success");
  expect(saves.toSorted()).toEqual(signers.map(signer => signer.emplId));
  expect(sessions.opens("servicenow")).toBe(1);
  expect(inquiry.events).toEqual(["attachment", "stage", "submit", "receipt"]);
  const { document, fileName } = OathUploadInputSchema.parse(f.parentRun.input.parsed.value);
  expect(document).toEqual(original.seed.review.accounting.manifest.document);
  expect(inquiry.submitted()).toEqual({ document, fileName });
  const intents = authority.writeIntents.listByRun(id);
  expect(intents).toMatchObject([{ taskId: "servicenow/submit-inquiry", status: "committed" }]);
  const [intent] = intents;
  assert.ok(intent?.status === "committed");
  expect(authority.runResults.get(id)?.result.value).toEqual({
    disposition: "committed", proof: { ticketNumber,
      attachment: { bytes: document.bytes, mediaType: document.mediaType, sha256: document.sha256, fileName, ticketNumber } },
  });
  expect(authority.writeAttempts.listByIntent(intent.writeIntentId)).toMatchObject([{ outcome: { state: "committed" } }]);
  const receipt = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [f.root.descriptor] }).ensureReceipt(id);
  expect(receipt.result).toBe("verified-done");
});

it("blocks filing when the remaining signer is cancelled after the first Save commits", async () => {
  const { authority, f, id, members, sessions, inquiry, saves, signal } = await start("success");
  const { run: first } = await f.canonical.step(f.parentRun, signal);
  const firstId = first.envelope.runId;
  expect(members.map(member => member.envelope.runId)).toContain(firstId);
  expectCommittedSigner(authority, first);
  const { emplId } = OathSignatureInputSchema.parse(first.input.parsed.value);
  expect(saves).toEqual([emplId]);
  const descriptor = f.resolve(first.envelope.workflow);
  assert.ok(descriptor);
  const receipt = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle, descriptors: [descriptor] }).ensureReceipt(firstId);
  expect(receipt.result).toBe("verified-done");
  expect(receipt.verification).toContainEqual(expect.objectContaining({ obligation: "node.signature-save", verdict: "verified" }));

  const remaining = members.find(member => member.envelope.runId !== firstId);
  assert.ok(remaining);
  const secondId = remaining.envelope.runId;
  const second = authority.runs.get(secondId);
  assert.ok(second?.lifecycle.state === "queued");
  const cancellation = f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: secondId, expectedVersion: second.version } });
  assert.equal(cancellation.state, "applied", JSON.stringify(cancellation));

  const parent = await f.canonical.step(f.parentRun, signal);
  expect(parent.run.envelope.runId).toBe(id);
  expect(authority.runs.get(id)?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(authority.failures.listByRun(id)).toMatchObject([{ nodeId: "read-signers", code: "OATH_SIGNERS_UNVERIFIED" }]);
  expect(authority.runs.get(secondId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  expect(authority.writeIntents.listByRun(secondId)).toEqual([]);
  expect(saves).toEqual([emplId]);
  expectNoFiling(f, sessions, inquiry);
  expectCommittedSigner(authority, first);
  expect(authority.evidenceReceipts.findByRun(firstId)).toEqual(receipt);
});

it.each(["conflict", "unknown"] as const)("blocks filing when the second approved signer has a %s outcome", async mode => {
  const { authority, f, id, members, sessions, inquiry, saves } = await run(mode);
  const [first, second] = signers.map(signer => members.find(run => OathSignatureInputSchema.parse(run.input.parsed.value).emplId === signer.emplId));
  assert.ok(first && second);
  expectCommittedSigner(authority, first);
  const secondId = second.envelope.runId;
  if (mode === "conflict") {
    expect(saves).toEqual([OATH_TARGET.emplId]);
    expect(authority.runs.get(secondId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
    const { workflow, itemId, attempt } = second.envelope;
    expect(authority.runCheckpoints.listByAttempt(workflow, itemId, "signature-profile", attempt)).toEqual([]);
    expect(authority.runCheckpoints.listByAttempt(workflow, itemId, "signature-save", attempt)).toEqual([]);
    expect(authority.failures.listByRun(secondId)).toMatchObject([{ nodeId: "signature-profile", taskId: "ucpath/read-oath-profile",
      code: "OATH_DATE_CONFLICT", transient: false }]);
    expect(authority.runs.get(id)?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
    expect(authority.failures.listByRun(id)).toMatchObject([{ nodeId: "read-signers", code: "OATH_SIGNERS_UNVERIFIED" }]);
    expect(authority.writeIntents.listByRun(secondId)).toEqual([]);
  } else {
    expect(saves.toSorted()).toEqual(signers.map(signer => signer.emplId));
    const parked = authority.runs.get(secondId)?.lifecycle;
    assert.ok(parked?.state === "parked-write");
    expect(parked.code).toBe("unknown");
    expect(authority.writeIntents.listByRun(secondId)).toMatchObject([{ writeIntentId: parked.writeIntentId,
      taskId: "ucpath/save-oath-signature", status: "parked", generation: parked.intentGeneration }]);
    expect(authority.writeAttempts.listByIntent(parked.writeIntentId)).toMatchObject([{ outcome: { state: "parked" } }]);
    expect(authority.runResults.get(secondId)).toBeUndefined();
    expect(authority.runResults.get(id)).toBeUndefined();
    expect(authority.runs.get(id)?.lifecycle.state).toBe("queued");
    expect(authority.dependencies.wait(id, f.root.descriptor)?.nodeId).toBe("members");
    expect(authority.dependencies.readiness(id, "join")).toEqual({ state: "waiting", childRunId: secondId });
  }
  expectNoFiling(f, sessions, inquiry);
});
