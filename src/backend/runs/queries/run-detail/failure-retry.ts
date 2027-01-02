import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import type { FailureDetailWire } from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import { UcpathCreateHire } from "../../../../models/systems/ucpath/create-hire.js";
import { OnboardingWritePlanSchema } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { ucpathHireKey } from "../../../../models/ui/ucpath-hire.js";
import { earlierContact, subjectMatches, UnreadableWrite } from "../../../storage/sqlite/subject-writes.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { cancelledSave, pendingCancelledAnswer } from "../../../storage/sqlite/cancelled-save.js";
import { checkEarlierSaves } from "../../../storage/sqlite/earlier-save.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { finishedEmergencyContactFilingAncestors } from "../../../storage/sqlite/emergency-contact-filing-retry.js";
import { manualFinish, PARKED_WRITE_RECORDS } from "../../decisions/decision-catalog.js";
import { ocrChildRetryAvailable } from "../../lifecycle/ocr-review-authority.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { aggregateMemberRetryAvailable } from "../run-retry.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";

export type EarlierSave = Readonly<{ sentence: string; instruction?: string; run?: RunDecisionWire["earlierRun"] }>
  & (Readonly<{ state: "attempting" | "settled" | "unavailable" }> | Readonly<{ state: "waiting"; next?: string }> | Readonly<{ state: "ended"; next: string }>);

type Canonical = NonNullable<RunDetailQueryDeps["canonical"]>;
type SaveReader = Pick<Canonical, "database" | "reader"> & Partial<Pick<Canonical, "descriptors">>;
type SaveFailure = Pick<FailureRecord, "code" | "earlierWriteIntentId"> & Partial<Pick<FailureRecord, "runId" | "taskId" | "attempt">>;
const unknownOwner: EarlierSave = { state: "unavailable", sentence: "Relay could not check the earlier run. Ask support to check the save." };

const severalSaves: EarlierSave = { state: "unavailable", sentence: "Several earlier saves may match, so check each one in UCPath first and confirm this hire is separate and still missing." };

function earlierRunOf({ reader }: SaveReader, runId: string | undefined): RunRecord | "deleted" | "unavailable" | undefined {
  if (runId === undefined) return undefined;
  try {
    const source = reader.read(runId);
    if (source.state === "deleted") return "deleted";
    return source.state === "present" ? source.run : undefined;
  } catch {
    return "unavailable";
  }
}

function link(earlier: ReturnType<typeof earlierRunOf>) {
  return typeof earlier !== "object" ? undefined
    : { runId: earlier.envelope.runId, day: LocalDateSchema.parse(searchPartitionDay(new Date(earlier.envelope.enqueuedAt))) };
}

function historyUnavailable(canonical: SaveReader, runId?: string): EarlierSave {
  const earlier = earlierRunOf(canonical, runId);
  return { state: "unavailable", sentence: operatorFailureSentence("EARLIER_HIRE_UNREADABLE"), run: link(earlier) };
}

function hireCandidates(canonical: SaveReader, run: RunRecord | undefined, attempt: number | undefined) {
  const repositories = canonical.database.authority;
  const records = repositories.writeIntents.listBySystem("ucpath", "recorded").filter(save => save.taskId === UcpathCreateHire.id);
  const plans = run === undefined ? [] : repositories.runCheckpoints.listByRunNodeAttempt({
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId, runId: run.envelope.runId, attempt: attempt ?? run.envelope.attempt, nodeId: "write-plan",
  }).map(row => OnboardingWritePlanSchema.parse(row.output.value).hire);
  if (plans.length === 0) return { complete: false, matches: records };
  const matches = records.filter(save => plans.some(commitInput => subjectMatches(repositories,
    { commitContract: UcpathCreateHire, commitInput, system: "ucpath", key: ucpathHireKey(commitInput) }, save)));
  return { complete: true, matches };
}

function prioritySave(canonical: SaveReader, candidates: Iterable<WriteIntentRecord>): EarlierSave | undefined {
  let blocked: EarlierSave | undefined;
  for (const save of candidates) {
    if (save.status === "committed" || save.status === "observed-present") continue;
    const shown = showSave(canonical, save);
    if (shown.state === "attempting") return shown;
    if (shown.state === "unavailable") blocked = shown;
  }
  return blocked;
}

function hireFailure(failure: SaveFailure) {
  return failure.taskId === UcpathCreateHire.id || failure.code === "EARLIER_HIRE_UNREADABLE" || failure.code === "EARLIER_SAVE_NOT_REVIEWED";
}

