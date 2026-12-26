import assert from "node:assert/strict";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import type { WriteSequencerContext } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { createWriteSequencer, type TransactionSessionHost } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { createDeterministicUcpathSmartHrWorldDriver } from "../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { runClaim, type RunRecord } from "../../../../src/models/run/record.js";

import { seedFilingJobSkip, seedTerminationDependencies } from "../../fixtures/integration/separations-run-fixtures.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { testRunContinuation, testRunLifecycle } from "../../fixtures/run-lifecycle-fixtures.js";
import { ManualScheduler, recordingEmitter, recordingLogger } from "../phase1f-executor-harness.js";
import { separationsDescriptor } from "../registered-workflows.js";
import {
  COMPOSITION_EFFECTIVE_DATE, COMPOSITION_EID, COMPOSITION_SCOPE_OUTPUTS, COMPOSITION_UCPATH_NAME, COMPOSITION_WORKER_ID,
  compositionClaimRunning, compositionContext, compositionHarness, compositionQueuedRun, TERMINATION_NODE, type CompositionHarness,
} from "../separations-composition-fixtures.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";

const TYPED_ID = "T002209631";
export const TYPED_RECEIPT = { kind: "ucpath-termination", emplId: COMPOSITION_EID, effectiveDate: COMPOSITION_EFFECTIVE_DATE,
  transactionId: TYPED_ID, approvalStatus: "Pending", displayedName: COMPOSITION_UCPATH_NAME, source: "ss-smart-hr-detail-read" };
export const termination = (patch: Record<string, unknown> = {}) => ({ transactionId: TYPED_ID, emplId: COMPOSITION_EID, action: "TER",
  approvalStatus: "Pending" as const, startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME, ...patch });

interface ReadLease { readonly access: string; readonly owner: Readonly<{ taskId: string; nodeId: string; attempt: number }> | undefined }

type TerminationRow = ReturnType<typeof termination>;
type RecheckOptions = Readonly<{
  ignoreTypedId?: boolean;
  captureFailure?: Error;
  answer?: Readonly<Record<string, unknown>>;
  attemptAttribution?: (() => boolean) | undefined;
  renewDuringRead?: boolean;
}>;

async function parkTermination(h: CompositionHarness) {
  const { run, claim } = compositionClaimRunning(h.database, h.clock, compositionQueuedRun(), TERMINATION_NODE);
  seedTerminationDependencies(h.database.authority, run, "matching");
  seedFilingJobSkip(h.path, run);
  h.ucpath.commitPerformed = false;
  await assert.rejects(h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, TERMINATION_NODE))));
  const parkedRun = h.database.authority.runs.get(run.envelope.runId);
  const [parked] = h.database.authority.writeIntents.listByRun(run.envelope.runId);
  assert.ok(parkedRun?.lifecycle.state === "parked-write" && parked?.status === "parked");
  return { run, parkedRun, parked };
}

const RECHECK_ID = "cccccccc-0001-4000-8000-000100000000";

function requestRecheck(h: CompositionHarness, { run, parkedRun, parked }: Awaited<ReturnType<typeof parkTermination>>,
  answer: RecheckOptions["answer"] = { transactionId: TYPED_ID, operatorConfirmedSaved: true }) {
  const active = h.database.authority.runtimeConfig.get();
  assert.ok(active);
  const descriptors = { resolve: (id: string) => id === separationsDescriptor.id ? separationsDescriptor : undefined };
  const kernel = createCommandKernel({
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("e"), publishQueued: () => undefined }),
    appVersion: "0.1.0", configIdentity: { configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId },

    authority: { withAuthorityTransaction: work => h.database.withAuthorityTransaction(work) }, clock: h.clock, ids: sequentialIdFactory("f"),
    descriptors, writeResolution: createWriteResolutionExecutor({ continuation: testRunContinuation(h.database, h.clock), descriptors,
      ids: sequentialIdFactory("g") }),
    workerRuntime: { pool: unusedWorkerPool() },
  });
  return kernel.execute({ commandId: RECHECK_ID, requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "recheck-write",
    target: { runId: run.envelope.runId, expectedVersion: parkedRun.version, writeIntentId: parked.writeIntentId,
      intentGeneration: parked.generation, writeAttemptId: parked.currentAttemptId, bindingProofDigest: parked.bindingProofDigest },
    payload: { ...answer, occurrenceKeyDigest: parked.idempotencyKeyDigest } }).state;
}

