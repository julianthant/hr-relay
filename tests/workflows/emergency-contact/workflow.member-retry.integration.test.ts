import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { aggregateMemberRetryAvailable } from "../../../src/backend/runs/queries/run-retry.js";
import { assertDelegationRetryUnwritten, delegationAccountingExecution } from "../../../src/backend/storage/sqlite/delegation-retry-authority.js";
import { runClaim } from "../../../src/models/run/record.js";
import { CanonicalTerminalizeRequestSchema } from "../../../src/backend/storage/sqlite/run-store-contracts.js";
import { readQueueRecordMembers } from "../../../src/backend/runs/queries/ocr-record-members.js";
import { runStatePresentation } from "../../../src/backend/runs/projections/run-state-presentation.js";
import { EmergencyContactResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { RunTerminalEvidenceResultSchema } from "../../../src/models/run/result.js";
import { contactSaveMember } from "../../support/helpers/backend/emergency-contact-retry-world.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting } from "../../../src/workflow-kit/workflow.js";
import { captureLogs } from "../../support/helpers/storage/captured-logs.js";
import { testAdmittedWorker, testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { bindMemberRetryFixture, failed, originalBytes, replaceAndResume, assertAccounting, signal, type Fixture } from "./workflow.member-retry-fixture.js";

const fixture = bindMemberRetryFixture();

function assertHistoricalRows(f: Fixture, before: ReturnType<typeof originalBytes>, runId = f.parentRun.envelope.runId) {
  const after = originalBytes(f, runId);
  for (const row of before.results) assert.deepEqual(after.results.find(current => current.id === row.id), row);
  for (const row of before.receipts) assert.deepEqual(after.receipts.find(current => current.id === row.id), row);
}
function delegationAuthorityIds(f: Fixture) {
  return f.database.authority.dependencies.groups(f.parentRun.envelope.runId).map(({ manifest, group }) => ({
    manifestId: manifest.manifestId, invocationCommandId: group.invocation.commandId,
    members: group.children.map(member => ({ dependencyId: member.dependency.dependencyId, originalRunId: member.original.envelope.runId })) }));
}
function trust(f: Fixture) {
  return createReceiptService({ database: f.database, runReader: f.canonical.lifecycle,
    descriptors: [f.root.descriptor] });
}

for (const [outcome, parentFailure, retryOptions] of [
  ["done", false, { rosterSheets: "conflicting" }],
  ["failed", true, {}],
] as const) {
  it.extend("retryOptions", retryOptions)(`retries a settled ${outcome} parent through manual Resume with immutable receipts, retained choices and fresh accounting`,
    () => retrySettledParent(parentFailure));
}

async function retrySettledParent(parentFailure: boolean) {
  const f = fixture(), logs = captureLogs(f.database);
  f.control.failuresRemaining += 1;
  f.control.failAccounting = parentFailure;
  await f.canonical.execute(f.parentRun, signal());
  const original = f.current(), originalChoices = f.database.authority.gateResults.listByRun(original.envelope.runId); assert.ok(original.completion);
  assert.deepEqual(originalChoices.map(gate => gate.nodeId), parentFailure ? [] : ["worksheet-row-choice"]);
  const authorization = authorizeWorkflowDelegationRefresh(f.root.descriptor, original); assert.ok(authorization);
  const plan = workflowDelegationAccounting(authorization, original); assert.ok(plan);
  assert.deepEqual(plan.recompute, ["read-result"]);
  assert.deepEqual(plan.retain, ["worksheet-row-choice", "read-roster-choice", "read-document", "approved-records"]);
  assert.throws(() => workflowDelegationAccounting({ ...authorization }, original), /delegation-refresh-factory-authorization-unavailable/);
  assert.equal(original.lifecycle.state === "terminal" ? original.lifecycle.outcome : "active", parentFailure ? "failed" : "done");
  const originalChildren = f.children().map(child => child.envelope.runId);
  const originalAuthority = delegationAuthorityIds(f);
  const originalVersion = original.completion.expectedVersion + 1;
  const receipt = trust(f).ensureReceipt(original.envelope.runId);
  const originalRows = originalBytes(f);
  const successful = f.children().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"); assert.ok(successful);
  const successfulReceipt = createReceiptService({ database: f.database, runReader: f.canonical.lifecycle,
    descriptors: [contactSaveMember.descriptor] }).ensureReceipt(successful.envelope.runId);
  assert.equal(aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle, failed(f), f.resolve), true);
  const successfulBytes = canonicalJsonStringify({ run: successful, result: f.database.authority.runResults.get(successful.envelope.runId),
    checkpoints: f.database.authority.runCheckpoints.listByItem(successful.envelope.workflow, successful.envelope.itemId) });
  const readOld = () => {
    const old = f.database.authority.runResults.getSettlement(original.envelope.runId, originalVersion); assert.ok(old);
    assert.deepEqual(old.run.envelope, original.envelope);
    assert.deepEqual(f.database.authority.evidenceReceipts.get(receipt.receiptId), receipt);
    assert.deepEqual(f.database.authority.evidenceReceipts.get(successfulReceipt.receiptId), successfulReceipt);
    const rows = originalBytes(f);
    for (const before of originalRows.results) assert.deepEqual(rows.results.find(row => row.id === before.id), before);
    for (const before of originalRows.receipts) assert.deepEqual(rows.receipts.find(row => row.id === before.id), before);
  };
  f.control.failAccounting = false;
  const snapshotReads = f.control.snapshotReads;
  const first = await replaceAndResume(f, 1_000); readOld();
  assert.equal(f.current().envelope.continuation, undefined);
  let heartbeats = 0;
  f.hooks.onSpan = event => {
    if (event.t !== "span.started" || event.kind !== "task" || !event.spanPath.includes("/read-result")
      || event.runId !== f.parentRun.envelope.runId) return;
    const before = runClaim(f.current()); assert.ok(before);
    f.clock.advanceWall(1_000);
    assert.equal(f.canonical.lifecycle.renewClaim({ commandId: randomUUID(), runId: f.parentRun.envelope.runId,
      claim: { workerId: before.workerId, claimGeneration: before.claimGeneration } }).state, "applied");
    const after = runClaim(f.current()); assert.ok(after);
    assert.equal(after.workerId, before.workerId);
    assert.equal(after.claimGeneration, before.claimGeneration);
    assert.notEqual(after.heartbeatAt, before.heartbeatAt);
    assert.equal(after.heartbeatAt, f.clock.now().toISOString());
    heartbeats += 1;
  };
  const refreshed = await f.canonical.step(f.parentRun, signal());
  assert.equal(refreshed.outcome.state, "done", refreshed.outcome.state === "failed"
    ? JSON.stringify(f.database.authority.failures.get(refreshed.outcome.failureId)) : JSON.stringify(refreshed.outcome));
  assert.equal(heartbeats, 1);
  assert.equal(f.control.snapshotReads, snapshotReads + 1);
  assert.deepEqual(delegationAuthorityIds(f), originalAuthority);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren, first.envelope.runId].sort());
  const firstAccounting = assertAccounting(f, [successful.envelope.runId, first.envelope.runId], original.claimGeneration);
  assert.deepEqual(EmergencyContactResultSchema.parse(firstAccounting.result.result.value).members.map(member => member.state), ["done", "failed"]);
  assert.equal(f.database.authority.evidenceReceipts.findByRun(original.envelope.runId), undefined);
  readOld();
  const middle = f.current(); assert.ok(middle.completion);
  const middleVersion = middle.completion.expectedVersion + 1;
  const middleRows = originalBytes(f);
  const second = await replaceAndResume(f, 1_000); readOld();
  const nextReceipt = f.database.authority.evidenceReceipts.listByRun(original.envelope.runId).find(row => row.receiptId !== receipt.receiptId); assert.ok(nextReceipt);
  const nextReceiptRow = originalBytes(f).receipts.find(row => row.id === nextReceipt.receiptId); assert.ok(nextReceiptRow);
  assert.equal(nextReceiptRow.settlement_version, middleVersion);
  assert.deepEqual(f.database.authority.runResults.getSettlement(original.envelope.runId, middleVersion)?.result, firstAccounting.result);
  const refreshedAgain = await f.canonical.step(f.parentRun, signal());
  assert.equal(refreshedAgain.outcome.state, "done", refreshedAgain.outcome.state === "failed"
    ? JSON.stringify(f.database.authority.failures.get(refreshedAgain.outcome.failureId)) : JSON.stringify(refreshedAgain.outcome));
  assert.equal(heartbeats, 2);
  assert.equal(f.control.snapshotReads, snapshotReads + 2);
  assert.deepEqual(delegationAuthorityIds(f), originalAuthority);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren, first.envelope.runId, second.envelope.runId].sort());
  const secondAccounting = assertAccounting(f, [successful.envelope.runId, second.envelope.runId], firstAccounting.accounting.claimGeneration);
  assert.notEqual(secondAccounting.result.resultDigest, firstAccounting.result.resultDigest);
  const secondMember = f.current(second.envelope.runId);
  assert.deepEqual(EmergencyContactResultSchema.parse(secondAccounting.result.result.value).members.map(member => member.state), ["done", "done"],
    secondMember.lifecycle.state === "terminal" && secondMember.lifecycle.outcome === "failed" && secondMember.lifecycle.failureId !== undefined
      ? JSON.stringify(f.database.authority.failures.get(secondMember.lifecycle.failureId)) : JSON.stringify(secondMember.lifecycle));
  assert.equal(canonicalJsonStringify({ run: f.current(successful.envelope.runId), result: f.database.authority.runResults.get(successful.envelope.runId),
    checkpoints: f.database.authority.runCheckpoints.listByItem(successful.envelope.workflow, successful.envelope.itemId) }), successfulBytes);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
  readOld();
  assert.deepEqual(f.current().envelope, original.envelope);
  assert.deepEqual(f.database.authority.gateResults.listByRun(original.envelope.runId), originalChoices);
  assert.ok(f.database.authority.evidenceReceipts.listByRun(original.envelope.runId).length >= 2);
  assert.deepEqual(f.database.authority.evidenceReceipts.get(nextReceipt.receiptId), nextReceipt);
  const finalRows = originalBytes(f);
  const notes = logs.timeline().filter(row => row.scope.kind === "run" && row.scope.runId === original.envelope.runId
    && row.payload.kind === "note" && row.payload.note.message === "Member retry updated this outcome. The earlier receipt is retained.");
  assert.equal(notes.length, 2);
  const members = readQueueRecordMembers({ repositories: f.database.authority, reader: f.canonical.lifecycle }, f.current(),
    f.database.authority.runs.listChildren(original.envelope.runId), f.resolve); assert.ok(members);
  assert.deepEqual(members.members.map(member => member.statusLabel), ["Saved", "Saved"]);
  assert.deepEqual(members.members.map(member => member.target.runId), [successful.envelope.runId, second.envelope.runId]);
  for (const before of middleRows.results) assert.deepEqual(finalRows.results.find(row => row.id === before.id), before);
  for (const before of middleRows.receipts) assert.deepEqual(finalRows.receipts.find(row => row.id === before.id), before);
  assert.deepEqual(finalRows.receipts.find(row => row.id === nextReceiptRow.id), nextReceiptRow);
}

