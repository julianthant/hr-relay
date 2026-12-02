import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { interruptedRetainedSteps } from "../../../../src/backend/runs/start/recovery-plan.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { continuationEvidenceDigest } from "../../../../src/backend/storage/sqlite/run-continuation.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../src/models/processing/workbooks/reference-choice.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";
import type { canonicalChildExecution } from "./canonical-child-execution.js";

type World = Readonly<{ database: AuthorityDatabase; clock: Clock; canonical: ReturnType<typeof canonicalChildExecution> }>;

export function rerunAfterWorksheetChoice({ database, clock, canonical }: World, descriptor: AnyWorkflowDescriptor, source: RunRecord) {
  const runId = source.envelope.runId;
  const original = database.authority.gateResults.get(`${runId}:${WORKSHEET_ROW_CHOICE_GATE}`);
  assert.ok(original && "commandId" in original);
  const { workerId } = testWorkerLifetime(database, descriptor.id, 1);
  const claim = canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId,
    runtimeConfig: selectRunRuntime(database.authority) });
  assert.ok(claim.state === "applied" && claim.run.envelope.runId === runId);
  const endedAt = clock.now().toISOString();
  const interrupted = database.withAuthorityTransaction(repositories => repositories.runs.transition({
    runId, expectedVersion: claim.run.version, now: endedAt, claim: { workerId, claimGeneration: claim.run.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt },
  }));
  assert.ok(interrupted.state === "applied");
  const retained = interruptedRetainedSteps(database.authority, descriptor, interrupted.run);
  const selectedStepKeys = descriptor.timeline.filter(step => !retained.some(completed => completed.key === step.key)).map(step => step.key);
  const rerun = canonical.start(descriptor, undefined, { dryRun: source.envelope.dryRun, selectedStepKeys,
    rerunSource: { runId, expectedVersion: interrupted.run.version, intent: "rerun", selectedStepKeys } });
  assert.deepEqual(rerun.envelope.continuation?.gates.find(gate => gate.nodeId === original.nodeId), {
    nodeId: original.nodeId, gateId: original.gateId, runId, digest: continuationEvidenceDigest(original),
  });
  return { rerun, original };
}

export function assertContinuedWorksheetReceipt({ database, canonical }: World, descriptor: AnyWorkflowDescriptor,
  { rerun, original }: ReturnType<typeof rerunAfterWorksheetChoice>) {
  const runId = rerun.envelope.runId;
  const service = createReceiptService({ database, runReader: canonical.lifecycle, descriptors: [descriptor] });
  const receipt = service.ensureReceipt(runId);
  assert.ok(receipt.observations.some(fact => fact.state === "satisfied" && fact.source.kind === "continued-gate-result"
    && fact.source.sourceRunId === original.runId && fact.source.commandId === original.commandId));
  assert.ok(receipt.decisions.some(decision => decision.kind === "gate" && decision.outcome === "taken"
    && decision.reason.includes(original.runId) && decision.reason.includes(original.commandId)));
  assert.equal(database.authority.gateResults.get(`${runId}:${WORKSHEET_ROW_CHOICE_GATE}`), undefined);
  assert.deepEqual(service.ensureReceipt(runId), receipt);
}
