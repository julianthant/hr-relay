import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { lifecycleCommandId, RunLifecycleRefusedError, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { createWriteSequencer, type TransactionSessionHost, type WriteSequencerRepositories } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createDeterministicUcpathSmartHrWorldDriver } from "../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { type WriteSequencerContext } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { deriveIdempotencyKeyDigest, WriteSafetyAuthorityError, type WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { testRunContinuation, testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import {
  absentProbeEvidence, ambiguousProbeVerdict, createWriteFixtureWorld, unknownProbeVerdict, writeFixtureDescriptor,
  writeFixtureSessionManager, writeFixtureSessions, writeFixtureTransactionNode,
  WRITE_FIXTURE_EID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_KEY, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_WORKFLOW_ID,
  WriteFixtureCommit, writeFixtureDescriptorAfterUnrelatedEdit, WriteFixtureProofSchema, writeFixtureQueuedRun,
} from "../../../support/fixtures/write-sequencer-fixtures.js";
import {
  buildProtectedDocumentWriteFixtureRegistry, ProtectedDocumentFixtureCommit, protectedDocumentFixtureKey,
} from "../../../support/fixtures/write-sequencer-protected-document-fixtures.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { duoCeremonyGatesOver } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { ManualScheduler, recordingEmitter, recordingLogger } from "../../../support/helpers/phase1f-executor-harness.js";
import { separationsDescriptor } from "../../../support/helpers/registered-workflows.js";
import {
  COMPOSITION_EFFECTIVE_DATE, COMPOSITION_EID, COMPOSITION_SCOPE_OUTPUTS, COMPOSITION_UCPATH_NAME, COMPOSITION_WORKER_ID,
  compositionClaimRunning, compositionContext, compositionHarness, compositionQueuedRun, TERMINATION_NODE, type CompositionHarness,
} from "../../../support/helpers/separations-composition-fixtures.js";

const { harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();
const compositions: CompositionHarness[] = [];
afterEach(async () => {
  for (const composition of compositions.splice(0)) await composition.dispose();
  await cleanup();
});

type Harness = Awaited<ReturnType<typeof harness>>;

const ownAbsence = absentProbeEvidence(WRITE_FIXTURE_NOW);
const foreignAbsence = { ...ownAbsence, evidence: { ...ownAbsence.evidence, idempotencyKeyDigest: "0".repeat(64) } };
const FIXTURE_PROOF_HASH = deriveSchemaHash(WriteFixtureProofSchema, "output");

function refusalCode(error: unknown): string {
  assert.ok(error instanceof WriteSafetyAuthorityError);
  return error.authorityReason.code;
}

function settlementJournalFingerprint(h: Harness, runId: string, key: string): string {
  const intent = h.database.authority.writeIntents.findByPermanentKey("ucpath", key);
  assert.ok(intent?.status === "committed");
  const finalVersion = h.database.authority.runs.get(runId)?.version ?? 0;
  for (let expectedVersion = finalVersion; expectedVersion > 0; expectedVersion -= 1) {
    const journal = h.database.authority.lifecycleJournal.getCommand(lifecycleCommandId("write-advance-running", {
      runId, expectedVersion, writeIntentId: intent.writeIntentId, generation: intent.generation }));
    if (journal !== undefined && "requestFingerprint" in journal) return journal.requestFingerprint;
  }
  throw new Error("committed write has no settlement journal");
}

function authoritySnapshot(h: Harness, runId: string) {
  const [intent] = h.database.authority.writeIntents.listByRun(runId);
  return {
    generation: h.database.getMeta().authorityGeneration,
    run: h.database.authority.runs.get(runId),
    intent,
    attempts: intent === undefined ? [] : h.database.authority.writeAttempts.listByIntent(intent.writeIntentId),
    checkpoint: h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID),
    events: h.database.authority.timelineEvents.page({ runId, limit: 500 }),
  };
}

// Reads fall through to the base; only the named members are replaced.
const overlay = <T extends object>(base: T, members: Partial<T>): T =>
  Object.create(base, Object.fromEntries(Object.entries(members).map(([key, value]) => [key, { value }]))) as T;

