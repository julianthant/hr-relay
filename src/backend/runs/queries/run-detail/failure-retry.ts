import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import type { FailureDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { ErrorCodeSchema, LocalDateSchema } from "../../../../rules/identity/ids.js";
import { UcpathCreateHire } from "../../../../models/systems/ucpath/create-hire.js";
import { OnboardingWritePlanSchema } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { ucpathHireKey } from "../../../../models/ui/ucpath-hire.js";
import { subjectMatches, UnreadableWrite } from "../../../storage/sqlite/subject-writes.js";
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

type SaveReader = Pick<NonNullable<RunDetailQueryDeps["canonical"]>, "database" | "reader">;
type SaveFailure = Pick<FailureRecord, "code" | "earlierWriteIntentId"> & Partial<Pick<FailureRecord, "runId" | "taskId" | "attempt">>;
const unknownOwner: EarlierSave = { state: "unavailable", sentence: "Relay could not check the earlier run. Wait until you know the other save has ended." };

function earlierRunOf({ reader }: SaveReader, runId: string | undefined): RunRecord | "unavailable" | undefined {
  if (runId === undefined) return undefined;
  try {
    const source = reader.read(runId);
    if (source.state === "deleted") return "unavailable";
    return source.state === "present" ? source.run : undefined;
  } catch {
    return "unavailable";
  }
}

function link(earlier: RunRecord | undefined) {
  return earlier === undefined ? undefined
    : { runId: earlier.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(earlier.envelope.enqueuedAt))) };
}

function historyUnavailable(canonical: SaveReader, runId?: string): EarlierSave {
  const earlier = earlierRunOf(canonical, runId);
  return { state: "unavailable", sentence: operatorFailureSentence("EARLIER_HIRE_UNREADABLE"), run: earlier === "unavailable" ? undefined : link(earlier) };
}

function hireCandidates(canonical: SaveReader, run: RunRecord | undefined, attempt: number | undefined) {
  const repositories = canonical.database.authority;
  const records = repositories.writeIntents.listBySystem("ucpath", "recorded").filter(save => save.taskId === UcpathCreateHire.id);
  const plans = run === undefined ? [] : repositories.runCheckpoints.listByRunNodeAttempt({
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId, runId: run.envelope.runId, attempt: attempt ?? run.envelope.attempt, nodeId: "write-plan",
  }).map(row => OnboardingWritePlanSchema.parse(row.output.value).hire);
  if (plans.length === 0) return records.filter(save => save.status === "attempting");
  return records.filter(save => plans.some(commitInput => subjectMatches(repositories,
    { commitContract: UcpathCreateHire, commitInput, system: "ucpath", key: ucpathHireKey(commitInput) }, save)));
}

function checkOwners(canonical: SaveReader, candidates: readonly WriteIntentRecord[]): EarlierSave | undefined {
  let blocked: EarlierSave | undefined;
  for (const save of candidates) {
    if (save.status !== "attempting" && save.status !== "parked" && save.status !== "retryable") continue;
    const earlier = earlierRunOf(canonical, save.runId);
    if (earlier === "unavailable") blocked ??= unknownOwner;
    else if (save.status === "attempting" && earlier !== undefined && earlier.lifecycle.state !== "terminal") {
      return { state: "attempting", sentence: operatorFailureSentence("EARLIER_SAVE_UNRESOLVED"), run: link(earlier) };
    }
  }
  return blocked;
}

function candidateSaves(canonical: SaveReader, failure: SaveFailure, primary: WriteIntentRecord | undefined) {
  const { authority } = canonical.database;
  const run = failure.runId === undefined ? undefined : authority.runs.get(failure.runId);
  const check = run === undefined ? undefined : checkEarlierSaves(authority, run);
  if (check?.state === "chain-unavailable" || check?.state === "source-deleted") throw new Error("Earlier save history is incomplete.");
  const linked = check?.state === "unresolved" ? check.saves : [];
  const hire = failure.taskId === UcpathCreateHire.id || primary?.taskId === UcpathCreateHire.id || failure.code === "EARLIER_HIRE_UNREADABLE";
  const matches = hire ? hireCandidates(canonical, run, failure.attempt) : [];
  return [...linked, ...matches, ...(primary === undefined ? [] : [primary])];
}

function showSave(canonical: SaveReader, save: WriteIntentRecord): EarlierSave {
  const owner = earlierRunOf(canonical, "runId" in save ? save.runId : undefined);
  if (owner === "unavailable") return unknownOwner;
  if (save.taskId === UcpathCreateHire.id && (save.status === "committed" || save.status === "observed-present")) {
    return { sentence: operatorFailureSentence("EARLIER_SAVE_NOT_REVIEWED"), state: "ended", run: link(owner), next: manualFinish(save.taskId, true) };
  }
  return saveStatus(save, owner, { sentence: operatorFailureSentence("EARLIER_SAVE_UNRESOLVED"), run: link(owner) });
}

function earlierSaveInSnapshot(canonical: SaveReader, failure: SaveFailure): EarlierSave {
  const { writeIntents } = canonical.database.authority;
  const primary = failure.earlierWriteIntentId === undefined ? undefined : writeIntents.get(failure.earlierWriteIntentId);
  const candidates = candidateSaves(canonical, failure, primary);
  const blocked = checkOwners(canonical, candidates);
  if (blocked !== undefined) return blocked;
  if (failure.code === "EARLIER_HIRE_UNREADABLE") return historyUnavailable(canonical, primary && "runId" in primary ? primary.runId : undefined);
  const save = candidates.find(other => other.status === "parked" || other.status === "retryable" || other.status === "attempting")
    ?? candidates.find(other => other.taskId === UcpathCreateHire.id) ?? primary;
  return save === undefined ? unknownOwner : showSave(canonical, save);
}

function damagedHistory(canonical: SaveReader, failure: SaveFailure): EarlierSave {
  const { writeIntents } = canonical.database.authority;
  try {
    const attempts = writeIntents.listBySystem("ucpath", "unresolved").filter(save => save.taskId === UcpathCreateHire.id);
    const blocked = checkOwners(canonical, attempts);
    if (blocked !== undefined) return blocked;
    writeIntents.listBySystem("ucpath", "recorded");
  } catch (error) {
    if (error instanceof UnreadableWrite && error.intentId !== undefined && error.intentId === failure.earlierWriteIntentId) return historyUnavailable(canonical, error.runId);
  }
  return historyUnavailable(canonical);
}

export function earlierSaveOf(canonical: SaveReader | undefined, failure: SaveFailure): EarlierSave | undefined {
  if (canonical === undefined || (failure.earlierWriteIntentId === undefined && failure.code !== "EARLIER_HIRE_UNREADABLE")) return undefined;
  return canonical.database.withAuthorityReadSnapshot(() => {
    try {
      return earlierSaveInSnapshot(canonical, failure);
    } catch {
      return failure.code === "EARLIER_HIRE_UNREADABLE" || failure.taskId === UcpathCreateHire.id ? damagedHistory(canonical, failure) : unknownOwner;
    }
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
    ? earlierSaveOf(canonical, { code: ErrorCodeSchema.parse("EARLIER_SAVE_UNRESOLVED"), earlierWriteIntentId: check.save.writeIntentId, runId: run.envelope.runId }) : undefined;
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
