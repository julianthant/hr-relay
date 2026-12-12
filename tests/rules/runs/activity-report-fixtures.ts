import assert from "node:assert/strict";
import { DeletedRunRecordSchema, type DeletedRunRecord } from "../../../src/models/run/deleted-run.js";
import { RunLifecycleSchema, RunRecordSchema } from "../../../src/models/run/record.js";
import type { RunResultRecord } from "../../../src/models/run/result.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../src/models/trust/evidence.js";
import { fixtureDescriptor } from "../../support/fixtures/descriptor-fixtures.js";
import { CURRENT_SEPARATIONS_RESULT, separationsRunResultRecord } from "../../support/fixtures/integration/separations-run-fixtures.js";
import {
  atDayOffset, claimEventOf, cleanReceiptOf, failureRecordOf, instantOffsetOf,
  queuedEventOf as queuedEventBase, runEndedEventOf, runRecordOf as runRecordBase,
  uuidOf, type DashboardWorld,
} from "../../support/helpers/backend/dashboard-harness.js";

export const canonicalResults = new WeakMap<DashboardWorld,Map<string,RunResultRecord>>();
export const deletedRuns = new WeakMap<DashboardWorld, Map<string, DeletedRunRecord>>();

export function runRecordOf(input: Parameters<typeof runRecordBase>[0]) {
  const lifecycle = RunLifecycleSchema.parse(input.lifecycle ?? {state:"queued"});
  if (lifecycle.state !== "terminal" || !["done","failed"].includes(lifecycle.outcome)) return runRecordBase(input);
  const base = runRecordBase({...input,lifecycle:{state:"queued"}});
  const version = Math.max(2,base.version), claimGeneration = Math.max(1,base.claimGeneration);
  return RunRecordSchema.parse({...base,lifecycle,version,claimGeneration,updatedAt:lifecycle.endedAt,completion:{
    schemaVersion:1,kind:lifecycle.outcome,expectedVersion:version-1,
    claim:{workerId:"activity-fixture-worker",claimGeneration},authorizedAt:lifecycle.endedAt,
    ...(lifecycle.outcome === "done" ? {resultDigest:"a".repeat(64)} : {failureId:lifecycle.failureId}),
  }});
}
export function queuedEventOf(w: DashboardWorld, input: Parameters<typeof runRecordBase>[0]) {
  const event = queuedEventBase(w,{...input,lifecycle:{state:"queued"}});
  if (input.lifecycle !== undefined) w.authority.put(runRecordOf({...input,enqueuedAt:input.enqueuedAt ?? w.clock.now().toISOString()}));
  return event;
}

const CLAIM = {
  workerId: "person-lookup-worker-1",
  claimedAt: "2026-08-03T17:00:05.000Z",
  heartbeatAt: "2026-08-03T17:00:05.000Z",
} as const;

export function boundReceipt(w: DashboardWorld, receipt: RunEvidenceReceipt): RunEvidenceReceipt {
  const run = w.authority.records.get(receipt.runId);
  assert.ok(run);
  const e = run.envelope;
  return RunEvidenceReceiptSchema.parse({ ...receipt, runId: e.runId, traceId: e.traceId, attempt: e.attempt,
    workflowId: e.workflow, descriptorFingerprint: e.contractFingerprint, configFingerprint: e.configFingerprint });
}

export function receiptWithPersonFactOf(
  seed: number,
  identity: Readonly<{ transform: "digest" | "last4"; value: string }>,
) {
  return RunEvidenceReceiptSchema.parse({
    ...cleanReceiptOf({ seed }),
    observations: [{
      id: uuidOf(seed + 7300),
      field: "emplId",
      mandatory: true,
      source: { kind: "system", taskId: "ucpath/search-person-org", observedAt: instantOffsetOf(0) },
      state: "satisfied",
      value: {
        key: "selection.selected.emplId",
        state: "transformed",
        classification: "direct-identifier",
        transform: identity.transform,
        value: identity.value,
      },
    }],
  });
}

export function personResult(w: DashboardWorld, seed: number, identity: string) {
  const prior=w.authority.records.get(uuidOf(seed));
  if(prior===undefined)throw new Error("activity-fixture-run-missing");
  const run=runRecordOf({seed,workflow:"separations",lifecycle:{state:"terminal",outcome:"done",endedAt:instantOffsetOf(0,1000)}});
  const result=separationsRunResultRecord(run,{...CURRENT_SEPARATIONS_RESULT,
    approved:{...CURRENT_SEPARATIONS_RESULT.approved,emplId:identity}});
  w.authority.put({...run,envelope:{...run.envelope,shape:prior.envelope.shape,...(prior.envelope.parent===undefined?{}:{parent:prior.envelope.parent})}});
  canonicalResults.get(w)?.set(run.envelope.runId,result);
}