interface StaleView {
  readonly run: RunRecord;
  readonly intent: WriteIntentRecord;
  /** Settlement reads this run too, so it addresses the same lifecycle command as the first settlement. */
  readonly runInSettlement: boolean;
}

/** An authority port that can serve a second pass the attempting intent and running run captured at the click. */
function staleAuthority() {
  const state: { view?: StaleView; refusals: unknown[] } = { refusals: [] };
  const authority = (database: Harness["database"]) => {
    const viewed = (repositories: WriteSequencerRepositories, settlement: boolean): WriteSequencerRepositories => {
      const view = state.view;
      if (view === undefined) return repositories;
      return overlay(repositories, {
        writeIntents: overlay(repositories.writeIntents, { findByPermanentKey: (system, key) =>
          key === view.intent.idempotencyKey ? view.intent : repositories.writeIntents.findByPermanentKey(system, key) }),
        runCheckpoints: overlay(repositories.runCheckpoints, { latest: () => undefined }),
        runStateFacts: overlay(repositories.runStateFacts, { step: () => undefined }),
        ...(settlement && view.runInSettlement ? { runs: overlay(repositories.runs, { get: runId =>
          runId === view.run.envelope.runId ? view.run : repositories.runs.get(runId) }) } : {}),
      });
    };
    const withAuthorityTransaction: typeof database.withAuthorityTransaction = work => database.withAuthorityTransaction(repositories => {
      try { return work(viewed(repositories, true) as typeof repositories); }
      catch (error) { if (state.view !== undefined) state.refusals.push(error); throw error; }
    });
    return new Proxy(database, { get: (target, key) => {
      if (key === "withAuthorityTransaction") return withAuthorityTransaction;
      if (key === "authority") return viewed(target.authority, false);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    } });
  };
  return { state, authority };
}

describe("bounded task through the sequencer", () => {
  it("records a probe batch at one wall-clock read inside the record call, before the probe's later throw", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    const failure = new Error("later probe failure");
    const windowReads: string[] = [];
    let recording = false;
    const wallClock = h.clock.now.bind(h.clock);
    h.clock.now = () => {
      h.clock.advanceWall(1);
      const read = wallClock();
      if (recording) windowReads.push(read.toISOString());
      return read;
    };
    const queued = h.world.probeResults;
    queued.push(ownAbsence);
    const shift = queued.shift.bind(queued);
    Object.defineProperty(queued, "shift", { value: (): unknown => { recording = true; return shift(); } });
    Object.defineProperty(h.world, "probeThrowsAfterRecord", { get: () => { recording = false; return failure; } });

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) =>
      refusalCode(error) === "prewrite-probe-exception" && error instanceof Error && error.cause === failure);

    assert.equal(windowReads.length, 1, "one recordData call reads the wall clock once, while the task is still running");
    const observed = h.emitter.events().filter(event => event.t === "data.observed");
    assert.equal(observed.length, 1, "one recordData call is one published batch");
    const [batch] = observed;
    assert.ok(batch?.t === "data.observed");
    assert.deepEqual(batch.points.map(point => point.field), ["state", "eid", "secretCanary"]);
    assert.equal(batch.observedAt, windowReads[0]);
    assert.equal(batch.ts, windowReads[0]);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("aborts a probe that outlives the immutable task deadline and refuses before the fence", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    let releaseProbe = (): void => undefined;
    h.world.probeWait = new Promise<void>(resolve => { releaseProbe = resolve; });
    h.world.probeResults.push(ownAbsence);

    const execution = h.execute(contextFor(run, claim));
    while (!h.world.events.includes("probe")) await new Promise(resolve => setImmediate(resolve));
    const [deadline] = h.scheduler.pending();
    assert.ok(deadline);
    assert.equal(deadline.deadlineMonotonicMs, h.clock.monotonicMs() + 60_000);
    deadline.fire();

    await assert.rejects(execution, (error: unknown) => refusalCode(error) === "prewrite-probe-exception"
      && error instanceof Error && error.cause instanceof Error
      && /exceeded its immutable 60000ms task deadline/u.test(error.cause.message));
    releaseProbe();
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.world.events.includes("prepare"), false);
  });
});

