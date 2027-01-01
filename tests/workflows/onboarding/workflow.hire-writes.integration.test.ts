import { randomUUID } from "node:crypto";
import { RunWorkbookReferenceSchema } from "../../../src/models/dashboard/workbooks.js";
import { EidSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { createOnboardingRunWorld, operatorRunDetail } from "../../support/helpers/backend/onboarding-run-world.js";
import { StartStepOmissionRefusedError, projectStartRows, projectStartSteps, startRowWire } from "../../../src/backend/runs/start/step-selection.js";
import { OnboardingResultSchema } from "../../../src/models/workflows/onboarding/result.js";
import { terminalEvidenceResult } from "../../../src/models/run/result.js";
import { assertTrustEvidenceIdentity } from "../../../src/backend/runs/trust/run-reader.js";
import { createI9Driver } from "../../../src/backend/systems/i9/driver/interpreter.js";
import { fakeI9Page, i9SearchRow } from "../../support/helpers/browser/fake-i9-page.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { RerunSourceSchema } from "../../../src/models/run/rerun.js";
import { previewRerunWarnings } from "../../../src/backend/runs/start/rerun.js";
import { duplicateReason, proposalDuplicates, proposalSubject } from "../../../src/backend/assistant/proposal-guard.js";
import { composeDataQueries } from "../../../src/backend/app/composition/dashboard/data.js";
import { deriveRunEvidenceReceipt } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { projectCandidates } from "../../../src/backend/runs/projections/read-model/notification-view.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { deriveEvidenceEntryId, evidenceEntryRef } from "../../../src/models/trust/evidence-identity.js";
import { buildRunDetail, buildRunSection, readRunPanel } from "../../../src/backend/runs/queries/run-detail.js";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import { snapshotOfPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { logPlainText } from "../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { preselectionBadge, sourceBadge, startRowsOf } from "../../../src/dashboard/surfaces/run-start/run-steps-model.js";
import { CrmReadHireData } from "../../../src/models/systems/crm/read-hire-data.js";
import { boundProfileAdmission } from "../../support/helpers/admission-fixture.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { RunEvidenceReceiptSchema } from "../../../src/models/trust/evidence.js";
import { projectEvent } from "../../../src/rules/notifications/notification-content.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);
const signal = () => new AbortController().signal;
function terminal(result: Awaited<ReturnType<Awaited<ReturnType<typeof world.executionFixture>>["rawExecution"]["execute"]>>) {
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done", JSON.stringify(result.run?.lifecycle));
  return result.run;
}

function assertSavedPresentation(h: Awaited<ReturnType<typeof world.executionFixture>>, run: ReturnType<typeof terminal>) {
  const { database, descriptor } = h;
  const { runId } = run.envelope;
  const receipts = createReceiptService({ database, runReader: h.rawExecution.lifecycle, descriptors: [descriptor] });
  const receipt = receipts.ensureReceipt(runId);
  assert.equal(receipt.result, "operator-confirmed");
  assert.equal(receipt.confidence, "partial");
  const confirmed = receipt.actions.find(action => action.taskId === "ucpath/create-hire" && action.kind === "commit");
  assert.ok(confirmed);
  assert.partialDeepStrictEqual(confirmed, { writeState: "operator-confirmed", proved: { proofSource: "operator-attestation" } });
  assert.ok(receipt.observations.some(({ source }) => source.kind === "derived" && source.evidence.includes(evidenceEntryRef(confirmed.id))));
  assert.throws(() => RunEvidenceReceiptSchema.parse({ ...receipt, result: "verified-done", confidence: "verified" }), /independent verification/u);
  assert.throws(() => RunEvidenceReceiptSchema.parse({ ...receipt, confidence: "verified" }), /operator evidence and partial confidence/u);
  const incorrect = receipt.actions.map(action => action.id === confirmed.id ? { ...action, writeState: "verified" } : action);
  assert.throws(() => RunEvidenceReceiptSchema.parse({ ...receipt, actions: incorrect }), /write evidence requires operator attestation/u);

  const { observations } = projectCandidates([{ run, receipt, failures: [] }], [], false);
  assert.deepEqual(observations.map(({ event }) => event.kind), ["operator-confirmed"]);
  const [notice] = observations;
  assert.ok(notice);
  assert.partialDeepStrictEqual(projectEvent(notice.event), { channel: "inbox", title: "Write confirmed by the operator" });
  using logs = bindFixtureLogFiles(database, { path: h.profilePath, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.profilePath) }, true);
  const detail = buildRunDetail(operatorRunDetail(h, { ...database.authority.timelineEvents, ...logs.reader }), runId);
  assert.partialDeepStrictEqual(detail.outcome, { state: "terminal", result: "operator-confirmed" });

  const subject = proposalSubject(descriptor, run.input.parsed.value);
  const duplicates = proposalDuplicates({ runs: () => [run], receipt: () => receipt, preflight: async () => undefined }, descriptor, new Set([subject]));
  const duplicate = duplicates.get(subject)?.[0];
  assert.ok(duplicate);
  assert.equal(duplicate.status, "operator-confirmed");
  assert.match(duplicateReason(duplicate), /^already confirmed by the operator /u);
}

function assertEarlierBuildChoice(h: Awaited<ReturnType<typeof world.executionFixture>>, runId: string) {
  const { database } = h;
  using logs = bindFixtureLogFiles(database, { path: h.profilePath, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.profilePath) }, true);
  const detail = operatorRunDetail(h, { ...database.authority.timelineEvents, ...logs.reader });
  const build = vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    const section = buildRunSection(detail, runId, "parked-write");
    assert.ok(section.section === "parked-write");
    const saved = section.payload.decision?.options.find(option => option.id === "saved");
    assert.ok(saved);
    assert.equal(saved.hint, "Saved leaves the save unresolved");
    assert.equal(saved.recommended, undefined);
  } finally {
    build.mockRestore();
  }
}

