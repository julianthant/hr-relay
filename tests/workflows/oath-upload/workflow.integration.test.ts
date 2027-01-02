import { executeClaimedRun } from "../../../src/backend/runtime/execution/run-executor.js";
import { workerRunLifecyclePort } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { launchRefusal } from "../../../src/backend/runs/start/launch-modes.js";
import { testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { RunDelegatedDryRunPreviewResultSchema } from "../../../src/models/run/result.js";
import { randomUUID } from "node:crypto";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { requestOathRecheck, requestOathResolution } from "../../support/helpers/backend/oath-signature-recovery.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { prepareReview } from "../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { OCR_INPUT_EXAMPLE } from "../../../src/models/workflows/ocr/input.js";
import { InquiryProofSchema, inquiryExample, type InquiryTarget } from "../../../src/models/systems/servicenow/inquiry.js";
import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { oathSessions } from "../../support/helpers/backend/oath-signature-world.js";
import { OATH_PROFILE, OATH_TARGET } from "../../support/fixtures/oath-signature.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { AuthenticatedRunContinuation } from "../../../src/backend/storage/sqlite/run-continuation-delegation.js";
import { OathUploadInputSchema } from "../../../src/models/workflows/oath-upload/input.js";
import { reviewCommands } from "../../support/helpers/backend/ocr-review-input.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

type Fixture = Awaited<ReturnType<typeof world.fixture>>;
const HELD_RECHECKS = {
  "unproved-child": { parkCode: "unknown", reason: "recovery-probe-unknown" },
  unknown: { parkCode: "unknown", reason: "inline-recovery-unknown" },
  found: { parkCode: "unknown", reason: "inline-recovery-unknown" },
  mismatched: { parkCode: "unknown", reason: "inline-recovery-probe-exception" },
} as const;
type Recheck = keyof typeof HELD_RECHECKS;
type MemberEvidence = ReturnType<Fixture["database"]["authority"]["dependencies"]["evidence"]>;

function foundInquiry(recheck: "found" | "mismatched", saved: InquiryTarget) {
  const ticketNumber = "HRC0000001";
  const sha256 = recheck === "mismatched" ? "1".repeat(64) : saved.document.sha256;
  const { bytes, mediaType } = saved.document;
  return InquiryProofSchema.parse({ ticketNumber, attachment: { bytes, mediaType, sha256, fileName: saved.fileName, ticketNumber } });
}

function approveReview({ canonical }: Fixture, review: Pick<Fixture, "command" | "approval">) {
  const command = review.command("correct-ocr-record", 1);
  const corrected = canonical.kernel.execute({ ...command, payload: { ...command.payload, assertedEid: OATH_TARGET.emplId } });
  assert.equal(corrected.state, "applied", JSON.stringify(corrected));
  const approval = canonical.kernel.execute(review.approval());
  assert.equal(approval.state, "applied", JSON.stringify(approval));
}

async function executeWithUnprovedMember({ canonical }: Fixture, parked: Fixture["parentRun"], members: MemberEvidence, signal: AbortSignal) {
  const prototype = AuthenticatedRunContinuation.prototype;
  const { value: dependency } = Object.getOwnPropertyDescriptors(prototype).dependency;
  assert.ok(dependency);
  let withheld: MemberEvidence | undefined;
  const read = vi.spyOn(prototype, "dependency").mockImplementation(function (
    this: AuthenticatedRunContinuation, ...args: Parameters<typeof dependency>
  ) {
    const retained = dependency.call(this, ...args);
    if (args[0] !== members.nodeId || args[1] !== members.edgeId || retained?.parentRunId !== members.parentRunId) return retained;
    withheld = retained;
    return undefined;
  });
  try {
    await canonical.execute(parked, signal);
  } finally {
    read.mockRestore();
  }
  expect(withheld).toEqual(members);
}

async function recheckInquiry(fixture: Fixture, recheck: Recheck, signal: AbortSignal) {
  const { database, clock, canonical, parentRun, root } = fixture;
  const { runId, attempt } = parentRun.envelope;
  const parked = database.authority.runs.get(runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const { writeIntentId, intentGeneration } = parked.lifecycle;
  const intent = database.authority.writeIntents.get(writeIntentId);
  assert.ok(intent?.status === "parked");
  const attempts = database.authority.writeAttempts.listByIntent(writeIntentId);
  expect(attempts).toMatchObject([{ writeAttemptId: intent.currentAttemptId, outcome: { state: "parked" } }]);
  const children = database.authority.runs.listChildren(runId);
  const document = database.authority.dependencies.evidence(runId, "read-document");
  const members = database.authority.dependencies.evidence(runId, "members");
  expect(document.children).toMatchObject([{ run: { envelope: { workflow: "ocr" }, lifecycle: { state: "terminal", outcome: "done" } } }]);
  expect(members.children).toMatchObject([{
    run: { envelope: { workflow: "oath-signature" }, lifecycle: { state: "terminal", outcome: "done" } },
    result: { result: { value: { disposition: "committed", emplId: OATH_TARGET.emplId } } },
  }]);
  requestOathRecheck({ database, clock, parked, descriptor: root.descriptor });

  if (recheck === "unproved-child") await executeWithUnprovedMember(fixture, parked, members, signal);
  else await canonical.execute(parked, signal);

  const settled = database.authority.runs.get(runId);
  expect(settled?.envelope.attempt).toBe(attempt);
  expect(database.authority.runs.listChildren(runId)).toEqual(children);
  expect(database.authority.dependencies.evidence(runId, "read-document")).toEqual(document);
  expect(database.authority.dependencies.evidence(runId, "members")).toEqual(members);
  expect(database.authority.writeAttempts.listByIntent(writeIntentId)).toEqual(attempts);
  expect(database.authority.writeIntents.listByRun(runId)).toMatchObject([{
    taskId: "servicenow/submit-inquiry", writeIntentId, generation: intentGeneration, currentAttemptId: intent.currentAttemptId, runAttempt: attempt,
    bindingProofDigest: intent.bindingProofDigest, idempotencyKeyDigest: intent.idempotencyKeyDigest,
  }]);
  const checked = database.authority.writeIntents.get(writeIntentId);
  const held = HELD_RECHECKS[recheck];
  expect(settled?.lifecycle).toMatchObject({ state: "parked-write", writeIntentId, intentGeneration, code: held.parkCode });
  assert.ok(checked?.status === "parked");
  expect(checked.recheck).toBeUndefined();
  expect(database.authority.writeIntents.getPublication(writeIntentId)).toBeUndefined();
  expect(checked.authorityReason?.code).toBe(held.reason);
  if (recheck === "unproved-child") {
    expect(checked.authorityReason).toEqual(deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-prerequisite-unproved"));
  }
}

async function run(mode: "success" | "lost" | "preview" | "missing" | "wrong" | "disabled" | "cancel" | "resume" | "withdrawn" | "skipped",
  events: string[] = [], recheck?: Recheck) {
  let now = () => OATH_PROFILE.observedAt;
  let saved: InquiryTarget | undefined;
  const verification = mode === "disabled" || mode === "preview" ? {} : { inquiryReceipt: { async readAttachment(ticketNumber: string) {
    if (mode === "missing") return null;
    assert.ok(saved);
    const { bytes, mediaType, sha256 } = saved.document;
    return { document: { bytes, mediaType, sha256: mode === "wrong" ? "1".repeat(64) : sha256 }, fileName: saved.fileName, ticketNumber };
  } } };
  const sessions = oathSessions(events, { ...(mode === "skipped" ? { witness: { state: "no-record" as const, emplId: OATH_TARGET.emplId } } : {}), servicenow: () => ({
    system: "servicenow", ...verification,
    bindAttachment(target, bytes) {
      expect(bytes.byteLength).toBe(target.document.bytes);
      events.push("attachment");
    },
    async stage() { events.push("stage"); },
    async lookup() {
      events.push("probe");
      if (recheck === "found" || recheck === "mismatched") {
        assert.ok(saved);
        return { state: "present", proof: foundInquiry(recheck, saved) };
      }
      return { state: "unknown", reason: "No reliable attachment lookup", observedAt: now() };
    },
    async submit(target, capability) {
      assertMintedMutationCapability(capability);
      events.push("submit");
      saved = target;
      if (mode === "lost") throw new Error("Lost response");
      return "HRC0000001";
    },
  }) }, { now: () => now(), beforeSave: () => {} });
  const f = await world.fixture({ ...verification, parent: workflowModuleOf("oath-upload"), member: workflowModuleOf("oath-signature"),
    formType: "oath", release: true, lookupNames: [OATH_TARGET.expectedName], record: true, operatorEvidence: true,
    dryRun: mode === "preview", sessions, onHarness: h => { now = () => IsoInstantSchema.parse(h.authority.clock.now().toISOString()); } });
  const { database, parentRun, canonical } = f;
  const id = parentRun.envelope.runId;
  if (mode === "cancel") {
    const current = database.authority.runs.get(id);
    assert.ok(current);
    const response = canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId: id, expectedVersion: current.version } });
    expect(response.state).toBe("applied");
  } else {
    approveReview(f, f);
    const signal = new AbortController().signal;
    if (mode === "resume" || mode === "withdrawn") {
      const next = await canonical.step(parentRun, signal);
      assert.equal(next.run.envelope.workflow, "ocr");
      f.harness.manager.bindRunConfigFingerprint(parentRun.envelope.configFingerprint, "headless", {
        runId: id, descriptorFingerprint: parentRun.envelope.contractFingerprint });
      const resumed = canonicalChildExecution(f.harness.deps, database, f.path, f.resolve);
      if (mode === "withdrawn") {
        const queued = database.authority.runs.get(id);
        const children = database.authority.runs.listChildren(id);
        const document = database.authority.dependencies.evidence(id, "read-document");
        assert.ok(queued?.lifecycle.state === "queued");
        expect(document.children).toMatchObject([{
          run: { envelope: { workflow: "ocr" }, lifecycle: { state: "terminal", outcome: "done" } },
        }]);
        expect(launchRefusal(f.root.descriptor, false)).toBe("Oath Upload requires a dry run");
        await expect(resumed.execute(parentRun, signal)).rejects.toMatchObject({
          cause: { message: JSON.stringify({ state: "refused", refusal: { reason: "none-eligible" } }) },
        });
        expect(database.authority.runs.get(id)).toEqual(queued);
        expect(database.authority.runs.listChildren(id)).toEqual(children);
        expect(database.authority.dependencies.evidence(id, "read-document")).toEqual(document);
      } else {
        const runtime = database.authority.runtimeConfig.get();
        assert.ok(runtime);
        const { workerId } = testWorkerLifetime(database, f.root.descriptor.id, 1);
        const claimed = canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.descriptor.id, workerId,
          runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
            settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
        assert.ok(claimed.state === "applied" && "run" in claimed);
        const outcome = await executeClaimedRun({ ...f.harness.deps, descriptor: f.root.descriptor,
          lifecycle: workerRunLifecyclePort(canonical.lifecycle), childRuns: canonical.childRuns },
        { run: claimed.run, claim: { workerId, claimGeneration: claimed.run.claimGeneration }, signal });
        expect(outcome.state).toBe("failed");
        expect(events).not.toContain("prepare");
        expect(database.authority.runs.listChildren(id).map(child => child.envelope.workflow)).toEqual(["ocr"]);
        expect(database.authority.failures.listByRun(id).some(failure =>
          failure.code === "RESUME_VALIDATION_FAILED" && failure.summary.includes("Oath Upload requires a dry run"))).toBe(true);
      }
    } else {
      await canonical.execute(parentRun, signal);
    }
    if (recheck !== undefined) await recheckInquiry(f, recheck, signal);
    if (mode === "success") {
      const receipt = createReceiptService({ database, runReader: canonical.lifecycle, descriptors: [f.root.descriptor] }).ensureReceipt(id);
      expect(receipt.result).toBe("verified-done");
    }
  }
  const children = database.authority.runs.listChildren(id);
  const failures = [parentRun, ...children].flatMap(child => database.authority.failures.listByRun(child.envelope.runId)).map(item => [item.code, item.summary]);
  return { fixture: f, events, sessions, failures, children, run: database.authority.runs.get(id), result: database.authority.runResults.get(id)?.result.value,
    intents: database.authority.writeIntents.listByRun(id) };
}