function observeRefusedStep(f: Fixture, runId: string, nodeId: string) {
  const native = f.canonical.lifecycle.terminalize.bind(f.canonical.lifecycle);
  let execution: string | undefined;
  let settled = false;
  f.hooks.onSpan = event => {
    if (event.t === "span.started" && event.kind === "task" && event.runId === runId && event.spanPath.includes(`/${nodeId}#`)) {
      execution = event.spanPath;
    }
  };
  const spy = vi.spyOn(f.canonical.lifecycle, "terminalize").mockImplementation((...args) => {
    const request = CanonicalTerminalizeRequestSchema.parse(args[0]);
    if (request.kind === "failure" && request.terminal.authorization.runId === runId) {
      assert.ok(execution);
      assert.equal(request.terminal.failure.code, "RUN_CONTINUATION_REFUSED");
      assert.deepEqual(f.database.authority.runStateFacts.list(runId).flatMap(({ fact }) =>
        fact.kind === "step-finished" && fact.execution === execution ? [fact.outcome] : []), ["failed"]);
      f.database.afterAuthorityCommit(() => { settled = true; });
      assert.equal(settled, false, "the finish and terminal failure share the open authority transaction");
    }
    return native(...args);
  });
  return { assertCommitted: () => { assert.ok(settled); }, restore: () => { spy.mockRestore(); delete f.hooks.onSpan; } };
}