async function logsFor(h: Awaited<ReturnType<typeof world.executionFixture>>, runId: string) {
  using logs = bindFixtureLogFiles(h.database, { path: h.profilePath, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.profilePath) }, true);
  const panel = await readRunPanel(operatorRunDetail(h, { ...h.database.authority.timelineEvents, ...logs.reader }), runId, signal());
  return projectRunLogs(snapshotOfPanel(panel), { artifactUrl: () => "unused" }).steps;
}

function availableFailure(deps: ReturnType<typeof operatorRunDetail>, runId: string) {
  const section = buildRunSection(deps, runId, "failure");
  assert.ok(section.section === "failure" && section.payload.state === "available");
  return section.payload.value;
}

function assertCancelled(authority: Awaited<ReturnType<typeof world.executionFixture>>["database"]["authority"], runId: string) {
  const current = authority.runs.get(runId);
  assert.ok(current?.lifecycle.state === "terminal" && current.lifecycle.outcome === "cancelled");
  const result = authority.runResults.get(runId);
  assert.ok(result);
  const evidence = terminalEvidenceResult(result);
  assert.ok(evidence?.kind === "lifecycle-evidence" && evidence.outcome === "cancelled");
  assert.deepEqual(result.dependencies, []);
  assert.deepEqual(authority.failures.listByRun(runId), []);
  return current;
}

