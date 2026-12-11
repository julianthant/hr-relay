import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { runClaim } from "../../../src/models/run/record.js";
import type { RunId } from "../../../src/rules/identity/ids.js";
import { DiagnosticBundleSchema } from "../../../src/models/trust/diagnostic.js";
import { CanonicalTerminalizeRequestSchema } from "../../../src/backend/storage/sqlite/run-store-contracts.js";
import { runStatePresentation } from "../../../src/backend/runs/projections/run-state-presentation.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { runWorkerLoop } from "../../../src/backend/runtime/workers/worker-loop.js";
import { createDebugEventWriter } from "../../../src/backend/logs/debug-events.js";
import { workerRunLifecyclePort } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { buildTerminalAuthorization } from "../../../src/backend/runs/lifecycle/terminal-authorization.js";
import type { RunDiagnosticCapture } from "../../../src/workflow-kit/diagnostics.js";
import { createWriteSequencer } from "../../../src/backend/runtime/writes/write-sequencer.js";
import { createOcrApprovedSnapshotAdapter } from "../../../src/backend/processing/providers/ocr-approved-snapshot-adapter.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { duoCeremonyGatesOver } from "../../support/helpers/duo-ceremony-fixtures.js";
import { captureLogs } from "../../support/helpers/storage/captured-logs.js";
import { testWorkerLifetime } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { bindMemberRetryFixture, failed, originalBytes, replaceAndResume, assertAccounting, signal, type Fixture } from "./workflow.member-retry-fixture.js";

const fixture = bindMemberRetryFixture();

function assertAccountingAtAdmission(f: Fixture, original: ReturnType<Fixture["current"]>,
  request: Extract<ReturnType<typeof CanonicalTerminalizeRequestSchema.parse>, { kind: "success" | "failure" }>,
  { typedRefusal, firstFailureAdmission }: { typedRefusal: boolean; firstFailureAdmission: boolean }) {
  if (typedRefusal) {
    assert.equal(original.delegationRefresh?.phase, "settled");
    assert.ok(request.kind === "failure");
    assert.equal(request.terminal.failure.code, "RUN_CONTINUATION_REFUSED");
    assert.ok(request.terminal.failure.summary.includes("delegation-accounting-upstream-checkpoint-changed"));
  } else {
    assert.equal(original.delegationRefresh, undefined);
    assert.equal(f.children().some(child => child.envelope.retryOf !== undefined), false);
  }
  const accounting = f.database.authority.runCheckpoints.listByAttempt(original.envelope.workflow, original.envelope.itemId,
    "read-result", original.envelope.attempt).at(-1);
  if (firstFailureAdmission) assert.equal(accounting, undefined);
  else if (typedRefusal) assert.ok(accounting === undefined || accounting.claimGeneration < original.claimGeneration);
  else { assert.ok(accounting); assert.equal(accounting.claimGeneration, original.claimGeneration); }
}

function assertRaceResult(f: Fixture,
  { report, claimed, logs }: { report: Awaited<ReturnType<typeof runWorkerLoop>>; claimed: RunId[]; logs: ReturnType<typeof captureLogs> },
  { previous, retry, originalChildren, originalEnvelope, originalRows }: {
    previous: ReturnType<typeof failed>; retry: ReturnType<Fixture["runCommand"]>;
    originalChildren: { runId: RunId; bytes: string }[]; originalEnvelope: string; originalRows: ReturnType<typeof originalBytes>;
  }) {
  assert.deepEqual(report.outcomes.map(outcome => outcome.state), ["abandoned", "yielded-delegation", "done", "done"], "the replacement yields to its OnBase child, which files, then re-enters");
  const saves = f.children().flatMap(child => f.database.authority.writeIntents.listByRun(child.envelope.runId));
  assert.equal(new Set(saves.map(intent => intent.itemId)).size, saves.length, "each member's Save runs exactly once");
  assert.deepEqual(logs.debug().filter(record => record.payload.kind === "debug"
    && record.payload.event.reason === "run-failed"), [], "a held or lost failure settlement records no failure event");
  assert.equal(report.stopped, "idle"); assert.equal(report.closure, "proved");
  assert.equal(f.current().lifecycle.state, "queued");
  assert.equal(f.current().pause?.state, "paused");
  assert.equal(runClaim(f.current()), undefined);
  assert.equal(f.database.authority.runResults.get(f.parentRun.envelope.runId), undefined);
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  const filing = f.database.authority.runs.listChildren(replacement.envelope.runId); assert.equal(filing.length, 1);
  assert.deepEqual(claimed, [f.parentRun.envelope.runId, replacement.envelope.runId, filing[0]?.envelope.runId, replacement.envelope.runId]);
  assert.equal(report.outcomes[1]?.runId, replacement.envelope.runId);
  assert.equal(canonicalJsonStringify(f.current().envelope), originalEnvelope);
  assert.deepEqual(originalBytes(f), originalRows);
  for (const child of originalChildren) assert.equal(canonicalJsonStringify(f.current(child.runId)), child.bytes);
  assert.deepEqual(f.children().map(child => child.envelope.runId).sort(), [...originalChildren.map(child => child.runId), replacement.envelope.runId].sort());
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
  assert.equal(f.database.authority.commandAudits.findByCommand(retry.commandId)?.result.state, "applied");
  assert.equal(f.canonical.kernel.execute(retry).state, "already-applied");
  assert.equal(f.children().filter(child => child.envelope.retryOf === previous.envelope.runId).length, 1);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
}