it("refuses a changed fresh approved snapshot before adopting a Retry accounting prerequisite", async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  trust(f).ensureReceipt(f.parentRun.envelope.runId);
  await replaceAndResume(f, 1_000);
  const before = originalBytes(f);
  const checkpoints = f.database.authority.runCheckpoints.listByItem(f.current().envelope.workflow, f.current().envelope.itemId);
  const members = canonicalJsonStringify(f.children());
  const dependencyState = () => f.database.authority.dependencies.groups(f.parentRun.envelope.runId)
    .map(({ manifest, group }) => ({ manifest, invocation: group.invocation, children: group.children }));
  const groups = canonicalJsonStringify(dependencyState());
  const snapshotReads = f.control.snapshotReads;
  f.control.changeApprovedSnapshot = true;
  const step = observeRefusedStep(f, f.parentRun.envelope.runId, "approved-records");
  const refreshed = await f.canonical.step(f.parentRun, signal()).finally(step.restore);
  step.assertCommitted();
  assert.equal(refreshed.outcome.state, "failed");
  assert.ok(refreshed.outcome.state === "failed");
  const failure = f.database.authority.failures.get(refreshed.outcome.failureId); assert.ok(failure);
  assert.equal(failure.code, "RUN_CONTINUATION_REFUSED");
  assert.ok(failure.summary.includes("delegation-accounting-upstream-checkpoint-changed"), failure.summary);
  assert.equal(f.control.snapshotReads, snapshotReads + 1);
  const refusedResult = f.database.authority.runResults.get(f.parentRun.envelope.runId); assert.ok(refusedResult);
  const terminal = RunTerminalEvidenceResultSchema.parse(refusedResult.result.value);
  assert.ok(terminal.kind === "failed-evidence");
  assert.equal(terminal.authorization.failureId, failure.failureId);
  assert.equal(EmergencyContactResultSchema.safeParse(refusedResult.result.value).success, false);
  const after = originalBytes(f);
  assert.equal(after.results.length, before.results.length + 1);
  for (const original of before.results) assert.deepEqual(after.results.find(row => row.id === original.id), original);
  assert.deepEqual(after.receipts, before.receipts);
  assert.deepEqual(f.database.authority.runCheckpoints.listByItem(f.current().envelope.workflow, f.current().envelope.itemId), checkpoints);
  assert.equal(canonicalJsonStringify(f.children()), members);
  assert.equal(canonicalJsonStringify(dependencyState()), groups);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});