describe("idempotency probe verdicts through the sequencer", () => {
  it.each([
    ["present", { state: "present", proof: { transactionId: "T654321" } }],
    ["absent", ownAbsence],
  ] as const)("refuses a %s verdict when the probe's required capture fails", async (_state, verdict) => {
    const h = await harness({ captureFailure: "probe" });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(verdict);

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) =>
      refusalCode(error) === "prewrite-probe-exception" && error instanceof Error
      && error.cause instanceof TaskError && error.cause.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED"
      && error.cause.cause instanceof Error && error.cause.cause.message === "synthetic capture failure");
    assert.deepEqual(h.world.events, ["probe", "capture:step"]);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("settles a present verdict with the probe's own proof and never clicks", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T654321" } });

    const outcome = await h.execute(contextFor(run, claim));
    assert.deepEqual(outcome, { disposition: "already-present", proofSource: "live-probe",
      output: { transactionId: "T654321" }, proof: { transactionId: "T654321" } });
    assert.deepEqual(h.world.events, ["probe"]);
  });

  it("goes on to fence and click only on an absent verdict for the run's own key", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);

    const outcome = await h.execute(contextFor(run, claim));
    assert.deepEqual(outcome, { disposition: "committed", proofSource: "normal-output",
      output: { transactionId: "T123456" }, proof: { transactionId: "T123456" } });
    assert.ok(h.world.events.includes("commit-click:ucpath.write-fixture.save-submit"));
    assert.equal(intentByKey(h.database)?.status, "committed");
  });

  it.each([
    ["ambiguous", ambiguousProbeVerdict(WRITE_FIXTURE_NOW), "prewrite-probe-ambiguous"],
    ["unknown", unknownProbeVerdict(WRITE_FIXTURE_NOW), "prewrite-probe-unknown"],
    ["foreign absent", foreignAbsence, "prewrite-probe-foreign-absence"],
  ] as const)("refuses a %s verdict before the fence", async (_state, verdict, code) => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(verdict);

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => refusalCode(error) === code);
    assert.deepEqual(h.world.events, ["probe"]);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("refuses a probe output that is not a probe verdict", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push({ state: "present", proof: { transactionId: "not-a-transaction" } });

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => refusalCode(error) === "prewrite-probe-exception");
    assert.equal(intentByKey(h.database), undefined);
  });
});

/* ── parked termination recheck with an operator-typed transaction ID ────── */

const TYPED_ID = "T002209631";
const TYPED_RECEIPT = { kind: "ucpath-termination", emplId: COMPOSITION_EID, effectiveDate: COMPOSITION_EFFECTIVE_DATE,
  transactionId: TYPED_ID, approvalStatus: "Pending", displayedName: COMPOSITION_UCPATH_NAME, source: "ss-smart-hr-detail-read" };
const termination = (patch: Record<string, unknown> = {}) => ({ transactionId: TYPED_ID, emplId: COMPOSITION_EID, action: "TER",
  approvalStatus: "Pending" as const, startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME, ...patch });

interface ReadLease { readonly access: string; readonly owner: Readonly<{ taskId: string; nodeId: string; attempt: number }> | undefined }