function showSave(canonical: SaveReader, save: WriteIntentRecord, failedRunId?: string): EarlierSave {
  if (save.status === "retryable" && save.runId === failedRunId) {
    const record = PARKED_WRITE_RECORDS[save.taskId]?.record ?? "record";
    return { state: "ended", sentence: `This run may already have saved the ${record}.`, next: manualFinish(save.taskId) };
  }
  const owner = earlierRunOf(canonical, ownerId(save));
  const uncertain = save.status === "attempting" || save.status === "parked" || save.status === "retryable" && save.taskId === UcpathCreateHire.id;
  if (owner === "unavailable" || owner === "deleted" && uncertain) return unknownOwner;
  if (save.taskId === UcpathCreateHire.id && (save.status === "committed" || save.status === "observed-present")) {
    return { sentence: operatorFailureSentence("EARLIER_SAVE_NOT_REVIEWED"), state: "ended", run: link(owner), next: manualFinish(save.taskId, true) };
  }
  return saveStatus(canonical, save, owner === "deleted" ? undefined : owner, { sentence: operatorFailureSentence("EARLIER_SAVE_UNRESOLVED"), run: link(owner) });
}

function linkedSaves(canonical: SaveReader, run: RunRecord | undefined) {
  if (run === undefined) return [];
  const check = checkEarlierSaves(canonical.database.authority, run);
  if (check.state === "chain-unavailable" || check.state === "source-deleted") throw new Error("Earlier save history is incomplete.");
  return check.state === "unresolved" ? check.saves : [];
}

function describeSaves(canonical: SaveReader, run: RunRecord | undefined, primary: WriteIntentRecord | undefined, failure?: SaveFailure): EarlierSave | undefined {
  const linked = linkedSaves(canonical, run);
  const selected = linked[0] ?? primary;
  if (selected === undefined && failure === undefined) return undefined;
  const known = primary === undefined ? linked : [...linked, primary];
  const hire = isHireComparison(known, failure);
  const { matches, complete } = hire ? hireCandidates(canonical, run, failure?.attempt) : { matches: [], complete: true };
  const saves = new Map([...matches, ...known].map(save => [save.writeIntentId, save]));
  const blocked = prioritySave(canonical, saves.values());
  if (blocked !== undefined) return blocked;
  if (failure?.code === "EARLIER_HIRE_UNREADABLE") return historyUnavailable(canonical, ownerId(primary));
  if (hire && (!complete || saves.size > 1)) return severalSaves;
  return selected === undefined ? unknownOwner : showSave(canonical, selected, failure?.runId);
}

function isHireComparison(known: readonly WriteIntentRecord[], failure?: SaveFailure) {
  return failure !== undefined && hireFailure(failure) || known.some(save => save.taskId === UcpathCreateHire.id);
}

function ownerId(save: WriteIntentRecord | undefined) {
  return save && "runId" in save ? save.runId : undefined;
}

function damagedHistory(canonical: SaveReader, failure: SaveFailure): EarlierSave {
  const { writeIntents } = canonical.database.authority;
  try {
    const attempts = writeIntents.listBySystem("ucpath", "unresolved").filter(save => save.taskId === UcpathCreateHire.id);
    const blocked = prioritySave(canonical, attempts);
    if (blocked !== undefined) return blocked;
    writeIntents.listBySystem("ucpath", "recorded");
  } catch (error) {
    if (error instanceof UnreadableWrite && error.intentId !== undefined && error.intentId === failure.earlierWriteIntentId) return historyUnavailable(canonical, error.runId);
  }
  return historyUnavailable(canonical);
}

const contactSupport = "Ask support to check the earlier contact save";

type AnswerRead = Pick<RunDetailQueryDeps, "canonical" | "cancelledAnswerAudit" | "clock">;

function contactAnswer({ database }: SaveReader, save: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>, deps: AnswerRead) {
  const repositories = database.authority;
  const owner = repositories.runs.get(save.runId);
  if (owner === undefined) return;
  const { lifecycle } = owner;
  if (save.status === "attempting" || save.recheck !== undefined) return lifecycle.state === "terminal" ? undefined : "wait";
  if (deps.canonical?.descriptors.resolve(owner.envelope.workflow) === undefined) return;
  if (lifecycle.state === "parked-write" && lifecycle.writeIntentId === save.writeIntentId && lifecycle.intentGeneration === save.generation) return "answer";
  const auditFor = deps.cancelledAnswerAudit;
  if (auditFor === undefined || cancelledSave(repositories, owner)?.intent.writeIntentId !== save.writeIntentId) return;
  const now = (deps.clock ?? systemClock).now().toISOString();
  return pendingCancelledAnswer({ repositories, auditFor }, owner, save, now) === undefined ? "answer" : "wait";
}