it("refuses a changed fresh approved record before adopting an unwritten member Retry prerequisite", async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  trust(f).ensureReceipt(f.parentRun.envelope.runId);
  const previous = failed(f), originalChildren = f.children().map(child => child.envelope.runId);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", previous)).state, "applied");
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  const rows = originalBytes(f), previousRows = originalBytes(f, previous.envelope.runId);
  const checkpoints = f.database.authority.runCheckpoints.listByItem(previous.envelope.workflow, previous.envelope.itemId);
  const authorityIds = () => f.database.authority.dependencies.groups(f.parentRun.envelope.runId).map(({ manifest, group }) => ({
    manifestId: manifest.manifestId, invocationCommandId: group.invocation.commandId,
    members: group.children.map(member => ({ dependencyId: member.dependency.dependencyId,
      originalRunId: member.original.envelope.runId, currentRunId: member.child.envelope.runId })) }));
  const originalAuthority = authorityIds(), envelope = canonicalJsonStringify(f.current().envelope), recordReads = f.control.recordReads;
  f.clock.advanceWall(1_000);
  f.control.changeApprovedRecord = true;
  const step = observeRefusedStep(f, replacement.envelope.runId, "approved-record");
  const refreshed = await f.canonical.step(f.parentRun, signal()).finally(step.restore);
  step.assertCommitted();
  assert.equal(refreshed.run.envelope.runId, replacement.envelope.runId);
  assert.ok(refreshed.outcome.state === "failed");
  const failure = f.database.authority.failures.get(refreshed.outcome.failureId); assert.ok(failure);
  assert.equal(failure.code, "RUN_CONTINUATION_REFUSED");
  assert.ok(failure.summary.includes("delegation-accounting-upstream-checkpoint-changed"), failure.summary);
  assert.equal(f.control.recordReads, recordReads + 1);
  const result = f.database.authority.runResults.get(replacement.envelope.runId); assert.ok(result);
  const terminal = RunTerminalEvidenceResultSchema.parse(result.result.value); assert.ok(terminal.kind === "failed-evidence");
  assert.equal(terminal.authorization.failureId, failure.failureId);
  assert.deepEqual(originalBytes(f), rows);
  assert.deepEqual(originalBytes(f, previous.envelope.runId), previousRows);
  assert.deepEqual(f.database.authority.runCheckpoints.listByItem(previous.envelope.workflow, previous.envelope.itemId), checkpoints);
  assert.deepEqual(authorityIds(), originalAuthority);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren, replacement.envelope.runId].sort());
  assert.equal(canonicalJsonStringify(f.current().envelope), envelope);
  assert.equal(f.current().pause?.state, "paused");
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 0]);
});