async function typedRecheck(
  rows: readonly ReturnType<typeof termination>[],
  options: Readonly<{ ignoreTypedId?: boolean; captureFailure?: Error }> = {},
) {
  const h = await compositionHarness({ rows: [] }); compositions.push(h);
  const { run, claim } = compositionClaimRunning(h.database, h.clock, compositionQueuedRun(), TERMINATION_NODE);
  h.ucpath.commitPerformed = false;
  await assert.rejects(h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, TERMINATION_NODE))));
  const parkedRun = h.database.authority.runs.get(run.envelope.runId);
  const [parked] = h.database.authority.writeIntents.listByRun(run.envelope.runId);
  assert.ok(parkedRun?.lifecycle.state === "parked-write" && parked?.status === "parked");

  const active = h.database.authority.runtimeConfig.get(); assert.ok(active);
  const descriptors = { resolve: (id: string) => id === separationsDescriptor.id ? separationsDescriptor : undefined };
  const kernel = createCommandKernel({
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("e"), publishQueued: () => undefined }),
    appVersion: "0.1.0", configIdentity: { configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId },
    intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    authority: { withAuthorityTransaction: work => h.database.withAuthorityTransaction(work) }, clock: h.clock, ids: sequentialIdFactory("f"),
    descriptors, writeResolution: createWriteResolutionExecutor({ continuation: testRunContinuation(h.database, h.clock), descriptors,
      ids: sequentialIdFactory("g") }),
    workerRuntime: { pool: unusedWorkerPool() },
  });
  assert.equal(kernel.execute({ commandId: "cccccccc-0001-4000-8000-000100000000", requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "recheck-write",
    target: { runId: run.envelope.runId, expectedVersion: parkedRun.version, writeIntentId: parked.writeIntentId,
      intentGeneration: parked.generation, writeAttemptId: parked.currentAttemptId, bindingProofDigest: parked.bindingProofDigest },
    payload: { transactionId: TYPED_ID, occurrenceKeyDigest: parked.idempotencyKeyDigest } }).state, "applied");

  const now = h.clock.now().toISOString();
  const claimed = h.database.authority.runs.claimNext({ workflow: run.envelope.workflow, workerId: COMPOSITION_WORKER_ID, now });
  assert.ok(claimed.state === "claimed");
  const recheckClaim = { workerId: COMPOSITION_WORKER_ID, claimGeneration: claimed.run.claimGeneration };
  const held = { workerId: COMPOSITION_WORKER_ID, claimedAt: now, heartbeatAt: now };
  const validating = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: claimed.run.version,
    claim: recheckClaim, lifecycle: { state: "validating", ...held }, now });
  assert.ok(validating.state === "applied");
  const running = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: validating.run.version,
    claim: recheckClaim, lifecycle: { state: "running", ...held, currentNodeId: TERMINATION_NODE }, now });
  assert.ok(running.state === "applied");

  h.ucpath.rows.splice(0, h.ucpath.rows.length, ...rows);
  h.ucpath.employmentRecords.splice(0, h.ucpath.employmentRecords.length,
    ...rows.map(row => ({ transactionId: row.transactionId, emplRecord: COMPOSITION_SCOPE_OUTPUTS.employment.emplRecord })));
  h.ucpath.events.length = 0;
  const leases: ReadLease[] = [];
  const closes: string[] = [];
  let captures = 0;
  const world = createDeterministicUcpathSmartHrWorldDriver(h.ucpath, () => h.clock.now());
  const driver = options.ignoreTypedId === true
    ? { ...world, scanTerminationTransactions: (input: Parameters<typeof world.scanTerminationTransactions>[0]) =>
      world.scanTerminationTransactions({ ...input, transactionId: rows[0]?.transactionId ?? TYPED_ID }) }
    : world;
  const sessions: TransactionSessionHost = {
    async withDriver(need, _instance, _signal, operation, owner) {
      leases.push({ access: need.access, owner: owner === undefined ? undefined
        : { taskId: owner.taskId, nodeId: owner.nodeId, attempt: owner.attempt } });
      return await operation(driver, async () => {
        captures += 1;
        if (options.captureFailure !== undefined) throw options.captureFailure;
      });
    },
    withTransactionDriver: () => { throw new Error("a typed recheck never opens a transaction lease"); },
    async closeAll(reason) { closes.push(reason); },
  };
  const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(h.database, h.clock), stores: taskStoreRegistry,
    authority: h.database, sessions, emitter: recordingEmitter().emitter, clock: h.clock, ids: sequentialIdFactory("b"),
    scheduler: new ManualScheduler(h.clock), taskDeadlineMs: 60_000, operator: "local-operator", log: recordingLogger().log });
  const settle = sequencer.executeTransaction(compositionContext(running.run, recheckClaim, TERMINATION_NODE))
    .then(outcome => ({ outcome }), (error: unknown) => ({ error }));
  return { h, intent: parked, runId: run.envelope.runId, attempt: running.run.envelope.attempt, leases, closes,
    captures: () => captures, settled: await settle };
}