type AccountingSteps = ReturnType<typeof runStatePresentation>["steps"];
type InterruptedSpan = { committed: boolean; outcome: string; pause: string | undefined };

async function assertInterruptedAccountingResumes(f: Fixture, interruptedStep: () => AccountingSteps[number] | undefined,
  accountingSteps: () => AccountingSteps, interruptedSpan: InterruptedSpan | undefined) {
  const closed = interruptedStep();
  assert.equal(closed?.outcome, "cancelled");
  assert.ok(closed.endedAt);
  assert.deepEqual(interruptedSpan, { committed: true, outcome: "cancelled", pause: "paused" });

  f.control.failAccounting = false;
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  assert.deepEqual(interruptedStep(), closed);
  assert.ok(accountingSteps().some(step => step.spanPath !== closed.spanPath
    && step.spanPath.includes("/read-result#") && step.outcome === "done"));
}

it("retries a member while its parent is already paused", async () => {
  const f = fixture();
  assert.equal(f.canonical.kernel.execute(f.runCommand("pause", f.current())).state, "applied");
  const held = f.current().pause;
  const replacement = await replaceAndResume(f);
  assert.ok(held?.state === "paused");
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  const first = f.children()[0]; assert.ok(first);
  assertAccounting(f, [first.envelope.runId, replacement.envelope.runId], 1);
});

type RetryBoundary = {
  join?: true;
  admission?: "success" | "failure";
  typedRefusal?: true;
  failAccounting?: true;
  diagnosticCapture?: true;
  pauseFirst?: true;
  settlementRetry?: true;
  accountingCapture?: true;
};