it.each(["pause", "cancel"] as const)("settles a pending %s at a Retry accounting boundary before an abort arrives", async control => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  await replaceAndResume(f);
  const runId = f.parentRun.envelope.runId;
  const liveSignal = signal();
  let execution: string | undefined;
  let committed = false;
  const assertFinishInTransaction = () => {
    assert.ok(execution);
    assert.deepEqual(f.database.authority.runStateFacts.list(runId).flatMap(({ fact }) =>
      fact.kind === "step-finished" && fact.execution === execution ? [fact.outcome] : []), ["cancelled"]);
    f.database.afterAuthorityCommit(() => { committed = true; });
    assert.equal(committed, false);
  };
  const lifecycle = f.canonical.lifecycle;
  const terminalize = lifecycle.terminalize.bind(lifecycle), acknowledge = lifecycle.acknowledgePause.bind(lifecycle);
  const spy = control === "cancel" ? vi.spyOn(lifecycle, "terminalize").mockImplementation((...args) => {
    assert.equal(CanonicalTerminalizeRequestSchema.parse(args[0]).kind, "cancelled");
    assertFinishInTransaction();
    return terminalize(...args);
  }) : vi.spyOn(lifecycle, "acknowledgePause").mockImplementation((...args) => {
    assertFinishInTransaction();
    return acknowledge(...args);
  });
  f.hooks.onSpan = event => {
    if (event.t !== "span.started" || event.kind !== "task" || event.runId !== runId || !event.spanPath.includes("/approved-records#")) return;
    execution = event.spanPath;
    const command = f.runCommand("pause", f.current());
    assert.equal(f.canonical.kernel.execute(control === "pause" ? command : { ...command, type: "cancel" }).state, "applied");
  };
  const { outcome } = await f.canonical.step(f.parentRun, liveSignal).finally(() => { spy.mockRestore(); delete f.hooks.onSpan; });
  assert.equal(liveSignal.aborted, false);
  assert.deepEqual(outcome, { state: "abandoned", runId, reason: control === "cancel" ? "cancelled" : "paused" });
  assert.equal(committed, true);
  assert.equal(runClaim(f.current()), undefined);
  assert.equal(runStatePresentation(f.current(), f.database.authority.runStateFacts).steps.find(step => step.spanPath === execution)?.outcome, "cancelled");
});