describe("parked-write recheck of a typed transaction ID through the sequencer", () => {
  it("reads the typed ID on a read lease the verifier owns, and settles its exact proof among matching rows", async () => {
    const { h, intent, attempt, leases, closes, captures, settled } = await typedRecheck([termination(), termination({ transactionId: "T002209632" })]);
    assert.ok("outcome" in settled);
    assert.deepEqual(settled.outcome, { disposition: "committed", proofSource: "recovery-probe", output: { receipt: TYPED_RECEIPT }, proof: TYPED_RECEIPT });
    assert.deepEqual(leases, [{ access: "read", owner: { taskId: "ucpath/verify-termination", nodeId: TERMINATION_NODE, attempt } }]);
    assert.equal(captures(), 1);
    assert.deepEqual(closes, []);
    assert.deepEqual(h.ucpath.events, ["scan"], "the recheck reads and never stages or clicks");
    const committed = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(committed?.status === "committed");
    assert.deepEqual(committed.completionProof.value, TYPED_RECEIPT);
  });

  it.each([
    ["present", [termination()]],
    ["absent", [termination({ transactionId: "T999999999" })]],
  ] as const)("re-parks a %s typed recheck when its required capture fails", async (_verdict, rows) => {
    const failure = new Error("required step screenshot failed");
    const { h, intent, runId, leases, closes, captures, settled } = await typedRecheck(rows, { captureFailure: failure });
    assert.ok("error" in settled && settled.error instanceof Error);
    const cause = settled.error.cause;
    assert.ok(cause instanceof Error);
    assert.equal(cause.cause, failure);
    assert.equal(captures(), 1);
    assert.equal(leases.length, 1);
    assert.deepEqual(closes, ["parked"]);
    assert.deepEqual(h.ucpath.events, ["scan"]);
    const parked = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(parked?.status === "parked");
    assert.equal(parked.recheck, undefined);
    assert.equal(parked.authorityReason?.code, "inline-recovery-probe-exception");
    assert.equal(h.database.authority.runs.get(runId)?.lifecycle.state, "parked-write");
  });

  it.each([
    ["the typed ID is missing", [termination({ transactionId: "T999999999" })], "inline-recovery-absent"],
    ["the typed ID carries another effective date", [termination({ startDate: "06/21/2026" })], "inline-recovery-absent"],
    ["the typed ID shows another displayed subject", [termination({ displayedName: "Another Person" })], "inline-recovery-probe-exception"],
  ] as const)("re-parks without settling when %s", async (_case, rows, code) => {
    const { h, intent, runId, leases, closes, settled } = await typedRecheck(rows);
    assert.ok("error" in settled);
    const parked = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(parked?.status === "parked");
    assert.equal(parked.recheck, undefined);
    assert.equal(parked.authorityReason?.code, code);
    assert.equal(h.database.authority.runs.get(runId)?.lifecycle.state, "parked-write");
    assert.equal(leases.length, 1);
    assert.deepEqual(closes, ["parked"]);
    assert.deepEqual(h.ucpath.events, ["scan"]);
  });

  it("re-parks when the verifier returns another transaction ID than the one typed", async () => {
    const { h, intent, settled } = await typedRecheck([termination({ transactionId: "T002209632" })], { ignoreTypedId: true });
    assert.ok("error" in settled && settled.error instanceof Error);
    const cause = settled.error.cause;
    assert.ok(cause instanceof Error && cause.cause instanceof Error && cause.cause.cause instanceof Error);
    assert.equal(cause.cause.cause.message, "write-recheck-transaction-identity-mismatch");
    const parked = h.database.authority.writeIntents.get(intent.writeIntentId);
    assert.ok(parked?.status === "parked");
    assert.equal(parked.authorityReason?.code, "inline-recovery-probe-exception");
  });
});

/* ── commit and committed settlement ─────────────────────────────────────── */