it("oath-upload/inquiry — authenticates the released signer and files one verified PDF after Save", async () => {
  const f = await run("success");
  expect(f.failures).toEqual([]);
  expect(f.events.slice(-4)).toEqual(["profile-read", "attachment", "stage", "submit"]);
  expect(f.events.indexOf("save")).toBeGreaterThan(-1);
  expect(f.children.map(child => child.envelope.workflow)).toEqual(["ocr", "oath-signature"]);
  expect(f.intents.map(intent => intent.status)).toEqual(["committed"]);
  expect(f.result).toMatchObject({ disposition: "committed", proof: { ticketNumber: "HRC0000001", attachment: { fileName: "source.pdf" } } });
});
it.each(["lost", "wrong", "missing"] as const)("oath-upload/unknown — parks %s receipt without submitting again", async mode => {
  const f = await run(mode);
  expect(f.events.filter(value => value === "submit")).toHaveLength(1);
  expect(f.run?.lifecycle.state).toBe("parked-write");
  expect(f.intents.map(intent => intent.status)).toEqual(["parked"]);
  expect(f.result).toBeUndefined();
});
it("previews without a signer save, attachment upload or inquiry submission", async () => {
  const f = await run("preview");
  expect(f.failures).toEqual([]);
  expect(f.events.slice(-2)).toEqual(["profile-read", "prepare"]);
  expect(f.sessions.opens("servicenow")).toBe(0);
  const preview = RunDelegatedDryRunPreviewResultSchema.parse(f.result);
  expect(preview.externalCommit).toBe("none");
  expect(preview.steps).toContainEqual({ nodeId: "members", state: "delegation-preview" });
  expect(preview.steps).toContainEqual({ nodeId: "submit-inquiry", state: "unavailable", reason: "requires-unsubmitted-output" });
  expect(f.events).not.toContain("save");
  expect(f.events).not.toContain("submit");
  expect(f.intents).toEqual([]);
});
it("cancels the review tree before opening ServiceNow", async () => {
  const f = await run("cancel");
  expect(f.sessions.opens("servicenow")).toBe(0);
  expect(f.intents).toEqual([]);
  expect(f.children.some(child => child.envelope.workflow === "oath-signature")).toBe(false);
});
it("refuses live submission before any upload or ticket intent without receipt capability", async () => {
  const events: string[] = [];
  await expect(run("disabled", events)).rejects.toThrow(/^Oath Upload requires a dry run$/u);
  expect(events).toEqual([]);
});