it.extend("retryOptions", { failures: 0, failApprovedRecordOnce: true })("retries a member whose first approved-record read failed before a checkpoint", async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  const original = f.current(); assert.ok(original.completion);
  trust(f).ensureReceipt(original.envelope.runId);
  const rows = originalBytes(f), previous = failed(f), authority = delegationAuthorityIds(f);
  const successful = f.children().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"); assert.ok(successful);
  const successfulBytes = canonicalJsonStringify(successful), successfulRows = originalBytes(f, successful.envelope.runId);
  const originalChildren = f.children().map(child => child.envelope.runId);
  assert.equal(f.database.authority.runCheckpoints.listByItem(previous.envelope.workflow, previous.envelope.itemId)
    .some(row => row.runId === previous.envelope.runId && row.nodeId === "approved-record"), false);
  const retry = f.runCommand("retry", previous);
  assert.equal(f.canonical.kernel.execute(retry).state, "applied");
  assert.equal(f.canonical.kernel.execute(retry).state, "already-applied");
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  assert.ok(replacement.envelope.continuation);
  assert.equal(replacement.envelope.continuation.checkpoints.some(row => row.nodeId === "approved-record"), false);
  const previousRows = originalBytes(f, previous.envelope.runId), reads = f.control.recordReads;
  f.clock.advanceWall(1_000);
  const completed = await f.canonical.step(f.parentRun, signal());
  assert.equal(completed.run.envelope.runId, replacement.envelope.runId);
  assert.equal(completed.outcome.state, "done", completed.outcome.state === "failed"
    ? JSON.stringify(f.database.authority.failures.get(completed.outcome.failureId)) : JSON.stringify(completed.outcome));
  assert.equal(f.control.recordReads, reads + 1);
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  assertAccounting(f, [successful.envelope.runId, replacement.envelope.runId], original.claimGeneration);
  assert.deepEqual(f.current().envelope, original.envelope);
  assert.deepEqual(delegationAuthorityIds(f), authority);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren, replacement.envelope.runId].sort());
  assert.equal(canonicalJsonStringify(f.current(successful.envelope.runId)), successfulBytes);
  assertHistoricalRows(f, rows); assertHistoricalRows(f, previousRows, previous.envelope.runId);
  assertHistoricalRows(f, successfulRows, successful.envelope.runId);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});

it("resumes the same saved member Retry after a pause without another Save", async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  const original = f.current(); assert.ok(original.completion);
  trust(f).ensureReceipt(original.envelope.runId);
  const rows = originalBytes(f), previous = failed(f), authority = delegationAuthorityIds(f);
  const successful = f.children().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "done"); assert.ok(successful);
  const successfulBytes = canonicalJsonStringify(successful), successfulRows = originalBytes(f, successful.envelope.runId);
  const originalChildren = f.children().map(child => child.envelope.runId);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", previous)).state, "applied");
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  const previousRows = originalBytes(f, previous.envelope.runId);
  let pausedAfterSave = false;
  f.hooks.onTransactionSettled = () => {
    assert.equal(f.database.authority.writeIntents.listByRun(replacement.envelope.runId)[0]?.status, "committed");
    pausedAfterSave = true;
    assert.equal(f.canonical.kernel.execute(f.runCommand("pause", f.current(replacement.envelope.runId))).state, "applied");
  };
  const parked = await f.canonical.step(f.parentRun, signal());
  assert.equal(parked.run.envelope.runId, replacement.envelope.runId);
  assert.equal(parked.outcome.state, "abandoned"); assert.equal(pausedAfterSave, true);
  const held = f.current(replacement.envelope.runId);
  assert.equal(held.lifecycle.state, "queued"); assert.equal(held.pause?.state, "paused"); assert.equal(runClaim(held), undefined);
  const checkpoints = f.database.authority.runCheckpoints.listByItem(held.envelope.workflow, held.envelope.itemId);
  assert.equal(checkpoints.filter(row => row.runId === held.envelope.runId && row.nodeId === "approved-record").length, 1);
  assert.equal(checkpoints.filter(row => row.runId === held.envelope.runId && row.nodeId === "contact-preview").length, 1);
  const intents = f.database.authority.writeIntents.listByRun(held.envelope.runId);
  assert.equal(intents.length, 1); assert.equal(intents[0]?.status, "committed");
  f.hooks.onTransactionSettled = undefined;
  f.clock.advanceWall(1_000);
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", held)).state, "applied");
  const continuation = f.current(held.envelope.runId).envelope.continuation; assert.ok(continuation);
  assert.ok(continuation.checkpoints.some(row => row.runId === held.envelope.runId && row.nodeId === "approved-record"));
  assert.ok(continuation.checkpoints.some(row => row.runId === held.envelope.runId && row.nodeId === "contact-preview"));
  const completed = await f.canonical.step(f.parentRun, signal());
  assert.equal(completed.run.envelope.runId, held.envelope.runId);
  assert.equal(completed.outcome.state, "done", completed.outcome.state === "failed"
    ? JSON.stringify(f.database.authority.failures.get(completed.outcome.failureId)) : JSON.stringify(completed.outcome));
  assert.deepEqual(f.database.authority.runCheckpoints.listByItem(held.envelope.workflow, held.envelope.itemId), checkpoints);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(held.envelope.runId), intents);
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  assertAccounting(f, [successful.envelope.runId, replacement.envelope.runId], original.claimGeneration);
  assert.deepEqual(f.current().envelope, original.envelope);
  assert.deepEqual(delegationAuthorityIds(f), authority);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren, replacement.envelope.runId].sort());
  assert.equal(canonicalJsonStringify(f.current(successful.envelope.runId)), successfulBytes);
  assertHistoricalRows(f, rows); assertHistoricalRows(f, previousRows, previous.envelope.runId);
  assertHistoricalRows(f, successfulRows, successful.envelope.runId);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});