async function settleProtectedDocument(documentNumber: string, transactionId: string, keySource: "document" | "eid" = "document") {
  const h = await harness();
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun());
  const { run, claim } = claimRunning(h.database, h.clock, { ...queued,
    input: { ...queued.input, raw: { eid: WRITE_FIXTURE_EID, documentNumber }, parsed: { ...queued.input.parsed,
      value: { eid: WRITE_FIXTURE_EID, documentNumber },
      protectedBindings: [{ kind: "test-data-local", name: "separationsKualiFinalizationCanaryDocumentNumber",
        inputPath: "documentNumber", sourceId: "10000000-0000-4000-8000-000000000001" }] } } });
  const key = keySource === "document" ? protectedDocumentFixtureKey(documentNumber) : WRITE_FIXTURE_KEY;
  const keyDigest = deriveIdempotencyKeyDigest("ucpath", key);
  const world = keySource === "document" ? createWriteFixtureWorld() : h.world;
  world.probeResults.push({ ...ownAbsence, evidence: { ...ownAbsence.evidence, idempotencyKeyDigest: keyDigest } });
  world.commitOutput = { transactionId, documentNumber };
  if (keySource === "eid") {
    await h.execute(contextFor(run, claim));
  } else {
    const registry = buildProtectedDocumentWriteFixtureRegistry(world);
    const manager = await writeFixtureSessionManager(writeFixtureSessions(world), registry, h.clock,
      duoCeremonyGatesOver(h.database, h.clock, new ManualScheduler(h.clock)));
    const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(h.database, h.clock), stores: registry, authority: h.database,
      sessions: manager, emitter: recordingEmitter().emitter, clock: h.clock, ids: sequentialIdFactory("a"),
      scheduler: new ManualScheduler(h.clock), taskDeadlineMs: 60_000, operator: "local-operator", log: recordingLogger().log });
    const base = writeFixtureTransactionNode(writeFixtureDescriptor);
    const node = { ...base, commit: { ...base.commit, uses: ProtectedDocumentFixtureCommit,
      bind: () => ({ eid: WRITE_FIXTURE_EID, documentNumber }) } } as unknown as WriteSequencerContext["node"];
    try {
      await withBoundRunConfigFingerprint(manager, run.envelope.configFingerprint, () => sequencer.executeTransaction({
        ...contextFor(run, claim), node, scope: { input: { eid: WRITE_FIXTURE_EID, documentNumber }, outputs: {} } }),
      "headless", { runId: run.envelope.runId, descriptorFingerprint: run.envelope.contractFingerprint });
    } finally { await manager.closeAll("worker-stop"); }
  }
  const intent = h.database.authority.writeIntents.findByPermanentKey("ucpath", key);
  assert.ok(intent?.status === "committed");
  assert.deepEqual(intent.completionProof.value, { transactionId, documentNumber });
  return { key, keyDigest, intent, fingerprint: settlementJournalFingerprint(h, run.envelope.runId, key) };
}

function captureSettlementReplays() {
  const replays: { exact?: unknown; divergent?: unknown; before?: unknown; after?: unknown; settled?: unknown } = {};
  let settledStep = false;
  return {
    replays,
    hooks: { afterSequencedStep: (step: string) => { if (step === "run-transition") settledStep = true; } },
    authority: (database: Harness["database"]) => {
      const withAuthorityTransaction: typeof database.withAuthorityTransaction = work => database.withAuthorityTransaction(repositories => {
        const result = work(repositories);
        if (!settledStep || "exact" in replays) return result;
        const state = () => {
          const settled = result as { run: RunRecord };
          const intent = repositories.writeIntents.listByRun(settled.run.envelope.runId)[0];
          return { generation: database.getMeta().authorityGeneration, run: repositories.runs.get(settled.run.envelope.runId), intent,
            checkpoint: repositories.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID) };
        };
        replays.settled = result;
        replays.before = state();
        replays.exact = work(repositories);
        try {
          const drifted = <T extends { implFingerprint: string } | undefined>(checkpoint: T): T =>
            checkpoint === undefined ? checkpoint : { ...checkpoint, implFingerprint: "f".repeat(64) };
          work(overlay(repositories, {
            runCheckpoints: overlay(repositories.runCheckpoints, {
              get: (...args: Parameters<typeof repositories.runCheckpoints.get>) => drifted(repositories.runCheckpoints.get(...args)) }),
            writeIntents: overlay(repositories.writeIntents, {
              getPublication: (...args: Parameters<typeof repositories.writeIntents.getPublication>) => {
                const publication = repositories.writeIntents.getPublication(...args);
                return publication === undefined ? undefined : { ...publication, checkpoint: drifted(publication.checkpoint) };
              } }),
          }));
          replays.divergent = "accepted";
        } catch (error) { replays.divergent = error; }
        replays.after = state();
        return result;
      });
      return new Proxy(database, { get: (target, key) => {
        if (key === "withAuthorityTransaction") return withAuthorityTransaction;
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) as unknown : value;
      } });
    },
  };
}

