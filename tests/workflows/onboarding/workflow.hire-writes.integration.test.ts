import { projectFailureForOperator } from "../../../src/models/trust/failure.js";
import { createDeterministicI9Driver } from "../../../src/backend/systems/i9/driver/fake.js";
import { RunWorkbookSelectedRowReferenceSchema } from "../../../src/models/dashboard/workbooks.js";
import { I9SignerOutputSchema } from "../../../src/models/systems/i9/read-section2-signer.js";
import { EidSchema, WriteIntentIdSchema } from "../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { createCommandKernel } from "../../../src/backend/runs/commands/command-kernel.js";
import { runContinuationPort } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../src/backend/runs/settings/run-settings.js";
import { createWriteResolutionExecutor } from "../../../src/backend/runtime/writes/write-recovery.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest } from "../../../src/rules/write-safety/write-safety.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { OnboardingResultSchema } from "../../../src/models/workflows/onboarding/result.js";
import { RunDryRunPreviewResultSchema } from "../../../src/models/run/result.js";
import { DRY_RUN_I9_PROFILE_ID, containsDryRunSample } from "../../../src/models/workflow/dry-run.js";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../support/fixtures/intake-kernel-seams.js";
import { unusedWorkerPool } from "../../support/helpers/backend/unused-worker-pool.js";

const legacy = vi.hoisted(() => ({ queueAbsence: false }));
vi.mock("../../../src/rules/write-safety/parked-resolution.js", async importOriginal => {
  const rules = await importOriginal<typeof import("../../../src/rules/write-safety/parked-resolution.js")>();
  return { ...rules, operatorAbsenceRetryRefusal: (taskId: string) =>
    legacy.queueAbsence ? undefined : rules.operatorAbsenceRetryRefusal(taskId) };
});

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);
const signal = () => new AbortController().signal;
function terminal(result: Awaited<ReturnType<Awaited<ReturnType<typeof world.executionFixture>>["rawExecution"]["execute"]>>) {
  assert.ok(result.run?.lifecycle.state === "terminal" && result.run.lifecycle.outcome === "done", JSON.stringify(result.run?.lifecycle));
  return result.run;
}

async function parkedOnboardingWrite(role: "profile" | "hire") {
  const failure = new Error("Synthetic lost submit response");
  const h = await world.executionFixture(false, { match: "unique",
    ...(role === "hire" ? { hire: { submitFailure: failure } } : { i9: { profileSubmitFailure: failure } }) });
  const root = h.start();
  const { run } = await h.execution.execute(root, signal());
  assert.ok(run?.lifecycle.state === "parked-write");
  const authority = h.database.authority;
  const intent = authority.writeIntents.get(run.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  assert.equal(intent.taskId, role === "hire" ? "ucpath/create-hire" : "i9/create-profile");
  const descriptor = compileWorkflow(onboardingWorkflow).descriptor;
  const lifecycle = h.rawExecution.lifecycle;
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({ authority: h.database, lifecycle, descriptors, ids, clock: h.clock, appVersion: "0.1.0",
    configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ authority: h.database, descriptors, ids, continuation: runContinuationPort(lifecycle) }) });
  const runId = run.envelope.runId, now = h.clock.now().toISOString();
  const resolve = (type: "resolve-write-absent" | "recheck-write") => kernel.execute({ commandId: randomUUID(), requestedAt: now,
    requestedBy: "local-operator", source: "dashboard", family: "run", type,
    target: { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } });
  return { h, root, run, intent, authority, lifecycle, now, resolve };
}

type ParkedOnboarding = Awaited<ReturnType<typeof parkedOnboardingWrite>>;

function claimRunning({ authority, lifecycle, now }: ParkedOnboarding, run: ParkedOnboarding["run"]) {
  const worker = authority.workerSlots.active(run.envelope.workflow)[0];
  assert.ok(worker);
  const claimed = lifecycle.claimNext({ commandId: randomUUID(), workflow: run.envelope.workflow, workerId: worker.workerId,
    runtimeConfig: selectRunRuntime(authority) });
  assert.ok(claimed.state === "applied");
  assert.equal(claimed.run.envelope.runId, run.envelope.runId);
  const claim = { workerId: worker.workerId, claimGeneration: claimed.run.claimGeneration };
  const base = { workerId: worker.workerId, claimedAt: now, heartbeatAt: now };
  assert.equal(authority.runs.transition({ runId: run.envelope.runId, expectedVersion: claimed.run.version,
    claim, now, lifecycle: { state: "validating", ...base } }).state, "applied");
  assert.equal(authority.runs.transition({ runId: run.envelope.runId, expectedVersion: claimed.run.version + 1,
    claim, now, lifecycle: { state: "running", ...base } }).state, "applied");
  return claim;
}