it("resumes a member Retry paused before its Save by reading its stale contacts again", async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  const previous = failed(f);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", previous)).state, "applied");
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  const approvedRows = () => f.database.authority.runCheckpoints.listByItem(replacement.envelope.workflow, replacement.envelope.itemId)
    .filter(row => row.runId === replacement.envelope.runId && row.nodeId === "approved-record");
  let paused = false;
  f.hooks.onSpan = event => {
    if (paused || event.t !== "span.started" || event.kind !== "task" || !event.spanPath.includes("/read-contacts")
      || event.runId !== replacement.envelope.runId) return;
    paused = true;
    assert.equal(f.canonical.kernel.execute(f.runCommand("pause", f.current(replacement.envelope.runId))).state, "applied");
  };
  const parked = await f.canonical.step(f.parentRun, signal());
  assert.equal(parked.run.envelope.runId, replacement.envelope.runId);
  assert.equal(parked.outcome.state, "abandoned"); assert.equal(paused, true);
  const held = f.current(replacement.envelope.runId);
  assert.equal(held.pause?.state, "paused");
  assert.equal(approvedRows().length, 1);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(held.envelope.runId), []);
  f.clock.advanceWall(1_000);
  const resumedAt = f.clock.now().getTime();
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", held)).state, "applied");
  assert.ok(f.current(held.envelope.runId).envelope.continuation);
  f.hooks.onSpan = () => f.clock.advanceWall(1);
  const completed = await f.canonical.step(f.parentRun, signal());
  assert.equal(completed.run.envelope.runId, held.envelope.runId);
  assert.equal(completed.outcome.state, "done", completed.outcome.state === "failed"
    ? JSON.stringify(f.database.authority.failures.get(completed.outcome.failureId)) : JSON.stringify(completed.outcome));
  f.hooks.onSpan = undefined;
  const rows = approvedRows(); assert.equal(rows.length, 3, "the resumed read and the re-entry read after OnBase filing");
  assert.ok(Date.parse(rows[1]?.provenance[0]?.observedAt ?? "") >= resumedAt);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(held.envelope.runId).map(intent => intent.status), ["committed"]);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});

