import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import type { TestClock } from "../../../../src/rules/time/clock.js";
import type { MonotonicDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/deadline-scheduler.js";
import { absentProbeEvidence } from "../../fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions, type WriteFixtureWorld } from "../../fixtures/write-sequencer-fixtures.js";
import { receiptWriteDescriptor as writeFixtureDescriptor } from "../../fixtures/cancelled-save.js";

type CancelledSaveHarness = {
  database: AuthorityDatabase;
  kernel: Pick<CommandKernel, "execute">;
  clock: TestClock;
  world: WriteFixtureWorld;
  scheduler: MonotonicDeadlineScheduler;
};

type AbsentCommand = (
  type: "resolve-write-absent",
  target: Readonly<{ runId: string; expectedVersion: number; writeIntentId: string; intentGeneration: number }>,
  payload: Record<string, unknown>,
) => Readonly<{ commandId: string }>;

export function cancelParkedSave(h: CancelledSaveHarness, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: h.clock.now().toISOString(), commandId: randomUUID(), target: { runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = h.database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

function parkedSaveOf(database: AuthorityDatabase, runId: string) {
  const intent = database.authority.writeIntents.listByRun(runId)[0];
  assert.ok(intent?.status === "parked");
  return intent;
}

export function answerCancelledAbsent(h: CancelledSaveHarness, run: RunRecord, resolutionCommand: AbsentCommand) {
  const intent = parkedSaveOf(h.database, run.envelope.runId);
  createReceiptService({ database: h.database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(h.database, h.clock) })
    .ensureReceipt(run.envelope.runId);
  const current = h.database.authority.runs.get(run.envelope.runId);
  assert.ok(current);
  const target = { runId: current.envelope.runId, expectedVersion: current.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const command = resolutionCommand("resolve-write-absent", target, {});
  const result = h.kernel.execute({ ...command, requestedAt: h.clock.now().toISOString() });
  assert.equal(result.state, "applied");
  return { intent, result, command };
}

export async function settleCancelledAbsent(h: CancelledSaveHarness, database: AuthorityDatabase, run: RunRecord) {
  const pending = nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString());
  assert.ok(pending);
  const stores = buildWriteFixtureRegistry(h.world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(h.world), stores, h.clock);
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  const intent = parkedSaveOf(database, run.envelope.runId);
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const slot = database.authority.workerSlots.active(writeFixtureDescriptor.id)[0];
  assert.ok(slot);
  const worker = { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(slot.workerId), ids: systemIdFactory,
    assertCurrent: () => assert.ok(database.authority.workerSlots.get(slot.workerId)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock: h.clock, scheduler: h.scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  await readCancelledAnswer(worker, pending);
  assert.equal(nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString()), undefined);
  assert.equal(database.authority.writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.deepEqual(database.authority.runs.get(run.envelope.runId)?.lifecycle, run.lifecycle);
}
