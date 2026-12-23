import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import type { FailureDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import { finishedEmergencyContactFilingAncestors } from "../../../storage/sqlite/emergency-contact-filing-retry.js";
import { savedRecordSystem } from "../../decisions/decision-catalog.js";
import { ocrChildRetryAvailable } from "../../lifecycle/ocr-review-authority.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { aggregateMemberRetryAvailable } from "../run-retry.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";

export type EarlierSave = Readonly<{ context: string; retryable: boolean; run?: RunDecisionWire["earlierRun"] }>;

export function earlierSaveOf(deps: RunDetailQueryDeps, failure: FailureRecord): EarlierSave | undefined {
  const { canonical } = deps;
  const { earlierWriteIntentId } = failure;
  if (canonical === undefined || earlierWriteIntentId === undefined) return undefined;
  const context = operatorFailureSentence(failure.code);
  return canonical.database.withAuthorityReadSnapshot(() => {
    const save = canonical.database.authority.writeIntents.get(earlierWriteIntentId);
    if (save === undefined || !("runId" in save)) return { context, retryable: true };
    const source = canonical.reader.read(save.runId);
    const earlier = source.state === "present" && source.disposition === "live" ? source.run : undefined;
    const run = earlier === undefined ? undefined
      : { runId: earlier.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(earlier.envelope.enqueuedAt))) };
    if (save.status !== "parked") return { context, retryable: true, run };
    return earlier === undefined || earlier.lifecycle.state === "terminal"
      ? { context: `${context} Check and finish it in ${savedRecordSystem(save.taskId)}.`, retryable: false, run }
      : { context: `${context} Answer the save in that run, then retry.`, retryable: true, run };
  });
}

export function failureRetry(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord): FailureDetailWire["retry"] {
  const canonical = deps.canonical;
  if (canonical === undefined || failure.writeState !== "not-attempted") return undefined;
  return canonical.database.withAuthorityReadSnapshot(() => {
    const repositories = canonical.database.authority;
    if (finishedEmergencyContactFilingAncestors(repositories, run) !== undefined) return undefined;
    const descriptor = canonical.descriptors.resolve(run.envelope.workflow), source = canonical.reader.read(run.envelope.runId);
    if (descriptor === undefined || hasRunDescriptorDrift(run, descriptor)
      || source.state !== "present" || source.disposition !== "live"
      || run.input.parsed?.value === undefined || repositories.runs.admission().state !== "open"
      || repositories.writeIntents.listByRun(run.envelope.runId).length > 0) return undefined;
    if (descriptor.enqueue === "reject-active" && repositories.runs.listByItem({ workflow: run.envelope.workflow, itemId: run.envelope.itemId })
      .some(attempt => attempt.envelope.runId !== run.envelope.runId && attempt.lifecycle.state !== "terminal")) return undefined;
    if (run.envelope.parent !== undefined && !ocrChildRetryAvailable(repositories, canonical.reader, run,
      workflowId => canonical.descriptors.resolve(workflowId)) && !aggregateMemberRetryAvailable(repositories, canonical.reader, run,
      workflowId => canonical.descriptors.resolve(workflowId))) return undefined;
    return FailureRetryWireSchema.parse({ key: "retry-failed-step", label: "Retry step", kind: "command", command: "retry",
      expectedVersion: run.version, intent: "neutral", icon: "retry", placement: ["banner"] });
  });
}