function fenceRecords({ intent, now }: ParkedOnboarding, run: ParkedOnboarding["run"], generation: number, version: number,
  writeIntentId = intent.writeIntentId, idempotencyKey = intent.idempotencyKey) {
  const writeAttemptId = randomUUID();
  const bindingProof = { ...intent.bindingProof, proofId: randomUUID(), observedAt: now,
    runId: run.envelope.runId, attempt: run.envelope.attempt };
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const { parkedCode: _code, message: _message, authorityReason: _reason, recheck: _recheck, ...parked } = intent;
  const fence = { ...parked, status: "attempting", writeIntentId, idempotencyKey,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest(intent.system, idempotencyKey), itemId: run.envelope.itemId,
    runId: run.envelope.runId, runAttempt: run.envelope.attempt, bindingProof, bindingProofDigest, currentAttemptId: writeAttemptId,
    generation, version, fencedAt: now, updatedAt: now };
  const attempt = { writeAttemptId, writeIntentId, generation, runId: run.envelope.runId,
    runAttempt: run.envelope.attempt, leaseId: bindingProof.leaseId, bindingProof, bindingProofDigest,
    fencedAt: now, recordedAt: now, outcome: { state: "attempting" } };
  return { intent: fence, attempt };
}

describe("released onboarding write retry safety", () => {
  for (const role of ["profile", "hire"] as const) {
    it(`refuses Not saved for a parked ${role} without effects`, async () => {
      const { h, run, intent, authority, resolve } = await parkedOnboardingWrite(role);
      const events = [...h.calls, ...h.hire.events, ...h.i9.events];
      const result = resolve("resolve-write-absent");
      assert.ok(result.state === "rejected", result.state);
      assert.equal(result.code, "invalid-state");
      assert.match(result.message, /search the target system under the old and new details/iu);
      assert.deepEqual([...h.calls, ...h.hire.events, ...h.i9.events], events);
      assert.deepEqual(authority.runs.get(run.envelope.runId), run);
      assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), intent);
    });

    it(`refuses the fence of a ${role} retry queued by the released command`, async () => {
      const context = await parkedOnboardingWrite(role);
      const { h, root, run, intent, authority, now, resolve } = context;
      legacy.queueAbsence = true;
      try { assert.equal(resolve("resolve-write-absent").state, "applied"); }
      finally { legacy.queueAbsence = false; }
      const retryable = authority.writeIntents.get(intent.writeIntentId);
      assert.ok(retryable?.status === "retryable" && retryable.settlement.state === "operator-confirmed-absent");
      const claim = claimRunning(context, run);
      const attempts = authority.writeAttempts.listByIntent(intent.writeIntentId);
      const fence = fenceRecords(context, run, retryable.generation + 1, retryable.version + 1);
      const events = [...h.calls, ...h.hire.events, ...h.i9.events];
      try {
        h.database.withAuthorityTransaction(() => {
          const message = /search the target system under the old and new details/iu;
          assert.throws(() => authority.writeIntents.refenceRetryable({ claim, expectedVersion: retryable.version, ...fence }), message);
          assert.throws(() => authority.writeIntents.fenceAttempt({ claim,
            ...fenceRecords(context, run, 1, 1, WriteIntentIdSchema.parse(randomUUID()), `${intent.idempotencyKey}|corrected`) }), message);
        });
      } finally {
        const current = authority.runs.get(run.envelope.runId);
        assert.ok(current);
        assert.equal(authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: current.version,
          claim, cause: "recovery", now }).state, "applied");
      }
      const resumed = (await h.rawExecution.execute(root, signal())).run;
      assert.ok(resumed?.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "failed");
      assert.ok(resumed.lifecycle.failureId);
      const failure = authority.failures.get(resumed.lifecycle.failureId);
      assert.ok(failure);
      assert.match(failure.summary, /search the target system under the old and new details/iu);
      assert.equal(failure.code, "ONBOARDING_UNRESOLVED_WRITE");
      assert.match(projectFailureForOperator(failure, true).summary, /search UCPath and I-9 under the old and new details.*keeps refusing new hire and profile submissions for this item, even after a manual filing/iu);
      assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), retryable);
      assert.deepEqual(authority.writeAttempts.listByIntent(intent.writeIntentId), attempts);
      assert.deepEqual([...h.calls, ...h.hire.events, ...h.i9.events], events);
    });
  }

  it("refuses a moved-key fence while the same item's hire is still parked", async () => {
    const context = await parkedOnboardingWrite("hire");
    const { h, run, intent, authority, resolve, now } = context;
    assert.equal(resolve("recheck-write").state, "applied");
    const claim = claimRunning(context, run);
    const fence = fenceRecords(context, run, 1, 1, WriteIntentIdSchema.parse(randomUUID()), `${intent.idempotencyKey}|corrected`);
    const profile = authority.writeIntents.listByRun(run.envelope.runId).find(write => write.taskId === "i9/create-profile");
    assert.ok(profile?.status === "committed");
    const profileKey = profile.idempotencyKey.replace("|hire|", "|corrected|");
    assert.notEqual(profileKey, profile.idempotencyKey);
    const profileFence = fenceRecords(context, run, 1, 1, WriteIntentIdSchema.parse(randomUUID()), profileKey);
    const bindingProof = { ...profile.bindingProof, proofId: randomUUID(), observedAt: now };
    const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
    try {
      h.database.withAuthorityTransaction(() => {
        assert.throws(() => authority.writeIntents.fenceAttempt({ claim, ...fence }), /search the target system under the old and new details/iu);
        assert.throws(() => authority.writeIntents.fenceAttempt({ claim,
          intent: { ...profileFence.intent, system: "i9", taskId: profile.taskId, idempotencyKeyDigest: deriveIdempotencyKeyDigest("i9", profileKey), bindingProof, bindingProofDigest },
          attempt: { ...profileFence.attempt, leaseId: bindingProof.leaseId, bindingProof, bindingProofDigest },
        }), /search the target system under the old and new details/iu);
      });
      assert.equal(authority.writeIntents.get(profileFence.intent.writeIntentId), undefined);
      assert.equal(authority.writeIntents.get(fence.intent.writeIntentId), undefined);
      assert.equal(authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
    } finally {
      const current = authority.runs.get(run.envelope.runId);
      assert.ok(current);
      assert.equal(authority.runs.requeue({ runId: run.envelope.runId, expectedVersion: current.version,
        claim, cause: "recovery", now }).state, "applied");
    }
  });

  it("does not save a second profile on a corrected-name start while the earlier hire is parked", async () => {
    const { h, root, intent, authority, resolve } = await parkedOnboardingWrite("hire");
    const profile = authority.writeIntents.listByRun(root.envelope.runId).find(write => write.taskId === "i9/create-profile");
    assert.equal(profile?.status, "committed");
    assert.equal(h.i9.profiles.length, 1);
    assert.equal(resolve("recheck-write").state, "applied");
    const { run } = await h.rawExecution.execute(root, signal());
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    assert.equal(authority.writeIntents.get(intent.writeIntentId)?.status, "parked");

    h.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Corrected, Fixture"; });
    const selection = { ...h.selection, versionId: h.library.libraryVersion(h.id).version.id, expectedVersion: h.library.read(h.id).version };
    const next = h.start({ ...h.request, workbookReferences: [selection] });
    assert.equal(next.envelope.itemId, root.envelope.itemId);
    const scanHire = h.hire.scanHireTransactions.bind(h.hire);
    h.hire.scanHireTransactions = async input => {
      const scan = await scanHire(input);
      return { ...scan, rows: scan.rows.filter(row => row.displayedName === `${input.employee.firstName} ${input.employee.lastName}`) };
    };
    const refused = await h.execution.execute(next, signal());
    assert.ok(refused.run?.lifecycle.state === "terminal" && refused.run.lifecycle.outcome === "failed");
    assert.ok(refused.run.lifecycle.failureId);
    const failure = authority.failures.get(refused.run.lifecycle.failureId);
    assert.ok(failure);
    assert.equal(failure.nodeId, "i9-profile-save");
    assert.match(failure.summary, /refusing to relabel a completed external write/u);
    assert.equal(h.i9.events.filter(event => event === "commit:profile").length, 1);
    assert.equal(h.i9.profiles.length, 1);
    assert.deepEqual(authority.writeIntents.listByRun(next.envelope.runId), []);
    assert.equal(authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  });

  it("closes a staged profile and settles the new run when the fence refuses a corrected-name retry", async () => {
    const { h, root, intent, authority, resolve } = await parkedOnboardingWrite("profile");
    legacy.queueAbsence = true;
    try { assert.equal(resolve("resolve-write-absent").state, "applied"); }
    finally { legacy.queueAbsence = false; }
    const queued = await h.rawExecution.execute(root, signal());
    assert.ok(queued.run?.lifecycle.state === "terminal" && queued.run.lifecycle.outcome === "failed");
    const unresolved = authority.writeIntents.get(intent.writeIntentId);
    assert.equal(unresolved?.status, "retryable");
    h.edit(workbook => { workbook.sheets[0].rows[1].cells[1].value = "Corrected, Fixture"; });
    const selection = { ...h.selection, versionId: h.library.libraryVersion(h.id).version.id, expectedVersion: h.library.read(h.id).version };
    const next = h.start({ ...h.request, workbookReferences: [selection] });
    assert.equal(next.envelope.itemId, root.envelope.itemId);
    const missed = createDeterministicI9Driver({ lookup: { i9Status: "not-found", signerName: "" }, now: h.clock.now().toISOString() });
    h.i9.probeProfile = async input => {
      assert.equal(input.lastName, "Corrected");
      assert.equal(input.ssn, null);
      return missed.probeProfile(input);
    };
    const events = h.i9.events.length;
    const traceStart = h.sessions.trace().length;
    const refused = await h.execution.execute(next, signal());
    assert.ok(refused.run?.lifecycle.state === "terminal" && refused.run.lifecycle.outcome === "failed");
    assert.ok(refused.run.lifecycle.failureId);
    const failure = authority.failures.get(refused.run.lifecycle.failureId);
    assert.ok(failure);
    assert.equal(failure.nodeId, "i9-profile-save");
    assert.equal(failure.code, "ONBOARDING_UNRESOLVED_WRITE", failure.summary);
    assert.match(projectFailureForOperator(failure, true).summary, /search UCPath and I-9 under the old and new details.*keeps refusing new hire and profile submissions for this item, even after a manual filing/iu);
    assert.ok(h.i9.events.slice(events).includes("prepare:profile-readback"));
    assert.equal(h.i9.events.filter(event => event === "commit:profile").length, 1);
    assert.equal(h.i9.profiles.length, 1);
    assert.deepEqual(authority.writeIntents.listByRun(next.envelope.runId), []);
    assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), unresolved);
    const trace = h.sessions.trace().slice(traceStart);
    const staged = trace.findLast(event => event.kind === "open" && event.system === "i9");
    assert.ok(staged);
    assert.ok(trace.some(event => event.kind === "close" && event.sessionId === staged.sessionId && event.reason === "poisoned"));
  });

  it("allows a different item's hire fence while the first item's hire is parked", async () => {
    const context = await parkedOnboardingWrite("hire");
    const { h, run, intent, authority, now } = context;
    const another = h.start({ ...h.request, submissions: [{ ...h.request.submissions[0], email: "other@example.test" }],
      workbookReferences: [{ ...h.selection, sheetId: "archive" }] });
    assert.notEqual(another.envelope.itemId, run.envelope.itemId);
    const claim = claimRunning(context, another);
    const fence = fenceRecords(context, another, 1, 1, WriteIntentIdSchema.parse(randomUUID()), "ucpath:hire|other@example.test|2027-01-01|00000001");
    const rollback = new Error("Roll back the synthetic fence");
    try {
      assert.throws(() => h.database.withAuthorityTransaction(() => {
        assert.equal(authority.writeIntents.fenceAttempt({ claim, ...fence }).state, "fenced");
        throw rollback;
      }), error => error === rollback);
      assert.deepEqual(authority.writeIntents.get(intent.writeIntentId), intent);
    } finally {
      const current = authority.runs.get(another.envelope.runId);
      assert.ok(current);
      assert.equal(authority.runs.requeue({ runId: another.envelope.runId, expectedVersion: current.version,
        claim, cause: "recovery", now }).state, "applied");
    }
  });

  it("reproduces the released Saved resume failure for a hire behind an earlier transaction", async () => {
    const { h, root, intent, authority, resolve } = await parkedOnboardingWrite("hire");
    assert.equal(resolve("recheck-write").state, "applied");
    const events = [...h.calls, ...h.hire.events, ...h.i9.events];
    const { run } = await h.rawExecution.execute(root, signal());
    assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
    assert.ok(run.lifecycle.failureId);
    const failure = authority.failures.get(run.lifecycle.failureId);
    assert.match(failure?.summary ?? "", /cannot resume across transaction node "i9-profile-save"/u);
    assert.equal(authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
    assert.deepEqual([...h.calls, ...h.hire.events, ...h.i9.events], events);
  });
});