it.each([
  ["active in its child join", { join: true }],
  ["at first native success admission", { admission: "success" }],
  ["at first native failure admission", { admission: "failure", failAccounting: true }],
  ["at failure diagnostic capture", { failAccounting: true, diagnosticCapture: true }],
  ["at failure diagnostic capture after Pause", { failAccounting: true, diagnosticCapture: true, pauseFirst: true }],
  ["at failure settlement after Pause", { failAccounting: true, diagnosticCapture: true, pauseFirst: true, settlementRetry: true }],
  ["at accounting capture", { accountingCapture: true }],
  ["at typed refusal failure admission", { admission: "failure", typedRefusal: true }],
] satisfies [string, RetryBoundary][])("retries a member while its parent is %s", async (_boundary, options: RetryBoundary) => {
  const f = fixture();
  const { join, admission, typedRefusal = false, failAccounting, diagnosticCapture, pauseFirst, settlementRetry, accountingCapture } = options;
  if (typedRefusal) {
    f.control.failuresRemaining += 1;
    await f.canonical.execute(f.parentRun, signal());
    await replaceAndResume(f);
    f.control.changeApprovedSnapshot = true;
  }
  const originalChildren = f.children().map(child => ({ runId: child.envelope.runId, bytes: canonicalJsonStringify(child) }));
  const originalEnvelope = canonicalJsonStringify(f.current().envelope), originalRows = originalBytes(f);
  const failureAdmission = admission === "failure";
  if (failAccounting) f.control.failAccounting = true;
  const previous = failed(f), execute = f.canonical.childRuns.executeChildRuns.bind(f.canonical.childRuns);
  const retry = f.runCommand("retry", previous);
  let reached = false;
  if (join) f.canonical.childRuns.executeChildRuns = async context => {
    const joined = await execute(context);
    if (context.leaves.some(leaf => leaf.node.id === "members")) {
      reached = true;
      assert.equal(f.current().lifecycle.state, "running");
      assert.equal(f.canonical.kernel.execute(retry).state, "applied");
    }
    return joined;
  };
  let discarded = 0, captured = false, settling = false;
  let interruptedExecution: string | undefined;
  let interruptedSpan: InterruptedSpan | undefined;
  const accountingSteps = () => runStatePresentation(f.current(), f.database.authority.runStateFacts).steps;
  const interruptedStep = () => accountingSteps().find(step => step.spanPath === interruptedExecution);
  const retryHeldParent = () => {
    reached = true;
    const claim = runClaim(f.current()); assert.ok(claim);
    const writes = [...f.persistence.values()].map(value => value.submissions.length);
    const operatorPause = f.current().pause;
    assert.equal(f.canonical.kernel.execute(retry).state, "applied");
    assert.deepEqual(runClaim(f.current()), claim);
    assert.equal(f.current().pause?.state, "requested");
    if (pauseFirst) assert.deepEqual(f.current().pause, operatorPause);
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), writes);
  };
  const diagnostics: RunDiagnosticCapture | undefined = !diagnosticCapture && !failureAdmission ? undefined : {
    captureForFailure: async (context) => {
      assert.equal(captured, false);
      captured = true;
      const original = f.current(); assert.ok(runClaim(original));
      assert.equal(original.lifecycle.state, "running");
      assert.equal(original.pause, undefined);
      if (diagnosticCapture) {
        const open = accountingSteps().findLast(step => step.spanPath.includes("/read-result#") && step.endedAt === undefined);
        assert.ok(open);
        interruptedExecution = open.spanPath;
      }
      if (pauseFirst) {
        assert.equal(f.canonical.kernel.execute(f.runCommand("pause", original)).state, "applied");
        assert.equal(f.current().pause?.state, "requested");
      }
      if (failureAdmission) {
        const { failure } = context;
        const authorization = buildTerminalAuthorization({ run: original, authorizedAt: failure.occurredAt, consequence: { kind: "failed", failure } });
        assert.equal(lifecycle.terminalize({ kind: "failure", commandId: randomUUID(), terminal: { authorization, failure } }, f.root.descriptor).state, "refused");
      } else if (!settlementRetry) retryHeldParent();
      settling = true;
      return DiagnosticBundleSchema.parse({ bundleId: randomUUID(), runId: original.envelope.runId,
        origin: { kind: "failure", failureId: context.failure.failureId }, createdAt: f.clock.now().toISOString(),
        contentDigest: "a".repeat(64), configFingerprint: context.configFingerprint, descriptorFingerprint: context.descriptorFingerprint,
        redaction: { fields: [], warnings: [] }, attachments: [], retention: { kind: "pinned", reason: "write-recovery" } });
    },
    persist: () => { throw new Error("a held parent must never persist its prepared failure bundle"); },
    discard: () => { discarded += 1; },
  };
  await f.harness.manager.closeAll("parked");
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const owner = testWorkerLifetime(f.database, f.root.descriptor.id, 1);
  const nativeLifecycle = workerRunLifecyclePort(f.canonical.lifecycle);
  const lifecycle: typeof nativeLifecycle = { ...nativeLifecycle, terminalize: (...args) => {
    const request = CanonicalTerminalizeRequestSchema.parse(args[0]);
    if (admission === undefined || reached || (request.kind !== "success" && request.kind !== "failure") || request.kind !== admission
      || request.terminal.authorization.runId !== f.parentRun.envelope.runId) return nativeLifecycle.terminalize(...args);
    reached = true;
    const original = f.current(), claim = runClaim(original); assert.ok(claim);
    assert.equal(original.lifecycle.state, "running");
    assert.equal(original.envelope.continuation, undefined);
    assertAccountingAtAdmission(f, original, request, { typedRefusal, firstFailureAdmission: failureAdmission && !typedRefusal });
    assert.equal(request.terminal.authorization.expectedVersion, original.version);
    const writes = [...f.persistence.values()].map(value => value.submissions.length);
    assert.equal(f.canonical.kernel.execute(retry).state, "applied");
    assert.deepEqual(runClaim(f.current()), claim);
    assert.equal(f.current().pause?.state, "requested");
    assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), writes);
    const refused = nativeLifecycle.terminalize(...args);
    assert.ok(refused.state === "refused" && refused.refusal.reason === "lost");
    assert.equal(f.database.authority.runResults.get(original.envelope.runId), undefined);
    if (request.kind === "failure") {
      assert.equal(f.database.authority.failures.get(request.terminal.failure.failureId), undefined);
      assert.equal(f.database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
    }
    return refused;
  }, acknowledgePause: (...args) => {
    if (settlementRetry && reached && holdAcknowledged === undefined) holdAcknowledged = { transactionDepth, outerTransaction: outerTransactions };
    if (diagnosticCapture) assert.equal(interruptedStep()?.outcome, "cancelled");
    return nativeLifecycle.acknowledgePause(...args);
  } };
  const transaction = f.database.withAuthorityTransaction.bind(f.database);
  let transactionDepth = 0, outerTransactions = 0;
  let holdAcknowledged: { transactionDepth: number; outerTransaction: number } | undefined;
  if (accountingCapture || settlementRetry) f.database.withAuthorityTransaction = work => {
    if (settlementRetry && settling && transactionDepth === 0) {
      if (!reached) { retryHeldParent(); outerTransactions = 0; }
      outerTransactions += 1;
    }
    if (!settlementRetry && !reached && transactionDepth === 0 && f.current().lifecycle.state === "validating") {
      reached = true;
      const claim = runClaim(f.current()); assert.ok(claim);
      assert.equal(f.current().pause, undefined);
      assert.equal(f.children().some(child => child.envelope.retryOf !== undefined), false);
      assert.equal(f.canonical.kernel.execute(retry).state, "applied");
      assert.deepEqual(runClaim(f.current()), claim);
      assert.equal(f.current().pause?.state, "requested");
    }
    transactionDepth += 1;
    try { return transaction(work); } finally { transactionDepth -= 1; }
  };
  const claimed: RunId[] = [], logs = captureLogs(f.database);
  const debugEvents = createDebugEventWriter({ repository: f.database.authority.timelineEvents, clock: f.clock, build: "test" });
  let report: Awaited<ReturnType<typeof runWorkerLoop>>;
  try {
    report = await runWorkerLoop({ ...f.harness.deps, authority: f.database, debugEvents, ...(diagnostics === undefined ? {} : { diagnostics }), workflowId: f.root.descriptor.id, workerId: owner.workerId, lifecycle,
    sessionFactory: f.harness.sessions.factory, sessionAcquireMs: 20_000,
    browserScreenshotCapture: { capture: async context => { assert.equal(context.screenshot.state, "available"); } },
    duoCeremony: duoCeremonyGatesOver(f.database, f.clock, f.harness.scheduler),
    heartbeatIntervalMs: 500, idleRepollMs: 1_000, stopSignal: signal(), exitWhenIdle: true,
    childRuns: f.canonical.childRuns, artifacts: f.artifacts,
    emitter: { emit(event) {
      if (event.t === "span.ended" && event.kind === "task" && event.spanPath === interruptedExecution) {
        let committed = false;
        f.database.afterAuthorityCommit(() => { committed = true; });
        interruptedSpan = { committed, outcome: event.outcome, pause: f.current().pause?.state };
      }
      f.harness.deps.emitter.emit(event);
    } },
    taskNotes: createNoteTimelineWriter({ repository: f.database.authority.timelineEvents, clock: f.clock }),
    resolveExecution: run => { const descriptor = f.resolve(run.envelope.workflow); return descriptor === undefined ? undefined : { descriptor, stores: f.stores }; },
    resourcesForRun: run => ({ sessionFactory: f.harness.sessions.factory, sessionAcquireMs: 20_000, taskDeadlineMs: 60_000,
      defaultBrowserMode: "headless", duoCeremony: duoCeremonyGatesOver(f.database, f.clock, f.harness.scheduler),
      providers: { configSnapshots: f.database.authority.configSnapshots, idFactory: { next: randomUUID }, adapters: {
      "ocr.approved-snapshot": createOcrApprovedSnapshotAdapter({ clock: f.clock,
        reader: f.approvedReader({ database: f.database, run, reader: f.canonical.lifecycle,
          resolveDescriptor: f.resolve, assertCurrent: () => f.admission.assertProfileRuntime() }) }) } } }),
    claimNext: request => {
      if (reached) {
        assert.equal(f.current().lifecycle.state, "queued");
        assert.equal(f.current().pause?.state, "paused");
        assert.equal(runClaim(f.current()), undefined);
        assert.equal(f.database.authority.runResults.get(f.parentRun.envelope.runId), undefined);
      }
      const result = f.canonical.lifecycle.claimNext({ commandId: request.commandId, workflow: request.workflow, workerId: request.workerId,
      runtimeConfig: {
      generation: runtime.generation, settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint,
      configFingerprint: runtime.configFingerprint } });
      if ((result.state === "applied" || result.state === "applied-already") && "run" in result) claimed.push(result.run.envelope.runId);
      return result;
    },
    writeSequencerFor: sessions => createWriteSequencer({ lifecycle, stores: f.stores, authority: f.database, sessions,
      emitter: f.harness.deps.emitter, clock: f.clock, ids: { uuid: randomUUID }, scheduler: f.harness.scheduler,
      taskDeadlineMs: 60_000, operator: "local-operator", log: f.harness.deps.log }),
  });
  } finally { f.database.withAuthorityTransaction = transaction; }
  assert.equal(reached, true);
  assert.equal(discarded, diagnostics === undefined ? 0 : 1);
  if (settlementRetry) assert.deepEqual(holdAcknowledged, { transactionDepth: 1, outerTransaction: 1 });
  if (diagnosticCapture) assert.deepEqual(f.database.authority.failures.listByRun(f.parentRun.envelope.runId), []);
  assertRaceResult(f, { report, claimed, logs }, { previous, retry, originalChildren, originalEnvelope, originalRows });
  if (diagnosticCapture) await assertInterruptedAccountingResumes(f, interruptedStep, accountingSteps, interruptedSpan);
});