describe("public onboarding write execution", () => {
  it.each([
    { nextAction: "Purge", code: "I9_AUDIT_INCONCLUSIVE", reason: "The I-9 audit did not establish whether Section 2 was signed." },
    { nextAction: "Complete Section 2", code: "I9_SEARCH_INCOMPLETE_RECORD", reason: "I-9 search found only records awaiting completion of Section 1 or Section 2." },
  ])("serves $code and retries from the parent before approval", async ({ nextAction, code, reason }) => {
    let reads = 0;
    const h = await world.executionFixture(false, { selectedRow: true, readSigner: input => {
      const rows = ++reads === 1 ? [i9SearchRow({ ...input, nextAction })] : [];
      return createI9Driver(() => undefined, fakeI9Page({ rows }).page).readSection2Signer(input);
    } });
    const root = h.start(), authority = h.database.authority;
    const initial = await h.rawExecution.execute(root, signal());
    assert.equal(initial.outcomes.at(-1)?.state, "failed");
    const [child] = authority.runs.listChildren(root.envelope.runId);
    assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed");
    assert.ok(child.lifecycle.failureId);
    assert.equal(authority.failures.get(child.lifecycle.failureId)?.code, code);
    assert.deepEqual(authority.runCheckpoints.listByItem("i9-lookup", child.envelope.itemId), []);
    const settled = await h.rawExecution.execute(root, signal());
    assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "failed");
    const deps = operatorRunDetail(h);
    const failed = availableFailure(deps, root.envelope.runId);
    assert.equal(failed.display?.observation, `${reason} No profile was created.`);
    const retry = failed.retry;
    assert.ok(retry?.kind === "command" && retry.command === "retry");
    assert.equal(availableFailure(deps, child.envelope.runId).retry, undefined);
    assert.equal(h.rawExecution.kernel.execute({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "run-detail", family: "run", type: retry.command,
      target: { runId: root.envelope.runId, expectedVersion: retry.expectedVersion } }).state, "applied");
    const replacement = authority.runs.listByWorkflow("onboarding").find(run => run.envelope.retryOf === root.envelope.runId);
    assert.ok(replacement);
    const approval = await h.rawExecution.execute(replacement, signal());
    assert.ok(approval.run?.lifecycle.state === "parked-gate" && approval.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
    const [freshChild] = authority.runs.listChildren(replacement.envelope.runId);
    assert.ok(freshChild?.lifecycle.state === "terminal" && freshChild.lifecycle.outcome === "done");
    assert.notEqual(freshChild.envelope.runId, child.envelope.runId);
    const historical = availableFailure(operatorRunDetail(h), root.envelope.runId);
    assert.equal(historical.display?.observation, `${reason} No profile was created.`);
    assert.equal(reads, 2);
    assert.deepEqual(h.database.custody.readProfileResourceCustody().writeIntents, []);
  });

  async function signerChildFailure() {
    const h = await world.executionFixture(false, { selectedRow: true, readSigner: input =>
      createI9Driver(() => undefined, fakeI9Page({ rows: [i9SearchRow({ ...input, nextAction: "Purge" })] }).page).readSection2Signer(input) });
    const root = h.start(), { database } = h, { authority } = database, parentId = root.envelope.runId;
    await h.rawExecution.execute(root, signal());
    const settled = await h.rawExecution.execute(root, signal());
    assert.ok(settled.run?.lifecycle.state === "terminal" && settled.run.lifecycle.outcome === "failed");
    const [child] = authority.runs.listChildren(parentId);
    assert.ok(child?.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed" && child.lifecycle.failureId);
    const failure = authority.failures.get(child.lifecycle.failureId);
    assert.ok(failure?.code === "I9_AUDIT_INCONCLUSIVE");
    assert.equal(failure.runId, child.envelope.runId);
    const deps = operatorRunDetail(h), { canonical } = deps;
    assert.ok(canonical);
    const parent = availableFailure(deps, parentId);
    assert.equal(parent.display?.observation,
      "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
    return { child, failure, parentId, database, authority, deps, canonical, parent };
  }

  it("refuses a mismatched failure identity for an authenticated signer child", async () => {
    const { child, failure, parentId } = await signerChildFailure();
    assert.throws(() => assertTrustEvidenceIdentity(child, { ...failure, runId: parentId }, "delegated I-9 lookup failure"),
      { message: `TRUST_EVIDENCE_IDENTITY_MISMATCH: delegated I-9 lookup failure does not belong to run ${child.envelope.runId}` });
  });

  it.each(["absent", "mismatched"] as const)("serves the parent failure when the signer child observation is %s", async state => {
    const { failure, parentId, database, authority, deps, canonical, parent } = await signerChildFailure();
    const observed = state === "absent" ? undefined : { ...failure, runId: parentId };
    const failures = { ...authority.failures, get: (id: string) =>
      id === failure.failureId ? observed : authority.failures.get(id) };
    const served = availableFailure({ ...deps, canonical: { ...canonical, database: {
      authority: { ...authority, failures }, withAuthorityReadSnapshot: database.withAuthorityReadSnapshot.bind(database),
    } } }, parentId);
    const summary = "The I-9 lookup did not establish a result for this hire. No profile was created.";
    assert.deepEqual(served, { ...parent, summary, display: {
      ...parent.display, observation: `${summary} The delegated I-9 lookup reason could not be verified.`,
    } });
    assert.deepEqual(authority.failures.get(failure.failureId), failure);
  });

  it("settles a cancelled parent and signer child without retaining a late audit result", async () => {
    const waiting = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const captures: string[] = [];
    const h = await world.executionFixture(false, {
      selectedRow: true, readSigner: input => {
        const { page } = fakeI9Page({ rows: [i9SearchRow(input)], onAuditWait: () => {
          waiting.resolve();
          return late.promise;
        } });
        return createI9Driver(() => undefined, page).readSection2Signer(input).finally(() => finished.resolve());
      },
      screenshotCapture: { capture: async ({ trigger, screenshot }) => {
        assert.equal(screenshot.state, "available");
        if (trigger.kind === "task-point") captures.push(trigger.nodeId);
      } },
    });
    const root = h.start(), authority = h.database.authority;
    const abort = new AbortController();
    const yielded = await h.rawExecution.step(root, abort.signal);
    assert.equal(yielded.outcome.state, "yielded-delegation");
    const reading = h.rawExecution.step(root, abort.signal);
    try {
      assert.equal(await Promise.race([waiting.promise.then(() => "waiting"), reading.then(() => "settled")]), "waiting");
      const parent = authority.runs.get(root.envelope.runId);
      assert.ok(parent);
      assert.equal(h.rawExecution.kernel.execute({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
        requestedBy: "local-operator", source: "run-detail", family: "run", type: "cancel",
        target: { runId: root.envelope.runId, expectedVersion: parent.version } }).state, "applied");
      abort.abort();
    } finally {
      late.resolve();
      await reading;
    }
    await finished.promise;
    assert.equal(captures.includes("lookup-source"), false);
    const { run: claimed, claim: { workerId }, outcome } = await reading;
    const children = authority.runs.listChildren(root.envelope.runId);
    assert.deepEqual(children.map(child => child.envelope.runId), [claimed.envelope.runId]);
    assert.equal(claimed.envelope.workflow, "i9-lookup");
    assert.deepEqual(outcome, { state: "abandoned", runId: claimed.envelope.runId, reason: "cancelled" });
    const child = assertCancelled(authority, claimed.envelope.runId);
    assert.deepEqual(authority.runCheckpoints.listByItem("i9-lookup", child.envelope.itemId), []);
    const active = authority.runtimeConfig.get();
    assert.ok(active);
    const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
    const request = { commandId: randomUUID(), workflow: root.envelope.workflow, workerId,
      runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } };
    assert.deepEqual(h.rawExecution.lifecycle.claimNext(request),
      { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
    assert.equal(assertCancelled(authority, root.envelope.runId).claimGeneration, yielded.claim.claimGeneration);
    const detail = buildRunDetail(operatorRunDetail(h), root.envelope.runId);
    assert.deepEqual([detail.header.status, detail.availableSections.includes("failure"), detail.childRetry], ["cancelled", false, undefined]);
    assert.deepEqual(h.rawExecution.lifecycle.claimNext(request), { state: "refused", refusal: { reason: "none-eligible" } });
    assert.equal(h.calls.filter(call => call.system === "i9").length, 1);
    assert.deepEqual(h.database.custody.readProfileResourceCustody().writeIntents, []);
  });

  it("refuses a manually entered CRM record for a different person before capturing the roster", async () => {
    const h = await world.executionFixture(false, { selectedRow: true });
    const { fields, department, recruitmentNumber, recordUrl } = CrmReadHireData.example;
    assert.throws(() => h.plan({ ...h.request,
      selectedStepKeys: h.descriptor.timeline.map(step => step.key).filter(step => step !== "crm-data"),
      stepOmissions: [{ step: "crm-data", facts: {
        ...fields, department, recruitmentNumber, recordUrl, email: "different@example.test", personalEmail: "different@example.test", workEmail: null,
        middleName: null, ssn: null, addressLine2: null, phone: null,
      } }],
    }), (error: unknown) => error instanceof StartStepOmissionRefusedError && error.code === "facts-invalid"
      && error.message === "onboarding start step crm-data omission facts are invalid at: email");
    assert.equal(h.snapshots(), 0);
  });

  it("skips the delegated lookup and every dependent write when there is no observed I-9 result", async () => {
    const h = await world.executionFixture(false, { selectedRow: true });
    const { fields, department, recruitmentNumber, recordUrl, personalEmail } = CrmReadHireData.example;
    const ssn = "123-45-6789", dob = "02/04/2000";
    const root = h.start({ ...h.request, selectedStepKeys: ["ucpath-search"], stepOmissions: [
      { step: "crm-data", facts: { ...fields, department, recruitmentNumber, recordUrl, personalEmail, workEmail: null,
        middleName: null, ssn, addressLine2: null, phone: null, dob } },
      { step: "i9-search", facts: { i9Status: "Not found", profileId: null } },
      { step: "hire-review", facts: { decision: "Undecided", emplId: null } },
      { step: "reference-check", facts: { referenceResult: "Not checked" } },
      { step: "i9-creation", facts: {} },
      { step: "ucpath-hire", facts: {} },
      { step: "master-results", facts: {} },
    ] });
    const run = terminal(await h.rawExecution.execute(root, signal()));
    assert.deepEqual(h.database.authority.runs.listChildren(root.envelope.runId), []);
    assert.deepEqual(h.database.authority.gateResults.listByRun(root.envelope.runId), []);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    const result = h.database.authority.runResults.get(root.envelope.runId);
    assert.ok(result);
    assert.partialDeepStrictEqual(result.result.value, { state: "completed-with-manual-steps" });
    const { receipt } = deriveRunEvidenceReceipt({ descriptor: h.descriptor, run, result,
      checkpoints: h.database.authority.runCheckpoints.listByItem(h.descriptor.id, run.envelope.itemId) });
    const omittedMaster = deriveEvidenceEntryId(receipt.receiptId, "output", "rosterAccess.step");
    assert.partialDeepStrictEqual(receipt.output.find(entry => entry.id === omittedMaster), { value: { value: "master-results" } });

    using logs = bindFixtureLogFiles(h.database, { path: h.profilePath, stateRoot: h.stateRoot, admission: boundProfileAdmission(h.profilePath) }, true);
    const rerun = composeDataQueries(operatorRunDetail(h, { ...h.database.authority.timelineEvents, ...logs.reader }))
      .rerunValues({ runId: run.envelope.runId, expectedVersion: run.version });
    assert.ok(rerun.state === "available", JSON.stringify(rerun));
    assert.equal(rerun.snapshot.typed?.some(entry => entry.step === "crm-data"), false);
    assert.ok(rerun.snapshot.typed?.some(entry => entry.step === "i9-search" && entry.facts.i9Status === "Not found"));
    const wire = JSON.stringify(rerun);
    for (const hidden of [ssn, "123456789", dob, fields.address, recordUrl]) assert.equal(wire.includes(hidden), false);
    const crm = startRowsOf({ steps: projectStartSteps(h.descriptor), rows: projectStartRows(h.descriptor).map(startRowWire) })
      .find(row => row.key === "crm-data");
    assert.ok(crm);
    assert.equal(sourceBadge(crm, rerun.snapshot), "skipped");
    assert.equal(preselectionBadge(crm, rerun.snapshot), "skipped");
  });

  it("records a hire done outside Relay without staging it, opening a write intent, or filling unverified master results", async () => {
    const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
    const h = await world.executionFixture(false, { mode: "rehire", selectedRow: true, ssn: "123-45-6789",
      personMatch: { hits: [person], confirmed: [person], dropped: [] } });
    const skipped = ["ucpath-hire", "master-results"];
    const root = h.start({ ...h.request,
      selectedStepKeys: h.descriptor.timeline.map(step => step.key).filter(step => !skipped.includes(step)),
      stepOmissions: skipped.map(step => ({ step, facts: {} })),
    });
    terminal(await h.rawExecution.execute(root, signal()));
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []);
    assert.ok(h.hire.events.every(event => !event.startsWith("prepare:hire:") && event !== "commit:hire"));
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);

    const logs = await logsFor(h, root.envelope.runId);
    assert.match(logPlainText(logs.filter(step => step.title === "File and verify the UCPath hire")), /Done outside Relay/u);
  });

  it("validates the typed entry sheet against the saved roster and sends the typed values to the next read", async () => {
    const h = await world.executionFixture(false, { selectedRow: true, crmReadFails: true, dryRun: true });
    const { fields, department, recruitmentNumber, recordUrl, personalEmail } = CrmReadHireData.example;
    const root = h.start({ ...h.request,
      selectedStepKeys: h.descriptor.timeline.map(step => step.key).filter(step => step !== "crm-data"),
      stepOmissions: [{ step: "crm-data", facts: {
        ...fields, department, recruitmentNumber, recordUrl, personalEmail, workEmail: null,
        middleName: null, ssn: "123-45-6789", addressLine2: null, phone: null, dob: "02/04/2000",
      } }],
    });
    const executed = await h.rawExecution.execute(root, signal());
    assert.ok(executed.run?.lifecycle.state === "parked-gate" && executed.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE,
      JSON.stringify(executed.run?.lifecycle));
    assert.equal(h.calls.some(call => call.system === "crm"), false);
    assert.deepEqual(h.calls.find(call => call.system === "ucpath")?.input,
      { firstName: "Fixture", lastName: "Hire", dob: "02/04/2000", ssn: "123456789" });
    const logs = logPlainText(await logsFor(h, root.envelope.runId));
    assert.match(logs, /SSN \(if listed\): Not shown/u);
    assert.doesNotMatch(logs, /123-45-6789|123456789/u);
  });

  it("starts from the selected saved row, parks before all writes, then files three fenced receipts and patches only the captured live master", async () => {
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true }), root = h.start();
    assert.deepEqual(RunWorkbookReferenceSchema.parse(root.input.workbookReferences?.[0].value).request.selectedRow, { sheetId: "people", rowId: "people-person" });
    const review = await h.rawExecution.execute(root, signal());
    assert.equal(review.run?.lifecycle.state, "parked-gate", JSON.stringify(h.database.authority.failures.listByRun(root.envelope.runId)));
    assert.equal(review.run.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId, ONBOARDING_WRITE_REVIEW_GATE);
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false); assert.equal(h.hire.events.includes("commit:hire"), false);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value);
    assert.equal(output.state, "filed"); assert.equal(output.i9.state, "verified"); assert.equal(output.hireWrite.state, "verified");
    assert.equal(h.database.authority.writeIntents.listByRun(root.envelope.runId).filter(intent => intent.status === "committed").length, 3);
    assert.deepEqual(h.i9.events.filter(event => event.startsWith("commit:")), ["commit:profile", "commit:remote"]);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(h.hire.events.at(-1), "probe:hire");
    const master = h.library.read(h.id); assert.ok(master);
    assert.deepEqual(master.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, "T009000001"]);
    assert.equal(h.repository.runOperations(root.envelope.runId).length, 1);
    assert.equal(h.repository.list().length, 1);
  });

  it("settles Saved after both I-9 writes and continues through the independent hire receipt and master fill", async () => {
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true,
      hire: { submitFailure: new Error("Synthetic lost hire response") } });
    const root = h.start();
    const parked = await h.execution.execute(root, signal());
    assert.ok(parked.run?.lifecycle.state === "parked-write");
    const runId = root.envelope.runId;
    const { writeIntents } = h.database.authority;
    const intents = writeIntents.listByRun(runId);
    assert.deepEqual(intents.filter(intent => intent.status === "committed").map(intent => intent.taskId).sort(), ["i9/create-profile", "i9/create-remote-record"]);
    const hire = intents.find(intent => intent.taskId === "ucpath/create-hire");
    assert.ok(hire?.status === "parked");
    assert.equal(h.hire.rows.length, 1);
    assertEarlierBuildChoice(h, runId);
    const observedStates: string[] = [];
    const read = h.hire.scanHireTransactions.bind(h.hire);
    h.hire.scanHireTransactions = async input => {
      observedStates.push(writeIntents.get(hire.writeIntentId)?.status ?? "missing");
      return read(input);
    };
    assert.equal(h.rawExecution.kernel.execute({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "run", type: "recheck-write",
      target: { runId, expectedVersion: parked.run.version, writeIntentId: hire.writeIntentId, intentGeneration: hire.generation,
        writeAttemptId: hire.currentAttemptId, bindingProofDigest: hire.bindingProofDigest },
      payload: { occurrenceKeyDigest: hire.idempotencyKeyDigest, operatorConfirmedSaved: true },
    }).state, "applied");
    const done = terminal(await h.rawExecution.execute(root, signal()));
    assert.deepEqual(observedStates, ["parked", "committed"]);
    assert.equal(writeIntents.getPublication(hire.writeIntentId)?.ledger.proofSource, "operator-attestation");
    assert.equal(writeIntents.get(hire.writeIntentId)?.generation, hire.generation);
    assert.deepEqual(h.i9.events.filter(event => event.startsWith("commit:")), ["commit:profile", "commit:remote"]);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(h.repository.runOperations(runId).length, 1);
    assert.ok(h.database.authority.runCheckpoints.listByRunAttempt(root.envelope.workflow, root.envelope.itemId, runId, root.envelope.attempt)
      .some(checkpoint => checkpoint.nodeId === "hire-receipt"));
    assertSavedPresentation(h, done);
  });

  it("starts from the second worksheet's picked row, files one hire and fills every agreeing copy", async () => {
    const h = await world.executionFixture(false, { match: "unique", second: "worksheet", selectedRow: "archive", mode: "new-hire", newHireReceiptEid: EidSchema.parse("10800000") });
    const root = h.start();
    assert.deepEqual(root.input.workbookReferences?.map(bound => RunWorkbookReferenceSchema.parse(bound.value).request.selectedRow),
      [undefined, { sheetId: "archive", rowId: "archive-person" }]);
    const review = await h.rawExecution.execute(root, signal());
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value);
    assert.equal(output.state, "filed");
    assert.ok(output.rosterAccess.state === "batch-recorded");
    assert.deepEqual(output.rosterAccess.rows.map(row => [row.sheetId, row.state === "recorded" ? row.receiptState : row.code]),
      [["archive", "applied"], ["people", "applied"]]);
    assert.deepEqual(h.library.read(h.id).workbook.sheets.map(sheet => sheet.rows[1].cells.slice(3).map(cell => cell.value)),
      [["10800000", "T009000001"], ["10800000", "T009000001"]]);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(h.repository.runOperations(root.envelope.runId).length, 2);
  });

  it("fills the gate-chosen row and its agreeing copy, leaving the disagreeing row untouched", async () => {
    const h = await world.executionFixture(false, { match: "unique", second: "conflicting-worksheet", mode: "new-hire", newHireReceiptEid: EidSchema.parse("10800000") });
    assert.ok(h.secondId);
    const root = h.start();
    assert.equal((await h.rawExecution.step(root, signal())).outcome.state, "parked-gate");
    const resolution = h.section(root).referenceChoices?.[0]?.resolution;
    assert.ok(resolution?.state === "available");
    const legal = resolution.candidates.map(candidate => candidate.values.find(cell => cell.fieldId === "fullName")?.value);
    assert.deepEqual([...legal].sort(), ["Fixture Hire", "Fixture Hire", "Other Hire"]);
    const picked = resolution.candidates.findIndex((candidate, index) => candidate.sheetId === "people" && legal[index] === "Fixture Hire");
    assert.equal(h.kernel.execute(h.choice(root, picked)).state, "applied");
    terminal(await h.execution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value);
    assert.equal(output.state, "filed");
    assert.ok(output.rosterAccess.state === "batch-recorded");
    assert.deepEqual(output.rosterAccess.rows.map(row => [row.libraryId, row.sheetId, row.state === "recorded" ? row.receiptState : row.code]),
      [[h.id, "people", "applied"], [h.id, "archive", "applied"]]);
    assert.deepEqual(h.library.read(h.id).workbook.sheets.map(sheet => sheet.rows[1].cells.slice(3).map(cell => cell.value)),
      [["10800000", "T009000001"], ["10800000", "T009000001"]]);
    assert.deepEqual(h.library.read(h.secondId).workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, null]);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  });

  it("refuses the parked roster choice when the shared spreadsheet revision changes", async () => {
    const h = await world.executionFixture(false, { match: "unique", second: "conflicting-worksheet", mode: "new-hire", newHireReceiptEid: EidSchema.parse("10800000") });
    const root = h.start();
    assert.equal((await h.rawExecution.step(root, signal())).outcome.state, "parked-gate");
    const outdated = h.choice(root);
    h.edit(workbook => { workbook.sheets[1].rows[1].cells[1].value = "Renamed Hire"; });
    assert.equal(h.kernel.execute(outdated).state, "rejected");
    const resolution = h.section(root).referenceChoices?.[0]?.resolution;
    assert.deepEqual(resolution, { state: "unavailable", code: "WORKBOOK_ROW_CHOICE_UNAVAILABLE", candidates: [] });
    assert.equal(h.database.authority.gateResults.listByRun(root.envelope.runId).length, 0);
    assert.equal(h.database.authority.runs.get(root.envelope.runId)?.lifecycle.state, "parked-gate");
    assert.deepEqual(h.library.read(h.id).workbook.sheets.map(sheet => sheet.rows[1].cells.slice(1).map(cell => cell.value)),
      [["Fixture Hire", null, null, null], ["Renamed Hire", null, null, null]]);
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 0);
  });

  it("reports the workbook row that conflicts and keeps the verified fill for the other copy", async () => {
    const h = await world.executionFixture(false, { match: "unique", second: "same", selectedRow: true });
    assert.ok(h.secondId);
    const root = h.start();
    await h.rawExecution.execute(root, signal());
    const before = h.library.read(h.secondId), edited = structuredClone(before.workbook);
    edited.sheets[0].rows[1].cells[4].value = "T009000007";
    h.library.save(h.secondId, before.version, edited);
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value);
    assert.equal(output.state, "master-review-required");
    assert.ok(output.rosterAccess.state === "batch-recorded");
    assert.deepEqual(output.rosterAccess.rows.map(row => [row.libraryId, row.state === "recorded" ? row.receiptState : row.code]),
      [[h.id, "applied"], [h.secondId, "resolve-required"]]);
    assert.equal(h.library.read(h.id).workbook.sheets[0].rows[1].cells[4].value, "T009000001");
    assert.equal(h.library.read(h.secondId).workbook.sheets[0].rows[1].cells[4].value, "T009000007");
    assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  });

  it("refuses Rerun of the hire step after a cancelled run filed the hire", async () => {
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true, cancelAfterFiling: true }), root = h.start();
    await h.execution.execute(root, signal());
    const source = h.database.authority.runs.get(root.envelope.runId);
    assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.outcome === "cancelled", JSON.stringify(source?.lifecycle));
    const committed = h.database.authority.writeIntents.listByRun(root.envelope.runId).filter(intent => intent.status === "committed");
    assert.equal(committed.length, 3);
    assert.throws(() => previewRerunWarnings(h.database.authority, h.descriptor, RerunSourceSchema.parse({ runId: source.envelope.runId,
      expectedVersion: source.version, intent: "rerun", selectedStepKeys: h.descriptor.timeline.map(step => step.key) })), /one-time transaction is already recorded/u);
  });

  it("G-T1 applies a delayed write-review decision and re-reads hire findings before previews", async () => {
    const h = await world.executionFixture(false, { match: "unique", dryRun: true }), root = h.start();
    const review = await h.rawExecution.execute(root, signal());
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE,
      JSON.stringify(review.run?.lifecycle));
    const findings = () => h.database.authority.runCheckpoints.listByAttempt(
      root.envelope.workflow, root.envelope.itemId, "hire-findings", root.envelope.attempt,
    );
    assert.equal(findings().length, 1);

    h.clock.advanceWall(60_000);
    const decidedAt = h.clock.now().toISOString();
    const decision = h.approve(root, { decision: "new-hire", ruledOut: [] });
    assert.equal(decision.state, "applied", JSON.stringify(decision));
    terminal(await h.rawExecution.execute(root, signal()));

    const executions = findings();
    assert.equal(executions.length, 2);
    assert.ok(executions[1].claimGeneration > executions[0].claimGeneration);
    assert.ok(executions[1].writtenAt >= decidedAt);
    assert.ok(executions[1].provenance.length > 0);
    assert.ok(executions[1].provenance.every(fact => fact.observedAt >= decidedAt));
    assert.deepEqual(h.database.authority.failures.listByRun(root.envelope.runId), []);
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const preview = RunDryRunPreviewResultSchema.parse(stored.result.value);
    assertNewProfilePreview(preview);
    assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(root.envelope.runId),
      { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false);
    assert.equal(h.hire.events.includes("commit:hire"), false);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  });

  it("skips both I-9 transactions for a reviewed independently confirmed existing employee", async () => {
    const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true, mode: "rehire", personMatch: { hits: [person], confirmed: [person], dropped: [] } });
    const root = h.start();
    const review = await h.rawExecution.execute(root, signal()); assert.equal(review.run?.lifecycle.state, "parked-gate", JSON.stringify(h.database.authority.failures.listByRun(root.envelope.runId)));
    assert.equal(h.approve(root, { decision: "existing-person", emplId: person.emplId, confirmedBy: "person-org" }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    assert.deepEqual(h.i9.events, []); assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
    assert.equal(h.database.authority.runs.listChildren(root.envelope.runId).length, 0);
    const intents = h.database.authority.writeIntents.listByRun(root.envelope.runId); assert.equal(intents.length, 1); assert.equal(intents[0]?.status, "committed");
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value); assert.deepEqual(output.i9, { state: "not-required" });
    assert.equal(output.hireWrite.receipt.emplId, person.emplId);
    const master = h.library.read(h.id); assert.ok(master);
    assert.deepEqual(master.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [person.emplId, "T009000001"]);
  });

  it("retains operator-owned master edits as a resolve-required receipt without overwriting them", async () => {
    const h = await world.executionFixture(false, { match: "unique" }), root = h.start();
    await h.rawExecution.execute(root, signal());
    h.edit(workbook => { workbook.sheets[0].rows[1].cells[4].value = "T009000007"; });
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = OnboardingResultSchema.parse(stored.result.value);
    assert.equal(output.state, "master-review-required");
    assert.ok(output.rosterAccess.state === "recorded" && output.rosterAccess.receiptState === "resolve-required");
    assert.deepEqual(h.library.read(h.id)?.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, "T009000007"]);
    assert.equal(h.repository.runOperations(root.envelope.runId).length, 1);
  });

  it("refuses changed current filing status before publishing any master results", async () => {
    const h = await world.executionFixture(false, { match: "unique" }), root = h.start();
    const read = h.hire.scanHireTransactions.bind(h.hire); let savedReads = 0;
    h.hire.scanHireTransactions = async input => {
      if (h.hire.rows.length > 0 && ++savedReads === 2) h.hire.rows[0].approvalStatus = "Denied";
      return read(input);
    };
    const outcome = await h.execution.execute(root, signal());
    assert.ok(outcome.run?.lifecycle.state === "terminal" && outcome.run.lifecycle.outcome === "failed");
    assert.equal(h.database.authority.failures.listByRun(root.envelope.runId)[0]?.nodeId, "hire-receipt");
    assert.equal(h.database.authority.failures.listByRun(root.envelope.runId)[0]?.code, "UCPATH_HIRE_REFUSED");
    assert.equal(h.database.authority.writeIntents.listByRun(root.envelope.runId).filter(intent => intent.status === "committed").length, 3);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  });

  for (const role of ["profile", "remote", "hire"] as const) it(`parks an UNKNOWN public ${role} write before any master fill`, async () => {
    const failure = new Error("Synthetic lost submit response");
    const h = await world.executionFixture(false, { match: "unique",
      ...(role === "hire" ? { hire: { submitFailure: failure } } : { i9: { [role === "profile" ? "profileSubmitFailure" : "remoteSubmitFailure"]: failure } }) });
    const root = h.start(), outcome = await h.execution.execute(root, signal());
    assert.equal(outcome.run?.lifecycle.state, "parked-write");
    const parked = h.database.authority.writeIntents.listByRun(root.envelope.runId).filter(intent => intent.status === "parked");
    assert.equal(parked.length, 1); assert.equal(parked[0].generation, 1);
    assert.equal((role === "hire" ? h.hire.events : h.i9.events).filter(event => event === `commit:${role}`).length, 1);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  });

});
