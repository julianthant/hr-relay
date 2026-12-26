import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import type { FailureDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { ErrorCodeSchema, LocalDateSchema } from "../../../../rules/identity/ids.js";
import { checkEarlierSaves } from "../../../storage/sqlite/earlier-save.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { finishedEmergencyContactFilingAncestors } from "../../../storage/sqlite/emergency-contact-filing-retry.js";
import { manualFinish, PARKED_WRITE_RECORDS } from "../../decisions/decision-catalog.js";
import { ocrChildRetryAvailable } from "../../lifecycle/ocr-review-authority.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { aggregateMemberRetryAvailable } from "../run-retry.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";

export type EarlierSave = Readonly<{ sentence: string; run?: RunDecisionWire["earlierRun"] }>
  & (Readonly<{ state: "attempting" | "settled" | "unavailable" }> | Readonly<{ state: "waiting"; next?: string }> | Readonly<{ state: "ended"; next: string }>);

function earlierRunOf({ reader }: SaveReader, save: WriteIntentRecord, unreadable: boolean): RunRecord | "unavailable" | undefined {
  if (!("runId" in save)) return undefined;
  try {
    const source = reader.read(save.runId);
    if (source.state === "deleted" && save.status === "attempting") return "unavailable";
    return source.state === "present" ? source.run : undefined;
  } catch (error) {
    if (save.status !== "attempting" && !unreadable) throw error;
    return "unavailable";
  }
}

type SaveReader = Pick<NonNullable<RunDetailQueryDeps["canonical"]>, "database" | "reader">;

export function earlierSaveOf(canonical: SaveReader | undefined, failure: Pick<FailureRecord, "code" | "earlierWriteIntentId">): EarlierSave | undefined {
  const { earlierWriteIntentId } = failure;
  if (canonical === undefined || earlierWriteIntentId === undefined) return undefined;
  const sentence = operatorFailureSentence(failure.code);
  return canonical.database.withAuthorityReadSnapshot(() => {
    const save = canonical.database.authority.writeIntents.get(earlierWriteIntentId);
    const unreadable = failure.code === "EARLIER_HIRE_UNREADABLE";
    if (save === undefined) return { sentence, state: unreadable ? "unavailable" : "settled" };
    const earlier = earlierRunOf(canonical, save, unreadable);
    if (earlier === "unavailable") return { state: "unavailable",
      sentence: unreadable ? sentence : "Relay could not read the earlier run. Check again before retrying or filing by hand." };
    const run = earlier === undefined ? undefined
      : { runId: earlier.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(earlier.envelope.enqueuedAt))) };
    if (unreadable) return { sentence, state: "unavailable", run };
    if (failure.code === "EARLIER_SAVE_NOT_REVIEWED") return { sentence, state: "ended", run, next: manualFinish(save.taskId, true) };
    return saveStatus(save, earlier, { sentence, run });
  });
}

function saveStatus(save: WriteIntentRecord, earlier: RunRecord | undefined, context: Pick<EarlierSave, "sentence" | "run">): EarlierSave {
  const byHand = PARKED_WRITE_RECORDS[save.taskId]?.byHand;
  if (save.status === "retryable" && byHand !== undefined) return { ...context, state: "ended", next: manualFinish(save.taskId) };
  if (save.status !== "parked" && save.status !== "attempting") return { ...context, state: "settled" };
  if (earlier === undefined || earlier.lifecycle.state === "terminal") return { ...context, state: "ended", next: manualFinish(save.taskId) };
  if (save.status === "attempting") return { ...context, state: "attempting" };
  return byHand === undefined ? { ...context, state: "waiting" }
    : { ...context, state: "waiting", next: `${byHand} If they match, answer the earlier save.` };
}

export function otherUnresolvedSave(canonical: SaveReader | undefined, run: RunRecord): EarlierSave | undefined {
  if (canonical === undefined) return undefined;
  const check = checkEarlierSaves(canonical.database.authority, run);
  return check.state === "unresolved"
    ? earlierSaveOf(canonical, { code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), earlierWriteIntentId: check.save.writeIntentId }) : undefined;
}

export function earlierSaveBlocksRetry(earlier: EarlierSave | undefined): boolean {
  return earlier?.state === "unavailable" || earlier?.state === "ended" || earlier?.state === "attempting";
}

export function memberEarlierSave(canonical: SaveReader, { lifecycle }: RunRecord): EarlierSave | undefined {
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed" || lifecycle.failureId === undefined) return undefined;
  const failure = canonical.database.authority.failures.get(lifecycle.failureId);
  return failure === undefined ? undefined : earlierSaveOf(canonical, failure);
}

export function earlierSaveContext(earlier: EarlierSave, failure: Pick<FailureDetailWire, "retry" | "writeState">): string {
  const answer = failure.retry === undefined ? "Answer the save in that run." : "Answer the save in that run, then retry.";
  const next = earlier.state === "attempting" ? "Wait for that run to finish saving."
    : earlier.state === "ended" || earlier.state === "waiting" ? earlier.next ?? answer : undefined;
  const saved = failure.writeState === "committed" || failure.writeState === "verified" ? "Another change was already saved." : undefined;
  return [earlier.sentence, next, saved].filter(part => part !== undefined).join(" ");
}

export function failureRetry(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord): FailureDetailWire["retry"] {
  const canonical = deps.canonical;
  if (canonical === undefined || failure.writeState !== "not-attempted" || failure.code === "EARLIER_RUN_DELETED") return undefined;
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
