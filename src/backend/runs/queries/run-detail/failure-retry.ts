import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import type { FailureDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { finishedEmergencyContactFilingAncestors } from "../../../storage/sqlite/emergency-contact-filing-retry.js";
import { manualFinish, PARKED_WRITE_RECORDS, savedRecordSystem } from "../../decisions/decision-catalog.js";
import { ocrChildRetryAvailable } from "../../lifecycle/ocr-review-authority.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { aggregateMemberRetryAvailable } from "../run-retry.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";

export type EarlierSave = Readonly<{ sentence: string; run?: RunDecisionWire["earlierRun"] }>
  & (Readonly<{ state: "waiting" | "settled" }> | Readonly<{ state: "ended"; next: string }>);

const reviewEarlierSave = (taskId: string): string => {
  const record = PARKED_WRITE_RECORDS[taskId]?.record ?? "record";
  return `Start the run again to review it. If the review does not show it, find the saved ${record} in ${savedRecordSystem(taskId)}. File only a different ${record} there.`;
};

function earlierRunOf({ reader }: NonNullable<RunDetailQueryDeps["canonical"]>, save: WriteIntentRecord) {
  if (!("runId" in save)) return undefined;
  const source = reader.read(save.runId);
  return source.state === "present" && source.disposition === "live" ? source.run : undefined;
}

export function earlierSaveOf(deps: RunDetailQueryDeps, failure: FailureRecord): EarlierSave | undefined {
  const { canonical } = deps;
  const { earlierWriteIntentId } = failure;
  if (canonical === undefined || earlierWriteIntentId === undefined) return undefined;
  const sentence = operatorFailureSentence(failure.code);
  return canonical.database.withAuthorityReadSnapshot(() => {
    const save = canonical.database.authority.writeIntents.get(earlierWriteIntentId);
    if (save === undefined) return { sentence, state: "settled" };
    const earlier = earlierRunOf(canonical, save);
    const run = earlier === undefined ? undefined
      : { runId: earlier.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(earlier.envelope.enqueuedAt))) };
    if (failure.code === "EARLIER_SAVE_NOT_REVIEWED") return { sentence, state: "ended", next: reviewEarlierSave(save.taskId), run };
    const blocks = save.status === "parked"
      || (save.status === "attempting" || save.status === "retryable") && PARKED_WRITE_RECORDS[save.taskId]?.byHand !== undefined;
    if (!blocks) return { sentence, state: "settled", run };
    return save.status === "retryable" || earlier === undefined || earlier.lifecycle.state === "terminal"
      ? { sentence, state: "ended", next: manualFinish(save.taskId), run }
      : { sentence, state: "waiting", run };
  });
}

export function earlierSaveContext(earlier: EarlierSave, failure: Pick<FailureDetailWire, "retry" | "writeState">): string {
  const answer = failure.retry === undefined ? "Answer the save in that run." : "Answer the save in that run, then retry.";
  const next = earlier.state === "ended" ? earlier.next : answer;
  const saved = failure.writeState === "committed" || failure.writeState === "verified" ? "Another change was already saved." : undefined;
  return [earlier.sentence, earlier.state === "settled" ? undefined : next, saved].filter(part => part !== undefined).join(" ");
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
