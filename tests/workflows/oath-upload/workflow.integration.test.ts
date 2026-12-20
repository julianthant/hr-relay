import { RunDelegatedDryRunPreviewResultSchema } from "../../../src/models/run/result.js";
import { randomUUID } from "node:crypto";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { requestOathRecheck } from "../../support/helpers/backend/oath-signature-recovery.js";
import { canonicalChildExecution } from "../../support/helpers/backend/canonical-child-execution.js";
import { prepareReview } from "../../support/helpers/backend/ocr-review-runtime.js";
import { createRunExecutorTestWorld } from "../../support/helpers/backend/run-executor-world.js";
import { createStartPlanService } from "../../../src/backend/runs/commands/start-plan-service.js";
import { OCR_INPUT_EXAMPLE } from "../../../src/models/workflows/ocr/input.js";
import { inquiryExample, inquiryProofExample, type InquiryTarget } from "../../../src/models/systems/servicenow/inquiry.js";
import assert from "node:assert/strict";
import { afterEach, expect, it } from "vitest";
import { workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { createOcrReviewWorld } from "../../support/helpers/backend/ocr-review-world.js";
import { oathSessions } from "../../support/helpers/backend/oath-signature-world.js";
import { OATH_PROFILE, OATH_TARGET } from "../../support/fixtures/oath-signature.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

async function run(mode: "success" | "recheck" | "lost" | "preview" | "missing" | "wrong" | "disabled" | "cancel" | "resume" | "skipped", events: string[] = []) {
  let now = () => OATH_PROFILE.observedAt;
  let saved: InquiryTarget | undefined;
  const verification = mode === "disabled" || mode === "preview" ? {} : { inquiryReceipt: { async readAttachment(ticketNumber: string) {
    if (mode === "missing") return null;
    assert.ok(saved);
    const document = mode === "wrong" ? { ...saved.document, sha256: "1".repeat(64) } : saved.document;
    return { ...saved, document, ticketNumber };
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
      return { state: "unknown", reason: "No reliable attachment lookup", observedAt: now() };
    },
    async submit(target, capability) {
      assertMintedMutationCapability(capability);
      events.push("submit");
      saved = target;
      if (mode === "lost" || mode === "recheck") throw new Error("Lost response");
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
    const command = f.command("correct-ocr-record", 1);
    const corrected = canonical.kernel.execute({ ...command, payload: { ...command.payload, assertedEid: OATH_TARGET.emplId } });
    assert.equal(corrected.state, "applied", JSON.stringify(corrected));
    const approval = canonical.kernel.execute(f.approval());
    assert.equal(approval.state, "applied", JSON.stringify(approval));
    const signal = new AbortController().signal;
    if (mode === "resume") {
      const next = await canonical.step(parentRun, signal);
      assert.equal(next.run.envelope.workflow, "ocr");
      f.harness.manager.bindRunConfigFingerprint(parentRun.envelope.configFingerprint, "headless", {
        runId: id, descriptorFingerprint: parentRun.envelope.contractFingerprint });
      const resumed = canonicalChildExecution(f.harness.deps, database, f.path, f.resolve);
      await resumed.execute(parentRun, signal);
    } else {
      await canonical.execute(parentRun, signal);
    }
    if (mode === "recheck") {
      const parked = database.authority.runs.get(id);
      assert.ok(parked);
      assert.equal(parked.lifecycle.state, "parked-write");
      const [intent] = database.authority.writeIntents.listByRun(id);
      assert.ok(intent && intent.status === "parked");
      requestOathRecheck({ database, clock: f.clock, parked, descriptor: f.root.descriptor });
      await canonical.execute(parked, signal);
      expect(database.authority.writeIntents.listByRun(id)).toMatchObject([{ status: "parked", taskId: "servicenow/submit-inquiry",
        writeIntentId: intent.writeIntentId, generation: intent.generation, currentAttemptId: intent.currentAttemptId,
        bindingProofDigest: intent.bindingProofDigest, idempotencyKeyDigest: intent.idempotencyKeyDigest }]);
    }
    if (mode === "success") {
      const receipt = createReceiptService({ database, runReader: canonical.lifecycle, descriptors: [f.root.descriptor] }).ensureReceipt(id);
      expect(receipt.result).toBe("verified-done");
    }
  }
  const children = database.authority.runs.listChildren(id);
  const failures = [parentRun, ...children].flatMap(child => database.authority.failures.listByRun(child.envelope.runId)).map(item => [item.code, item.summary]);
  return { events, sessions, failures, children, run: database.authority.runs.get(id), result: database.authority.runResults.get(id)?.result.value,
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
  await expect(run("disabled", events)).rejects.toThrow(/requires verified ServiceNow attachments/u);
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
      inquiryReceipt: { async readAttachment() { return inquiryProofExample.attachment; } } });
    const plan = planner.plan({ workflowId: root.descriptor.id, dryRun: false, selectedStepKeys: root.descriptor.timeline.map(step => step.key),
      submissions: [{ ...inquiryExample, readingId: OCR_INPUT_EXAMPLE.readingId, roster: null, reading: { kind: "subscription" } }],
      workbookReferences: [{ entry: 1, libraryId: roster.libraryId, sheetId: "people", expectedVersion: workbooks.read(roster.libraryId).version }] });
    expect(plan.refused).toEqual([]);
    const response = f.canonical.kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
      requestedBy: "local-operator", requestedAt: clock.now().toISOString(), target: { workflowId: root.descriptor.id,
        startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
    assert.ok(response.state === "rejected");
    expect(response.code).toBe("RUN_START_READINESS_BLOCKED");
    expect(response.message).toContain("ServiceNow");
    expect(database.authority.runs.listByWorkflow("oath-upload")).toEqual([]);
    expect(database.authority.runs.listByWorkflow("oath-signature")).toEqual([]);
    expect(f.harness.sessions.opens()).toBe(0);
  } finally { await executor.cleanup(); }
});


it("preserves the original parked inquiry when Recheck refuses to cross the completed children", async () => {
  const f = await run("recheck");
  expect(f.run?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(f.failures.map(row => row[0])).toEqual(["RESUME_VALIDATION_FAILED"]);
  expect(f.failures[0]?.[1]).toContain('cannot resume across child-run node "read-document"');
  expect(f.failures[0]?.[1]).toContain('cannot resume across child-run node "members"');
  expect(f.events.filter(event => event === "save" || event === "submit" || event === "probe")).toEqual(["save", "submit"]);
  expect(f.result).toMatchObject({ kind: "failed-evidence" });
});