it.each(["resume", "skipped"] as const)("stops before any ticket when the signer cannot proceed on %s", async mode => {
  const f = await run(mode);
  expect(f.failures.map(row => row[0])).toContain(mode === "resume" ? "RESUME_VALIDATION_FAILED" : "OATH_SIGNERS_UNVERIFIED");
  expect(f.events).not.toContain("save");
  expect(f.events).not.toContain("submit");
  expect(f.sessions.opens("servicenow")).toBe(0);
  expect(f.intents).toEqual([]);
});

it("rejects a prepared live Start command after the receipt reader is withdrawn", async () => {
  const executor = createRunExecutorTestWorld();
  try {
    const f = await prepareReview(executor, { parent: workflowModuleOf("oath-upload") });
    const { database, root, clock, roster, workbooks } = f;
    const active = database.authority.runtimeConfig.get();
    assert.ok(active && roster);
    const planner = createStartPlanService({ authority: database, authorityRead: database, descriptors: { resolve: f.resolve },
      workbooks, clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: "local-operator", ocrProviderAvailable: () => true,
      configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId,
      inquiryReceipt: { async readAttachment() { return null; } } });
    const plan = planner.plan({ workflowId: root.descriptor.id, dryRun: false, selectedStepKeys: root.descriptor.timeline.map(step => step.key),
      submissions: [{ ...inquiryExample, readingId: OCR_INPUT_EXAMPLE.readingId, roster: null, reading: { kind: "subscription" } }],
      workbookReferences: [{ entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion: workbooks.read(roster.libraryId).version }] });
    expect(plan.refused).toEqual([]);
    expect(plan.planned[0].title).toBe(inquiryExample.fileName);
    expect(plan.planned[0].subtitle).toBeUndefined();
    const response = f.canonical.kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
      requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { workflowId: root.descriptor.id,
        startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
    assert.ok(response.state === "rejected");
    expect(response.code).toBe("RUN_START_READINESS_BLOCKED");
    expect(response.message).toBe("Oath Upload requires a dry run");
    expect(database.authority.runs.listByWorkflow("oath-upload")).toEqual([]);
    expect(database.authority.runs.listByWorkflow("oath-signature")).toEqual([]);
    expect(f.harness.sessions.opens()).toBe(0);
  } finally { await executor.cleanup(); }
});


it("preserves the original parked inquiry when Recheck refuses to cross the completed children", async () => {
  const f = await run("lost", [], "unproved-child");
  expect(f.failures).toEqual([]);
  expect(f.events.filter(event => ["save", "attachment", "stage", "submit", "probe"].includes(event)))
    .toEqual(["save", "attachment", "stage", "submit"]);
  expect(f.result).toBeUndefined();
});

it.each(["unknown", "found", "mismatched"] as const)("preserves the original inquiry park after %s Recheck", async recheck => {
  const f = await run("lost", [], recheck);
  expect(f.failures).toEqual([]);
  expect(f.events.filter(event => ["save", "attachment", "stage", "submit", "probe"].includes(event)))
    .toEqual(["save", "attachment", "stage", "submit", "probe"]);
  expect(f.result).toBeUndefined();
});

it.each([
  ["Saved", "applied", undefined],
  ["resolve-write-absent", "rejected", { reason: "none-eligible" }],
  ["fail-read-back", "applied", { reason: "none-eligible", cancellationSettled: true }],
] as const)("answers a parked inquiry with %s without submitting again", async (answer, state, refusal) => {
  const f = await run("lost");
  const { database, clock, root } = f.fixture;
  assert.ok(f.run?.lifecycle.state === "parked-write");
  const response = requestOathResolution({ database, clock, parked: f.run, descriptor: root.descriptor }, answer);
  expect(response.state).toBe(state);
  const worker = f.fixture.canonical.execute(f.run, new AbortController().signal);
  if (refusal === undefined) await worker;
  else await expect(worker).rejects.toMatchObject({ cause: { message: JSON.stringify({ state: "refused", refusal }) } });
  expect(f.events.filter(event => event === "submit")).toHaveLength(1);
  expect(database.authority.writeIntents.listByRun(f.run.envelope.runId)).toMatchObject([{ status: "parked", generation: 1 }]);
  const settled = database.authority.runs.get(f.run.envelope.runId);
  expect(settled?.lifecycle).toMatchObject(answer === "fail-read-back" ? { state: "terminal", outcome: "failed" } : { state: "parked-write" });
});

it("starts no live signer run from Oath Upload while the hold stands", async () => {
  await expect(run("disabled")).rejects.toThrow(/^Oath Upload requires a dry run$/u);
  const withdrawn = await run("withdrawn");
  expect(withdrawn.failures).toEqual([]);
  expect(withdrawn.children.map(child => child.envelope.workflow)).toEqual(["ocr"]);
  expect(withdrawn.events).not.toContain("prepare");
  expect(withdrawn.events).not.toContain("save");
  expect(withdrawn.events).not.toContain("submit");
  expect(withdrawn.sessions.opens("servicenow")).toBe(0);
  expect(withdrawn.intents).toEqual([]);
});

async function replayUpload(fixture: Fixture, signerOutcome: "failed" | "done", fileName?: string) {
  const { canonical, database, parentRun, root } = fixture;
  assert.ok("workbookReferences" in fixture && fixture.workbookReferences);
  const input = OathUploadInputSchema.parse(parentRun.input.parsed.value);
  const next = canonical.start(root.descriptor, { ...input, roster: null, fileName: fileName ?? input.fileName },
    { dryRun: false, workbookReferences: fixture.workbookReferences });
  const signal = new AbortController().signal;
  const { runId } = next.envelope;
  await canonical.execute(next, signal);
  const ocr = database.authority.runs.listChildren(runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(ocr?.lifecycle.state === "parked-gate");
  approveReview(fixture, reviewCommands(fixture, ocr, [{ reading: fixture.reading, corrected: fixture.corrected }]));
  await canonical.execute(next, signal);
  expect(database.authority.dependencies.evidence(runId, "members").children).toMatchObject([{
    run: { envelope: { workflow: "oath-signature" }, lifecycle: { state: "terminal", outcome: signerOutcome } },
  }]);
  if (signerOutcome === "failed") {
    const parent = await canonical.step(next, signal);
    expect(parent.run.envelope.runId).toBe(runId);
  }
  const settled = database.authority.runs.get(runId);
  expect(settled?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  return runId;
}

it("blocks a second inquiry for the same PDF and filename after Mark as failed", async () => {
  const { fixture, events, run: parked, intents } = await run("lost");
  const { database, clock, root, canonical } = fixture;
  const { runs, writeIntents, writeAttempts, dependencies } = database.authority;
  const [original] = intents;
  assert.ok(parked?.lifecycle.state === "parked-write" && original?.status === "parked");
  const { runId } = parked.envelope;
  const { writeIntentId } = original;
  const attempts = writeAttempts.listByIntent(writeIntentId);
  expect(attempts).toMatchObject([{ writeAttemptId: original.currentAttemptId, outcome: { state: "parked" } }]);
  const members = dependencies.evidence(runId, "members");
  expect(members.children).toMatchObject([{
    run: { envelope: { workflow: "oath-signature" }, lifecycle: { state: "terminal", outcome: "done" } },
    result: { result: { value: { disposition: "committed", emplId: OATH_TARGET.emplId } } },
  }]);
  const writes = () => events.filter(event => ["save", "stage", "submit"].includes(event));
  expect(writes()).toEqual(["save", "stage", "submit"]);

  const response = requestOathResolution({ database, clock, parked, descriptor: root.descriptor }, "fail-read-back");
  expect(response.state).toBe("applied");
  await expect(canonical.execute(parked, new AbortController().signal)).rejects.toMatchObject({
    cause: { message: JSON.stringify({ state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } }) },
  });
  const failed = runs.get(runId);
  expect(failed?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  const retained = writeIntents.get(writeIntentId);
  expect(database.authority.failures.listByRun(runId)).toMatchObject([{ code: "RUN_READ_BACK_FAILED" }]);
  expect(retained).toMatchObject({
    taskId: "servicenow/submit-inquiry", status: "parked", generation: original.generation,
    currentAttemptId: original.currentAttemptId, bindingProofDigest: original.bindingProofDigest, idempotencyKeyDigest: original.idempotencyKeyDigest,
  });

  const nextId = await replayUpload(fixture, "failed");
  expect(nextId).not.toBe(runId);
  const signers = dependencies.evidence(nextId, "members").children;
  expect(signers).toMatchObject([{
    run: { envelope: { workflow: "oath-signature" }, lifecycle: { state: "terminal", outcome: "failed" } },
  }]);
  const [signer] = signers;
  assert.ok(signer);
  const signerId = signer.run.envelope.runId;
  expect(database.authority.failures.listByRun(signerId)).toMatchObject([{
    taskId: "ucpath/save-oath-signature", code: "EARLIER_SAVE_UNRESOLVED", earlierWriteIntentId: writeIntentId,
  }]);
  expect(database.authority.failures.listByRun(nextId)).toMatchObject([{ code: "OATH_SIGNERS_UNVERIFIED" }]);
  expect(writeIntents.listByRun(signerId)).toEqual([]);
  expect(writes()).toEqual(["save", "stage", "submit"]);
  expect(writeIntents.listByRun(nextId)).toEqual([]);
  expect(runs.get(runId)).toEqual(failed);
  expect(dependencies.evidence(runId, "members")).toEqual(members);
  expect(writeIntents.listByRun(runId)).toEqual([retained]);
  expect(writeAttempts.listByIntent(writeIntentId)).toEqual(attempts);
  expect(writeIntents.getPublication(writeIntentId)).toBeUndefined();
});

it("refuses to reuse a committed inquiry for the same PDF under a different filename", async () => {
  const { fixture, events, intents } = await run("success");
  const { database } = fixture;
  const [original] = intents;
  assert.ok(original?.status === "committed");
  const runId = await replayUpload(fixture, "done", "Renamed.pdf");
  const failures = database.authority.failures.listByRun(runId);
  expect(failures).toMatchObject([{ taskId: "servicenow/submit-inquiry" }]);
  expect(failures[0]?.summary).toContain("retained proof does not match the current request");
  expect(database.authority.writeIntents.listByRun(runId)).toEqual([]);
  expect(database.authority.writeIntents.get(original.writeIntentId)).toEqual(original);
  expect(events.filter(event => ["stage", "submit", "probe"].includes(event))).toEqual(["stage", "submit"]);
});