export function deleteFixtureRun(w: DashboardWorld, seed: number): void {
  const run = w.authority.getRun(uuidOf(seed));
  assert.ok(run);
  const deleted = deletedRuns.get(w);
  assert.ok(deleted);
  deleted.set(run.envelope.runId, DeletedRunRecordSchema.parse({
    runId: run.envelope.runId, workflow: run.envelope.workflow, traceId: run.envelope.traceId,
    itemId: run.envelope.itemId, attempt: run.envelope.attempt, runNumber: run.runNumber ?? null,
    ordinalSource: "tombstone", origin: "queue", commandId: uuidOf(8000 + seed),
    deletedAt: w.clock.now().toISOString(), tallyVersion: 3, removed: [],
  }));
  w.authority.records.delete(run.envelope.runId);
}

function seedLookupDay(w: DashboardWorld): void {
  atDayOffset(w, 0);
  queuedEventOf(w, { seed: 1 });
  claimEventOf(w, 1);
  runEndedEventOf(w, 1, "done");
  w.authority.put(runRecordOf({
    seed: 1,
    lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(0, 5_000) },
    version: 3,
  }));

  queuedEventOf(w, { seed: 2 });
  claimEventOf(w, 2);
  w.authority.failures.set(uuidOf(9002), failureRecordOf({ seed: 2, code: "STALE_SESSION", transient: true }));
  runEndedEventOf(w, 2, "failed", { failureId: uuidOf(9002) });
  w.authority.put(runRecordOf({
    seed: 2,
    lifecycle: {
      state: "terminal", outcome: "failed", endedAt: instantOffsetOf(0, 20_000), failureId: uuidOf(9002),
    },
    version: 3,
  }));

  queuedEventOf(w, { seed: 3 });
}

function seedFinalizationDay(w: DashboardWorld): void {
  atDayOffset(w, 1);
  const kuali = "separations-kuali-finalization";
  for (const [seed, code, transient, ms] of [
    [4, "STALE_SESSION", true, 60_000],
    [5, "SUBJECT_MISMATCH", false, 10_000],
  ] as const) {
    queuedEventOf(w, { seed, workflow: kuali });
    w.authority.failures.set(
      uuidOf(9000 + seed),
      failureRecordOf({ seed, code, transient, workflow: kuali }),
    );
    runEndedEventOf(w, seed, "failed", { workflow: kuali, failureId: uuidOf(9000 + seed) });
    w.authority.put(runRecordOf({
      seed,
      enqueuedAt: instantOffsetOf(1),
      workflow: kuali,
      lifecycle: {
        state: "terminal",
        outcome: "failed",
        endedAt: instantOffsetOf(1, ms),
        failureId: uuidOf(9000 + seed),
      },
      version: 3,
    }));
  }

  queuedEventOf(w, { seed: 6, workflow: kuali, lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(1) } });
  deleteFixtureRun(w, 6);
}

function seedOperationDay(w: DashboardWorld): void {
  atDayOffset(w, 2);
  queuedEventOf(w, { seed: 7, workflow: "unknown-flow" });
  w.authority.put(runRecordOf({
    seed: 7,
    enqueuedAt: instantOffsetOf(2),
    workflow: "unknown-flow",
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: instantOffsetOf(2, 30_000) },
    version: 3,
  }));

  queuedEventOf(w, { seed: 8, workflow: fixtureDescriptor.id });
  w.authority.put(runRecordOf({
    seed: 8,
    enqueuedAt: instantOffsetOf(2),
    workflow: fixtureDescriptor.id,
    lifecycle: { state: "running", ...CLAIM, claimedAt: instantOffsetOf(2), heartbeatAt: instantOffsetOf(2) },
    claimGeneration: 1,
    version: 2,
  }));
  claimEventOf(w, 8);

  queuedEventOf(w, { seed: 9, shape: "operation", title: "I-9 batch" });
  queuedEventOf(w, { seed: 10, shape: "operation-member", parentSeed: 9 });
  queuedEventOf(w, { seed: 11, shape: "operation-member", parentSeed: 9 });
}

function seedOutsideRange(w: DashboardWorld): void {
  atDayOffset(w, 3);
  queuedEventOf(w, { seed: 12 });
  runEndedEventOf(w, 12, "done");
  w.authority.put(runRecordOf({
    seed: 12,
    enqueuedAt: instantOffsetOf(3),
    lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(3, 1_000) },
    version: 3,
  }));
}

export function seedActivityWorld(w: DashboardWorld): void {
  seedLookupDay(w);
  seedFinalizationDay(w);
  seedOperationDay(w);
  seedOutsideRange(w);
}
