import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { buildRunSection } from "../../../../../src/backend/runs/queries/run-detail.js";
import { isSupersededOnboardingLookupFailure, previewRerunWarnings, RerunRefusedError } from "../../../../../src/backend/runs/start/rerun.js";
import { createI9Driver } from "../../../../../src/backend/systems/i9/driver/interpreter.js";
import type { StartPlanRecord } from "../../../../../src/models/run/start-plan.js";
import { FailureRecordSchema, type FailureRecord } from "../../../../../src/models/trust/failure.js";
import { singleAppliedRunId } from "../../../../support/fixtures/operator-command-fixtures.js";
import { createOnboardingRunWorld, operatorRunDetail } from "../../../../support/helpers/backend/onboarding-run-world.js";
import { fakeI9Page, i9SearchRow } from "../../../../support/helpers/browser/fake-i9-page.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

async function failedLookup(successorFails: boolean) {
  let reads = 0;
  const h = await world.executionFixture(false, {
    match: "unique", selectedRow: true, dryRun: true, readSigner: input => {
      const rows = ++reads === 1 || successorFails ? [i9SearchRow({ ...input, nextAction: "Purge" })] : [];
      return createI9Driver(() => undefined, fakeI9Page({ rows }).page).readSection2Signer(input);
    },
  });
  const root = h.start(), signal = new AbortController().signal;
  await h.rawExecution.execute(root, signal);
  await h.rawExecution.execute(root, signal);
  const failure = (runId: string) => {
    const section = buildRunSection(operatorRunDetail(h), runId, "failure");
    assert.ok(section.section === "failure" && section.payload.state === "available");
    return section.payload.value;
  };
  const { runs } = h.database.authority;
  const source = runs.get(root.envelope.runId);
  assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.outcome === "failed");
  const original = failure(root.envelope.runId);
  const retry = original.retry;
  assert.ok(retry?.kind === "command" && retry.command === "retry");
  const { expectedVersion } = retry;
  function runCommand(type: "retry" | "cancel" | "delete", runId: string, version: number) {
    return { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
      source: "run-detail", family: "run", type, target: { runId, expectedVersion: version } };
  }
  const retryCommand = () => runCommand("retry", root.envelope.runId, expectedVersion);
  return { h, root, source, signal, original, failure, retryCommand, runCommand };
}

async function replaceFailure(successorFails: boolean) {
  const fixture = await failedLookup(successorFails);
  const { h, root, signal, original, retryCommand } = fixture;
  assert.equal(h.rawExecution.kernel.execute(retryCommand()).state, "applied");
  const { runs } = h.database.authority;
  const successor = runs.listByWorkflow(h.descriptor.id).find(run => run.envelope.retryOf === root.envelope.runId);
  assert.ok(successor);
  await h.execution.execute(successor, signal);
  if (successorFails) await h.rawExecution.execute(successor, signal);
  const settled = runs.get(successor.envelope.runId);
  assert.ok(settled?.lifecycle.state === "terminal");
  assert.equal(settled.lifecycle.outcome, successorFails ? "failed" : "done");
  assert.deepEqual(h.database.custody.readProfileResourceCustody().writeIntents, []);
  assert.equal(runs.get(root.envelope.runId)?.version, original.retry?.expectedVersion);
  return { ...fixture, settled };
}

it.each([false, true])("keeps the prior parent failure visible without Retry after successor settlement (fails: %s)", async successorFails => {
  const { root, settled, original, failure } = await replaceFailure(successorFails);
  const historical = failure(root.envelope.runId);
  assert.equal(original.display?.observation, "The I-9 audit did not establish whether Section 2 was signed. No profile was created.");
  assert.deepEqual(historical.display, original.display);
  assert.equal(historical.retry, undefined);
  if (successorFails) assert.equal(failure(settled.envelope.runId).retry?.expectedVersion, settled.version);
});

it.each([false, true])("refuses native Retry with the original parent version after the successor fails (deleted: %s)", async deleted => {
  const f = await replaceFailure(true);
  const { h, root, settled, failure, retryCommand, runCommand } = f;
  if (deleted) {
    assert.equal(h.rawExecution.kernel.execute(runCommand("delete", settled.envelope.runId, settled.version)).state, "applied");
    assert.ok(h.database.authority.deletedRuns.get(settled.envelope.runId));
    assert.equal(failure(root.envelope.runId).retry, undefined);
  }
  assert.throws(() => h.plan(rerunRequest(f)),
    (error: unknown) => error instanceof RerunRefusedError && error.code === "source-stale");
  const { runs, commandAudits } = h.database.authority;
  const before = runs.listByWorkflow(h.descriptor.id);
  const command = retryCommand();
  const result = h.rawExecution.kernel.execute(command);
  assert.ok(result.state === "rejected");
  assert.equal(result.code, "invalid-state");
  assert.deepEqual(commandAudits.findByCommand(command.commandId)?.result, result);
  assert.deepEqual(runs.listByWorkflow(h.descriptor.id), before);
});