for (const ownership of ["missing captured claim", "missing current claim", "replaced generation", "replaced worker"] as const)
it(`refuses accounting with a ${ownership} after manual Resume`, async () => {
  const f = fixture();
  await f.canonical.execute(f.parentRun, signal());
  trust(f).ensureReceipt(f.parentRun.envelope.runId);
  await replaceAndResume(f);
  const before = originalBytes(f);
  const checkpoints = f.database.authority.runCheckpoints.listByItem(f.current().envelope.workflow, f.current().envelope.itemId);
  const capture = () => f.database.withAuthorityTransaction(repositories =>
    delegationAccountingExecution(repositories, f.root.descriptor, f.current()));
  if (ownership === "missing captured claim") {
    assert.equal(runClaim(f.current()), undefined);
    assert.throws(capture, /delegation-accounting-owner-changed/);
  } else {
    const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
    const claim = (owner: ReturnType<typeof testWorkerLifetime>) => {
      const result = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.descriptor.id,
        workerId: owner.workerId, runtimeConfig: {
          generation: runtime.generation, settingsRevision: runtime.settingsRevision,
          settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
      assert.equal(result.state, "applied");
      assert.ok("run" in result);
      assert.equal(result.run.envelope.runId, f.parentRun.envelope.runId);
      return runClaim(result.run);
    };
    const owner = testWorkerLifetime(f.database, f.root.descriptor.id, 1);
    const original = claim(owner); assert.ok(original);
    const accounting = capture(); assert.ok(accounting);
    accounting.assertCurrent();
    assert.equal(f.canonical.lifecycle.requeue({ commandId: randomUUID(), runId: f.parentRun.envelope.runId,
      expectedVersion: f.current().version, claim: { workerId: original.workerId, claimGeneration: original.claimGeneration },
      cause: "reassign" }).state, "applied");
    assert.equal(runClaim(f.current()), undefined);
    if (ownership !== "missing current claim") {
      const replacement = claim(ownership === "replaced worker" ? testAdmittedWorker(f.database, f.clock, {
        path: f.path, workflow: f.root.descriptor.id, poolIndex: 2, browserSystems: ["ucpath"] }) : owner);
      assert.ok(replacement);
      assert.ok(replacement.claimGeneration > original.claimGeneration);
      assert.equal(replacement.workerId === original.workerId, ownership === "replaced generation");
    }
    assert.throws(() => accounting.assertCurrent(), /delegation-accounting-owner-changed/);
  }
  assert.equal(f.database.authority.runResults.get(f.parentRun.envelope.runId), undefined);
  assert.deepEqual(originalBytes(f), before);
  assert.deepEqual(f.database.authority.runCheckpoints.listByItem(f.current().envelope.workflow, f.current().envelope.itemId), checkpoints);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});

for (const unknown of [false, true]) it(`refuses another member Retry after a ${unknown ? "fenced UNKNOWN" : "committed Save followed by local failure"}`, async () => {
  const f = fixture();
  const original = failed(f);
  assert.equal(aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle, original, f.resolve), true);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", original)).state, "applied");
  f.control.unknownAfterSave = unknown;
  f.control.failAfterSave = !unknown;
  const executed = await f.canonical.step(f.parentRun, signal());
  assert.equal(executed.outcome.state, unknown ? "parked-write" : "failed");
  const target = f.current(executed.run.envelope.runId), before = canonicalJsonStringify(f.children());
  const intents = f.database.authority.writeIntents.listByRun(target.envelope.runId); assert.equal(intents.length, 1);
  assert.equal(intents[0]?.status, unknown ? "parked" : "committed");
  assert.equal(aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle, target, f.resolve), false);
  const refusal = f.canonical.kernel.execute(f.runCommand("retry", target));
  assert.equal(refusal.state, "rejected");
  assert.equal(canonicalJsonStringify(f.children()), before);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(target.envelope.runId), intents);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
  if (!unknown) {
    const checkpoint = f.database.authority.runCheckpoints.listByItem(target.envelope.workflow, target.envelope.itemId)
      .find(row => row.runId === target.envelope.runId && row.nodeId === "contact-preview"); assert.ok(checkpoint);
    const missingIntent = { ...f.database.authority, writeIntents: { ...f.database.authority.writeIntents,
      listByRun: () => [], listByBusinessKey: () => [] } };
    assert.throws(() => assertDelegationRetryUnwritten(missingIntent, target, contactSaveMember.descriptor), /delegation-accounting-write-checkpoint-present/);
  }
  const rows = readQueueRecordMembers({ repositories: f.database.authority, reader: f.canonical.lifecycle }, f.current(),
    f.database.authority.runs.listChildren(f.parentRun.envelope.runId), f.resolve); assert.ok(rows);
  assert.equal(rows.members[0]?.statusLabel, "Saved");
});

it("offers and applies a member Retry after a restart re-activates the same config under a new snapshot id", async () => {
  const f = fixture();
  const previous = failed(f);
  const active = f.database.authority.runtimeConfig.get(); assert.ok(active);
  const prior = f.database.authority.configSnapshots.get(active.configSnapshotId); assert.ok(prior);
  const configSnapshotId = randomUUID();
  f.database.withAuthorityTransaction(repositories => {
    repositories.configSnapshots.insert({ ...prior, configSnapshotId });
    repositories.runtimeConfig.activate({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
      configFingerprint: active.configFingerprint, activatedAt: f.clock.now().toISOString(), configSnapshotId });
  });
  assert.equal(aggregateMemberRetryAvailable(f.database.authority, f.canonical.lifecycle, previous, f.resolve), true);
  const applied = f.canonical.kernel.execute(f.runCommand("retry", previous)); assert.equal(applied.state, "applied", JSON.stringify(applied));
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  assert.equal(replacement.envelope.configSnapshotId, previous.envelope.configSnapshotId);
});