describe("public onboarding write execution", () => {
  it("starts from the selected saved row, parks before all writes, then files three fenced receipts and patches only the captured live master", async () => {
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true }), root = h.start();
    assert.deepEqual(RunWorkbookSelectedRowReferenceSchema.parse(root.input.workbookReferences?.[0].value).request.selectedRow, { sheetId: "people", rowId: "people-person" });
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
    assert.deepEqual(preview.steps.filter(step => step.state === "transaction-preview").map(step => step.nodeId),
      ["i9-profile-save", "i9-remote-create", "hire-create"]);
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

  // 10800002 carries the hire's own name; 10800001 is under another name.
  const droppedHits = ["10800002", "10800001"].map(emplId => ({ emplId: EidSchema.parse(emplId), name: emplId === "10800002" ? "Hire, Fixture" : "Other, Person" }));
  const allDropped = { hits: droppedHits, confirmed: [], dropped: droppedHits.map(hit => ({ ...hit, reason: "Last name does not match" })) };

  it("looks up I-9 while every UCPath hit is dropped, then previews a new hire the operator ruled them all out for", async () => {
    const h = await world.executionFixture(false, { match: "unique", dryRun: true, personMatch: allDropped }), root = h.start();
    const review = await h.rawExecution.execute(root, signal());
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE, JSON.stringify(review.run?.lifecycle));
    assert.equal(h.database.authority.runs.listChildren(root.envelope.runId).length, 1);
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: ["10800001", "10800002"] }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const transactions = RunDryRunPreviewResultSchema.parse(stored.result.value).steps.filter(step => step.state === "transaction-preview");
    assert.deepEqual(transactions.map(step => step.nodeId), ["i9-profile-save", "i9-remote-create", "hire-create"]);
    assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  });

  it("previews a concurrent hire under a same-name dropped hit the operator picked, with no I-9 creation plan", async () => {
    const h = await world.executionFixture(false, { match: "unique", dryRun: true, personMatch: allDropped }), root = h.start();
    await h.rawExecution.execute(root, signal());
    assert.equal(h.approve(root, { decision: "existing-person", emplId: "10800002", confirmedBy: "operator" }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const transactions = RunDryRunPreviewResultSchema.parse(stored.result.value).steps.filter(step => step.state === "transaction-preview");
    assert.deepEqual(transactions.map(step => step.nodeId), ["concurrent-hire-create"]);
    const profilePlan = h.database.authority.runCheckpoints.listByItem(root.envelope.workflow, root.envelope.itemId)
      .find(checkpoint => checkpoint.runId === root.envelope.runId && checkpoint.nodeId === "i9-profile-plan");
    assert.deepEqual(profilePlan?.output.value, { state: "not-required", subjectState: "review-required" });
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false); assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  });

  it("refuses an operator pick of a dropped hit under another name before any effect", async () => {
    const h = await world.executionFixture(false, { match: "unique", personMatch: allDropped }), root = h.start();
    await h.rawExecution.execute(root, signal());
    assert.equal(h.approve(root, { decision: "existing-person", emplId: "10800001", confirmedBy: "operator" }).state, "applied");
    const refused = await h.rawExecution.execute(root, signal());
    assert.ok(refused.run?.lifecycle.state === "terminal" && refused.run.lifecycle.outcome === "failed");
    const [failure] = h.database.authority.failures.listByRun(root.envelope.runId);
    assert.equal(failure?.nodeId, "write-plan"); assert.equal(failure?.code, "ONBOARDING_WRITE_REVIEW_REFUSED");
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []); assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false); assert.equal(h.hire.events.includes("commit:hire"), false);
  });

  it("fills the full public preview with labelled samples and no intents, receipts or master writes", async () => {
    const h = await world.executionFixture(false, { match: "unique", selectedRow: true, dryRun: true }), root = h.start();
    const review = await h.rawExecution.execute(root, signal());
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE, JSON.stringify(review.run?.lifecycle));
    const children = h.database.authority.runs.listChildren(root.envelope.runId);
    assert.equal(children.length, 1); const child = children[0];
    assert.equal(child.envelope.dryRun, true);
    assert.ok(child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done");
    const observation = h.database.authority.runResults.get(child.envelope.runId); assert.ok(observation);
    assert.deepEqual(I9SignerOutputSchema.parse(observation.result.value), { i9Status: "not-found", signerName: "" });
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []);
    assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
    const resumed = await h.rawExecution.execute(root, signal());
    assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false); assert.equal(h.hire.events.includes("commit:hire"), false);
    assert.deepEqual(h.i9.profiles, []); assert.deepEqual(h.i9.records, []); assert.deepEqual(h.hire.rows, []);
    assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    terminal(resumed);
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const output = RunDryRunPreviewResultSchema.parse(stored.result.value);
    const transactions = output.steps.filter(step => step.state === "transaction-preview");
    assert.deepEqual(transactions.map(step => step.nodeId), ["i9-profile-save", "i9-remote-create", "hire-create"]);
    assert.equal(transactions[2]?.samples[0]?.value, DRY_RUN_I9_PROFILE_ID);
    for (const run of [root, ...h.database.authority.runs.listChildren(root.envelope.runId)]) {
      assert.equal(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId)
        .some(checkpoint => containsDryRunSample(checkpoint.output.value)), false);
      assert.equal(h.database.authority.evidenceReceipts.findByRun(run.envelope.runId), undefined);
    }
    assert.deepEqual(h.library.read(h.id)?.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, null]);
  });

  it("previews a reviewed concurrent hire with an authenticated empty I-9 delegation and no effects", async () => {
    const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
    const h = await world.executionFixture(false, { match: "unique", dryRun: true, mode: "rehire", personMatch: { hits: [person], confirmed: [person], dropped: [] } });
    const root = h.start();
    const review = await h.rawExecution.execute(root, signal());
    assert.ok(review.run?.lifecycle.state === "parked-gate" && review.run.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
    assert.equal(h.approve(root, { decision: "existing-person", emplId: person.emplId, confirmedBy: "person-org" }).state, "applied");
    terminal(await h.rawExecution.execute(root, signal()));
    const stored = h.database.authority.runResults.get(root.envelope.runId); assert.ok(stored);
    const preview = RunDryRunPreviewResultSchema.parse(stored.result.value);
    const writes = preview.steps.filter(step => step.state === "transaction-preview");
    assert.deepEqual(writes.map(step => step.nodeId), ["concurrent-hire-create"]);
    assert.deepEqual(writes.flatMap(step => step.samples), []);
    assert.ok(stored.dependencies.some(dependency => dependency.nodeId === "i9-lookup-child" && dependency.state === "delegation-resolved" && dependency.members.length === 0));
    assert.deepEqual(h.database.authority.runs.listChildren(root.envelope.runId), []);
    assert.deepEqual(h.database.authority.writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.deepEqual(h.i9.events, []); assert.equal(h.hire.events.includes("commit:hire"), false);
    assert.deepEqual(h.hire.rows, []); assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    assert.equal(h.database.authority.evidenceReceipts.findByRun(root.envelope.runId), undefined);
    assert.deepEqual(h.library.read(h.id)?.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, null]);
  });

  it("refuses a chosen EID absent from the independent match before creating any effect", async () => {
    const h = await world.executionFixture(false, { match: "unique" }), root = h.start();
    await h.rawExecution.execute(root, signal()); assert.equal(h.approve(root, { decision: "existing-person", emplId: "10800000", confirmedBy: "person-org" }).state, "applied");
    const refused = await h.rawExecution.execute(root, signal());
    assert.ok(refused.run?.lifecycle.state === "terminal" && refused.run.lifecycle.outcome === "failed");
    assert.equal(h.database.authority.failures.listByRun(root.envelope.runId)[0]?.code, "ONBOARDING_WRITE_REVIEW_REFUSED");
    assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []); assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
    assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false); assert.equal(h.hire.events.includes("commit:hire"), false);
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