it.each([
  ["no continuation", false],
  ["old accounting in a continuation", true],
] as const)("recomputes accounting after Retry wins at publication with %s", async (_continuation, existing) => {
  const f = fixture();
  if (existing) {
    f.control.failuresRemaining += 1;
    let paused = false;
    f.hooks.onSpan = event => {
      if (!paused && event.t === "span.ended" && event.kind === "task" && event.outcome === "done"
        && event.spanPath.includes("/read-result") && event.runId === f.parentRun.envelope.runId) {
        paused = true;
        assert.equal(f.canonical.kernel.execute(f.runCommand("pause", f.current())).state, "applied");
      }
    };
    assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "abandoned");
    assert.equal(paused, true);
    assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
    assert.ok(f.current().envelope.continuation?.checkpoints.some(row => row.nodeId === "read-result"));
    f.hooks.onSpan = undefined;
    assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
    await replaceAndResume(f);
  }
  const continuation = canonicalJsonStringify(f.current().envelope.continuation ?? null);
  const retrySource = failed(f);
  let oldGeneration = 0, replaced = false;
  f.hooks.onSpan = event => {
    if (!replaced && event.t === "span.ended" && event.kind === "task" && event.outcome === "done"
      && event.spanPath.includes("/read-result") && event.runId === f.parentRun.envelope.runId) {
      const checkpoint = f.database.authority.runCheckpoints.listByAttempt(f.current().envelope.workflow, f.current().envelope.itemId,
        "read-result", f.current().envelope.attempt).at(-1); assert.ok(checkpoint);
      oldGeneration = checkpoint.claimGeneration; replaced = true;
      assert.equal(f.canonical.kernel.execute(f.runCommand("retry", retrySource)).state, "applied");
    }
  };
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "abandoned");
  assert.equal(replaced, true);
  assert.equal(f.database.authority.runResults.get(f.parentRun.envelope.runId), undefined);
  const replacement = f.children().find(child => child.envelope.retryOf === retrySource.envelope.runId); assert.ok(replacement);
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  assert.equal(f.canonical.kernel.execute(f.runCommand("resume", f.current())).state, "applied");
  assert.equal(canonicalJsonStringify(f.current().envelope.continuation ?? null), continuation);
  assert.equal((await f.canonical.step(f.parentRun, signal())).outcome.state, "done");
  const successful = f.children()[0]; assert.ok(successful);
  assertAccounting(f, [successful.envelope.runId, replacement.envelope.runId], oldGeneration);
  assert.equal(canonicalJsonStringify(f.current().envelope.continuation ?? null), continuation);
  assert.deepEqual([...f.persistence.values()].map(value => value.submissions.length), [1, 1]);
});