function contactDecision(canonical: SaveReader, save: WriteIntentRecord | undefined, shown: EarlierSave | undefined, deps: AnswerRead) {
  if (save?.taskId !== "ucpath/save-emergency-contact" || (save.status !== "attempting" && save.status !== "parked") || shown === undefined) return shown;
  const support = { state: "unavailable", sentence: contactSupport, run: shown.run } as const;
  if (shown.run === undefined || shown.state === "unavailable") return support;
  if (shown.run.runId !== save.runId) return shown;
  try {
    const target = earlierContact(canonical.database.authority, save);
    if (shown.state === "ended" && target === undefined) return support;
    if (target === undefined) return { ...shown, instruction: "Check the earlier record because Relay cannot tell whose save it was" };
    const answer = contactAnswer(canonical, save, deps);
    if (answer === undefined) return support;
    const instruction = answer === "wait" ? "Wait for the earlier contact save to finish" : "Answer the earlier contact save before trying again";
    return { ...shown, instruction };
  } catch {
    return support;
  }
}

export function earlierSaveOf(canonical: SaveReader | undefined, failure: SaveFailure, detail: AnswerRead | false = {}): EarlierSave | undefined {
  if (failure.code === "EARLIER_SAVE_UNREADABLE") return { state: "unavailable", sentence: operatorFailureSentence(failure.code) };
  if (canonical === undefined || (failure.earlierWriteIntentId === undefined && failure.code !== "EARLIER_HIRE_UNREADABLE")) return undefined;
  return canonical.database.withAuthorityReadSnapshot(() => {
    try {
      const { authority } = canonical.database;
      const primary = failure.earlierWriteIntentId === undefined ? undefined : authority.writeIntents.get(failure.earlierWriteIntentId);
      if (primary === undefined && failure.code !== "EARLIER_HIRE_UNREADABLE") return unknownOwner;
      const run = failure.runId === undefined ? undefined : authority.runs.get(failure.runId);
      const shown = describeSaves(canonical, run, primary, failure);
      return detail ? contactDecision(canonical, primary, shown, detail) : shown;
    } catch {
      return hireFailure(failure) ? damagedHistory(canonical, failure) : unknownOwner;
    }
  });
}

export function queueEarlierSave(canonical: SaveReader, failure: SaveFailure) {
  if (hireFailure(failure) || failure.code === "EARLIER_SAVE_UNREADABLE" || failure.earlierWriteIntentId === undefined) return { blocksRetry: true };
  try {
    const save = canonical.database.authority.writeIntents.get(failure.earlierWriteIntentId);
    if (save === undefined || save.taskId === UcpathCreateHire.id) return { blocksRetry: true };
    const earlier = showSave(canonical, save, failure.runId);
    return { runId: earlier.run?.runId, blocksRetry: earlierSaveBlocksRetry(earlier) };
  } catch {
    return { blocksRetry: true };
  }
}

function staysParked(canonical: SaveReader, save: Extract<WriteIntentRecord, { status: "retryable" }>) {
  const descriptor = canonical.descriptors?.resolve(save.workflowId);
  return descriptor !== undefined && descriptorRuntimeNodes(descriptor).some(step =>
    step.kind === "transaction" && step.onAbsence === "stay-parked" && step.commit.uses.id === save.taskId
    && save.bindingProof.afterPrepareSpanPath.endsWith(`/${step.id}/prepare`));
}

function saveStatus(canonical: SaveReader, save: WriteIntentRecord, earlier: RunRecord | undefined, context: Pick<EarlierSave, "sentence" | "run">): EarlierSave {
  const byHand = PARKED_WRITE_RECORDS[save.taskId]?.byHand;
  if (save.status === "retryable" && (byHand !== undefined || staysParked(canonical, save))) {
    return { ...context, state: "ended", next: manualFinish(save.taskId) };
  }
  if (save.status !== "parked" && save.status !== "attempting") return { ...context, state: "settled" };
  if (earlier === undefined || earlier.lifecycle.state === "terminal") return { ...context, state: "ended", next: manualFinish(save.taskId) };
  if (save.status === "attempting") return { ...context, state: "attempting" };
  return byHand === undefined ? { ...context, state: "waiting" }
    : { ...context, state: "waiting", next: `${byHand} If they match, answer the earlier save.` };
}

export function otherUnresolvedSave(canonical: SaveReader | undefined, run: RunRecord): EarlierSave | undefined {
  if (canonical === undefined) return undefined;
  try {
    return canonical.database.withAuthorityReadSnapshot(() => describeSaves(canonical, run, undefined));
  } catch {
    return unknownOwner;
  }
}

export function earlierSaveBlocksRetry(earlier: EarlierSave | undefined): boolean {
  return earlier?.state === "unavailable" || earlier?.state === "ended" || earlier?.state === "attempting";
}

export function memberEarlierSave(canonical: SaveReader, { lifecycle }: RunRecord): EarlierSave | undefined {
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed" || lifecycle.failureId === undefined) return undefined;
  const failure = canonical.database.authority.failures.get(lifecycle.failureId);
  return failure === undefined ? undefined : earlierSaveOf(canonical, failure, false);
}

export function earlierSaveContext(earlier: EarlierSave, failure: Pick<FailureDetailWire, "retry" | "writeState">): string {
  if (earlier.instruction !== undefined) return earlier.instruction;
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