it("requires the exact unwritten lookup failure before classifying a parent as superseded", async () => {
  const { h, source } = await replaceFailure(true);
  const { database } = h, { authority } = database;
  assert.ok(source.lifecycle.state === "terminal" && source.lifecycle.outcome === "failed");
  const { failureId } = source.lifecycle;
  assert.ok(failureId);
  const original = authority.failures.get(failureId);
  assert.ok(original);
  const superseded = (failure: FailureRecord) => database.withAuthorityReadSnapshot(() =>
    isSupersededOnboardingLookupFailure({ ...authority, failures: { ...authority.failures, get: id => {
      assert.equal(id, failureId);
      return failure;
    } } }, source));

  assert.equal(superseded(original), true);
  assert.equal(superseded(FailureRecordSchema.parse({ ...original, code: "UNEXPECTED_PAGE_STATE" })), false);
  assert.equal(superseded(FailureRecordSchema.parse({ ...original, nodeId: "hire-plan" })), false);
  assert.equal(superseded(FailureRecordSchema.parse({ ...original, taskId: "workflow:onboarding/read-hire-plan" })), false);
  assert.equal(superseded(FailureRecordSchema.parse({ ...original, writeState: "unknown", action: { operation: "commit" } })), false);
  assert.throws(() => superseded(FailureRecordSchema.parse({ ...original, attempt: original.attempt + 1 })),
    /TRUST_EVIDENCE_IDENTITY_MISMATCH/u);
});

type Fixture = Awaited<ReturnType<typeof failedLookup>>;

function rerunRequest({ h, source }: Fixture) {
  const selectedStepKeys = h.descriptor.timeline.map(step => step.key);
  return { ...h.request, selectedStepKeys, rerunSource: { runId: source.envelope.runId,
    expectedVersion: source.version, intent: "rerun", selectedStepKeys } };
}

function startCommand({ h }: Fixture, plan: StartPlanRecord) {
  return { commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.version },
    payload: { descriptorFingerprint: plan.descriptorFingerprint, configFingerprint: plan.configFingerprint,
      ingressSchemaHash: plan.ingressSchemaHash, canonicalInputSchemaHash: plan.canonicalInputSchemaHash, inputFingerprint: plan.inputFingerprint } };
}

function assertStalePlan({ h, source }: Fixture, command: ReturnType<typeof startCommand>) {
  const { runs, startPlans, commandAudits } = h.database.authority;
  const before = runs.listByWorkflow(h.descriptor.id);
  const result = h.rawExecution.kernel.execute(command);
  assert.ok(result.state === "rejected");
  assert.equal(result.code, "replan-required");
  assert.deepEqual(commandAudits.findByCommand(command.commandId)?.result, result);
  assert.equal(startPlans.get(command.target.startPlanId)?.consumedBy, undefined);
  assert.equal(runs.get(source.envelope.runId)?.version, source.version);
  assert.deepEqual(runs.listByWorkflow(h.descriptor.id), before);
}

it("keeps the signer failure eligible after an independent Onboarding run settles on the same item", async () => {
  const f = await failedLookup(true);
  const { h, source, signal, failure, retryCommand } = f;
  const independent = h.start();
  assert.equal(independent.envelope.itemId, source.envelope.itemId);
  assert.equal(independent.envelope.retryOf, undefined);
  assert.equal(independent.envelope.sourceBound, undefined);
  await h.rawExecution.execute(independent, signal);
  await h.rawExecution.execute(independent, signal);
  assert.equal(failure(independent.envelope.runId).code, "ONBOARDING_I9_LOOKUP_UNRESOLVED");
  assert.equal(failure(source.envelope.runId).retry?.expectedVersion, source.version);
  assert.equal(h.plan(rerunRequest(f)).rerun?.source.runId, source.envelope.runId);
  assert.equal(h.rawExecution.kernel.execute(retryCommand()).state, "applied");
});

it.each([false, true])("refuses stale signer Rerun confirmation after a bound successor starts (edited item: %s)", async edited => {
  const f = await failedLookup(true);
  const { h, source, failure, retryCommand, runCommand } = f;
  const request = rerunRequest(f);
  const pending = h.plan(request);
  const proposal = edited ? { ...request, submissions: [{ ...request.submissions[0], email: "other@example.test" }],
    workbookReferences: [{ ...h.selection, sheetId: "archive", selectedRow: { sheetId: "archive", rowId: "archive-person" } }] } : request;
  const successor = h.database.authority.runs.get(singleAppliedRunId(h.rawExecution.kernel.execute(startCommand(f, h.plan(proposal)))));
  assert.ok(successor);
  assert.equal(successor.envelope.itemId === source.envelope.itemId, !edited);
  assert.equal(successor.envelope.retryOf, edited ? undefined : source.envelope.runId);
  assert.equal(successor.envelope.sourceBound?.source.runId, source.envelope.runId);
  const rerun = pending.rerun;
  assert.ok(rerun);
  assert.throws(() => h.database.withAuthorityReadSnapshot(() => previewRerunWarnings(h.database.authority, h.descriptor, rerun.source)),
    (error: unknown) => error instanceof RerunRefusedError && error.code === "source-stale");
  assertStalePlan(f, startCommand(f, pending));
  assert.equal(h.rawExecution.kernel.execute(runCommand("cancel", successor.envelope.runId, successor.version)).state, "applied");
  assert.equal(failure(source.envelope.runId).retry, undefined);
  const retryResult = h.rawExecution.kernel.execute(retryCommand());
  assert.ok(retryResult.state === "rejected");
  assert.equal(retryResult.code, "invalid-state");
  const cancelled = h.database.authority.runs.get(successor.envelope.runId);
  assert.ok(cancelled);
  assert.equal(h.rawExecution.kernel.execute(runCommand("delete", cancelled.envelope.runId, cancelled.version)).state, "applied");
  assert.ok(h.database.authority.deletedRuns.get(cancelled.envelope.runId));
  assert.equal(failure(source.envelope.runId).retry, undefined);
  assertStalePlan(f, startCommand(f, pending));
});