function claimRecheck(h: CompositionHarness, run: RunRecord) {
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
  return { run: running.run, claim: recheckClaim };
}

function recheckSessions(h: CompositionHarness, rows: readonly TerminationRow[], options: RecheckOptions) {
  const leases: ReadLease[] = [];
  const closes: string[] = [];
  let captures = 0;
  const world = createDeterministicUcpathSmartHrWorldDriver(h.ucpath, () => h.clock.now());
  const driver = options.ignoreTypedId === true || options.renewDuringRead === true
    ? { ...world, scanTerminationTransactions: async (input: Parameters<typeof world.scanTerminationTransactions>[0]) => {
      if (options.renewDuringRead === true) {
        const run = h.database.authority.runs.listByWorkflow(separationsDescriptor.id).find(record => record.lifecycle.state === "running");
        assert.ok(run);
        const claim = runClaim(run);
        assert.ok(claim);
        const { workerId, claimGeneration } = claim;
        const renewal = h.database.authority.runs.renewClaim({ runId: run.envelope.runId, claim: { workerId, claimGeneration }, now: h.clock.now().toISOString() });
        assert.equal(renewal.state, "renewed");
      }
      return world.scanTerminationTransactions(options.ignoreTypedId === true ? { ...input, transactionId: rows[0]?.transactionId ?? TYPED_ID } : input);
    } }
    : world;
  const sessions: TransactionSessionHost = {
    async withDriver(need, _instance, _signal, { operation, screenshotOwner: owner }) {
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
  return { sessions, leases, closes, captures: () => captures };
}

function recheckContext(run: RunRecord, claim: Parameters<typeof compositionContext>[1], options: RecheckOptions): WriteSequencerContext {
  const context = compositionContext(run, claim, TERMINATION_NODE);
  if (options.attemptAttribution === undefined) return context;
  const { commit } = context.node;
  const writeSafety = { ...commit.uses.writeSafety, attemptAttribution: options.attemptAttribution };
  return { ...context, node: { ...context.node, commit: { ...commit, uses: { ...commit.uses, writeSafety } } } };
}

export function createTypedRecheckWorld() {
  const compositions: CompositionHarness[] = [];
  async function typedRecheck(rows: readonly TerminationRow[], options: RecheckOptions = {}) {
    const h = await compositionHarness({ rows: [] });
    compositions.push(h);
    const original = await parkTermination(h);
    assert.equal(requestRecheck(h, original, options.answer), "applied");
    const running = claimRecheck(h, original.run);
    h.ucpath.rows.splice(0, h.ucpath.rows.length, ...rows);
    h.ucpath.employmentRecords.splice(0, h.ucpath.employmentRecords.length,
      ...rows.map(row => ({
        transactionId: row.transactionId, emplRecord: COMPOSITION_SCOPE_OUTPUTS.employment.emplRecord,
        positionNumber: "40012345", comments: COMPOSITION_SCOPE_OUTPUTS.dates.terminationComments, initiatorComments: COMPOSITION_SCOPE_OUTPUTS.dates.terminationComments,
      })));
    h.ucpath.events.length = 0;
    const { sessions, leases, closes, captures } = recheckSessions(h, rows, options);
    const sequencer = createWriteSequencer({ lifecycle: testRunLifecycle(h.database, h.clock), stores: taskStoreRegistry,
      authority: h.database, sessions, emitter: recordingEmitter().emitter, clock: h.clock, ids: sequentialIdFactory("b"),
      scheduler: new ManualScheduler(h.clock), taskDeadlineMs: 60_000, operator: "local-operator", log: recordingLogger().log });
    const settled = await sequencer.executeTransaction(recheckContext(running.run, running.claim, options))
      .then(outcome => ({ outcome }), (error: unknown) => ({ error }));
    const { runId, attempt } = running.run.envelope;
    return { h, intent: original.parked, runId, attempt, leases, closes, captures, settled };
  }
  async function answerSaved(answer: RecheckOptions["answer"]) {
    const h = await compositionHarness({ rows: [] });
    compositions.push(h);
    const original = await parkTermination(h);
    const state = requestRecheck(h, original, answer);
    return { state, recorded: h.database.authority.commands.get(RECHECK_ID), intent: h.database.authority.writeIntents.get(original.parked.writeIntentId), original: original.parked };
  }
  async function cleanup() {
    for (const composition of compositions.splice(0)) await composition.dispose();
  }
  return { typedRecheck, answerSaved, cleanup };
}