describe("commit and committed settlement through the sequencer", () => {
  it("keeps each protected-derived key and digest in authority while the settlement journal ignores protected bytes", async () => {
    const first = await settleProtectedDocument("12345678", "T123456");
    const second = await settleProtectedDocument("87654321", "T123456");
    for (const settled of [first, second]) {
      assert.equal(settled.intent.idempotencyKey, settled.key);
      assert.equal(settled.intent.idempotencyKeyDigest, settled.keyDigest);
    }
    assert.notEqual(first.keyDigest, second.keyDigest);
    assert.equal(first.fingerprint, second.fingerprint);
    assert.notEqual((await settleProtectedDocument("12345678", "T234567")).fingerprint, first.fingerprint);
  });

  it("ignores protected proof bytes for an EID-keyed settlement and binds the ordinary transaction ID", async () => {
    const first = await settleProtectedDocument("12345678", "T123456", "eid");
    const second = await settleProtectedDocument("87654321", "T123456", "eid");
    for (const settled of [first, second]) {
      assert.equal(settled.intent.idempotencyKey, WRITE_FIXTURE_KEY);
      assert.equal(settled.intent.idempotencyKeyDigest, settled.keyDigest);
    }
    assert.equal(first.fingerprint, second.fingerprint);
    assert.notEqual((await settleProtectedDocument("12345678", "T234567", "eid")).fingerprint, first.fingerprint);
  });

  it("writes the intent, checkpoint and run transition together", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);
    h.world.onCommitClick = () => h.clock.advanceWall(60_000);

    await h.execute(contextFor(run, claim));
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "committed");
    assert.deepEqual(intent.completionProof, { schemaHash: FIXTURE_PROOF_HASH, value: { transactionId: "T123456" } });
    const checkpoint = h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID);
    assert.ok(checkpoint);
    assert.equal(checkpoint.claimGeneration, claim.claimGeneration);
    assert.equal(checkpoint.writtenAt, intent.confirmedAt);
    assert.deepEqual(checkpoint.output.value, { disposition: "committed", proofSource: "normal-output",
      proof: { schemaHash: FIXTURE_PROOF_HASH, value: { transactionId: "T123456" } },
      output: { schemaHash: deriveSchemaHash(WriteFixtureCommit.output, "output"), value: { transactionId: "T123456" } },
      confirmedAt: intent.confirmedAt });
    const settled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(settled?.lifecycle.state === "running");
    assert.notEqual(intent.confirmedAt, settled.lifecycle.claimedAt);
    assert.equal(settled.lifecycle.heartbeatAt, intent.confirmedAt);
  });

  it("replays the exact settlement bundle without writes and refuses it against changed durable evidence", async () => {
    const capture = captureSettlementReplays();
    const h = await harness({ hooks: capture.hooks, authority: capture.authority });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);

    await h.execute(contextFor(run, claim));
    const { replays } = capture;
    assert.deepEqual((replays.exact as { run: RunRecord }).run, (replays.settled as { run: RunRecord }).run);
    assert.ok(replays.divergent instanceof Error);
    assert.match(replays.divergent.message, /write settlement replay differs from its durable evidence/u);
    assert.deepEqual(replays.after, replays.before, "neither replay writes authority");
  });

  it("replays a settled node from its checkpoint without writes and refuses the replay across drift", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);
    const first = await h.execute(contextFor(run, claim));
    const settled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(settled);
    const before = authoritySnapshot(h, run.envelope.runId);
    h.world.events.length = 0;

    assert.deepEqual(await h.execute(contextFor(settled, claim)), first);
    await assert.rejects(h.execute(contextFor(settled, claim, writeFixtureDescriptorAfterUnrelatedEdit)), /drifted descriptor\/impl/u);
    assert.deepEqual(h.world.events, []);
    assert.deepEqual(authoritySnapshot(h, run.envelope.runId), before);
  });

  it("parks instead of settling when the run is no longer held by the exact running claim", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);
    assert.ok(run.lifecycle.state === "running");
    const stale = RunRecordSchema.parse({ ...run, lifecycle: { ...run.lifecycle, claimedAt: "2026-01-01T00:00:00.000Z" } });

    await assert.rejects(h.execute(contextFor(stale, claim)), /settlement did not commit: beat ⑦ requires the exact running claim holder/u);
    assert.ok(h.world.events.includes("commit-click:ucpath.write-fixture.save-submit"));
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "parked");
    assert.equal(intent.parkedCode, "unknown");
    assert.equal(h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
  });

  it("refuses a changed settlement request for the same lifecycle command and writes nothing", async () => {
    const stale = staleAuthority();
    const h = await harness({ authority: stale.authority });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);
    let clicked: StaleView | undefined;
    h.world.onCommitClick = () => {
      const intent = intentByKey(h.database), current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(intent?.status === "attempting" && current);
      clicked = { intent, run: current, runInSettlement: true };
    };
    await h.execute(contextFor(run, claim));
    assert.ok(clicked && intentByKey(h.database)?.status === "committed");
    const before = authoritySnapshot(h, run.envelope.runId);
    h.world.onCommitClick = undefined;
    h.world.events.length = 0;
    h.clock.advanceWall(60_000);
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T123456" } });

    stale.state.view = clicked;
    await assert.rejects(h.execute(contextFor(clicked.run, claim)));
    stale.state.view = undefined;
    assert.ok(stale.state.refusals.some(error => error instanceof Error && /replay-divergent/u.test(error.message)),
      "the second settlement reaches the lifecycle journal and is refused there");
    assert.deepEqual(h.world.events, ["probe"]);
    assert.deepEqual(authoritySnapshot(h, run.envelope.runId), before);
  });

  it("refuses to settle an already-parked run at the settlement boundary and leaves its authority unchanged", async () => {
    const stale = staleAuthority();
    const h = await harness({ authority: stale.authority });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(ownAbsence);
    let clicked: StaleView | undefined;
    h.world.onCommitClick = () => {
      const intent = intentByKey(h.database), current = h.database.authority.runs.get(run.envelope.runId);
      assert.ok(intent?.status === "attempting" && current);
      clicked = { intent, run: current, runInSettlement: false };
    };
    h.world.afterCommitClickBeforeTaskSettlement = async () => { throw new Error("browser crashed after the click"); };
    await assert.rejects(h.execute(contextFor(run, claim)));
    assert.ok(clicked && intentByKey(h.database)?.status === "parked");
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
    const before = authoritySnapshot(h, run.envelope.runId);
    h.world.onCommitClick = undefined;
    h.world.afterCommitClickBeforeTaskSettlement = undefined;
    h.world.events.length = 0;
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T654321" } });

    stale.state.view = clicked;
    await assert.rejects(h.execute(contextFor(clicked.run, claim)));
    stale.state.view = undefined;
    assert.ok(stale.state.refusals.some(error => error instanceof RunLifecycleRefusedError
      && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost"),
    "settlement reaches the parked run and refuses the advance");
    assert.deepEqual(h.world.events, ["probe"]);
    assert.deepEqual(authoritySnapshot(h, run.envelope.runId), before);
  });
});
