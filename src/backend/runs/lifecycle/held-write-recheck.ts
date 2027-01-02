import type { CheckAnswer } from "./held-check-prefix.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { continuationSnapshot } from "../../storage/sqlite/run-continuation.js";
import { checkClaimRelease, authenticatedPause, pendingPause, provedResume, provedStartupResume } from "./held-check-claim.js";
import { appliedLifecycleCommand, interruptEdit, sameContinuation, type Applied } from "./held-check-journal.js";
import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { checkEvidence, type ClaimPark } from "./held-check-replays.js";
import { authenticatedPark } from "./held-check-park.js";
import { confirmsSavedWrite } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import { holdsWriteAnswer, readWriteAudit, recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { authenticatedRunEdit, parkedCheckSnapshot } from "../commands/command-replay.js";
import { launchRefusal } from "../start/launch-modes.js";
import { journalRun } from "./run-lifecycle-outcome.js";
import type { RunRecordOperationPort, RunRecordServiceDependencies } from "./run-record-service.js";
type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
type RequestedIntent = ParkedIntent & Readonly<{ recheck: NonNullable<ParkedIntent["recheck"]> }>;
type ParkedLifecycle = Extract<RunRecord["lifecycle"], { state: "parked-write" }>;
type LaunchDependencies = Pick<RunRecordServiceDependencies, "resolveDescriptor" | "inquiryReceipt">;
type JournalRecord = RunRecordOperationPort["recordJournal"];
type TimelineEvent = ReturnType<AuthorityRepositories["timelineEvents"]["page"]>[number];
type HeldRecheckJournal = Pick<RunRecordOperationPort, "inspectJournal" | "transitionRun"> & Readonly<{
  recordJournal(repositories: Parameters<JournalRecord>[0], command: Parameters<JournalRecord>[1],
    result: Parameters<JournalRecord>[2], previousLifecycle: RunRecord["lifecycle"]): void;
}>;
type HeldRecheckRestore = Readonly<{ journal: HeldRecheckJournal; repositories: AuthorityRepositories; dependencies: LaunchDependencies; now: string }>;

const TIMELINE_PAGE = 1000;
export function launchHeld(run: RunRecord, { resolveDescriptor, inquiryReceipt }: LaunchDependencies): boolean {
  const { workflow, dryRun, parent } = run.envelope;
  const descriptor = resolveDescriptor?.(workflow);
  return descriptor === undefined || launchRefusal(descriptor, dryRun, { reader: inquiryReceipt, edgeId: parent?.edgeId,
    inputs: [run.input.parsed.value] }) !== undefined;
}

export function queuedWriteRecheck(repositories: AuthorityRepositories, run: RunRecord): boolean {
  return run.lifecycle.state === "queued" && run.envelope.startAt !== undefined
    && repositories.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "parked" || intent.status === "attempting")
    && !provedEnding(repositories, run);
}

function provedEnding(repositories: AuthorityRepositories, run: RunRecord) {
  const proof = readWriteAudit(() => recordedFailure(repositories, run));
  return proof.state === "read" && proof.value !== undefined;
}

export function queuedCheckControl(repositories: AuthorityRepositories, run: RunRecord, descriptor?: AnyWorkflowDescriptor): "ending" | "resume" | "held" {
  if (provedEnding(repositories, run)) return "ending";
  return run.pause !== undefined && heldRecheck(repositories, run, descriptor, true) !== undefined ? "resume" : "held";
}

function restingQueued(run: RunRecord, paused: boolean): boolean {
  return run.lifecycle.state === "queued" && run.lifecycle.notBefore === undefined
    && (run.lifecycle.requeuedFrom === undefined || run.lifecycle.requeuedFrom === "recovery") && run.cancelRequested !== true && run.claimGeneration > 0
    && (run.pause !== undefined) === paused;
}

function requestedIntent(repositories: AuthorityRepositories, run: RunRecord): RequestedIntent | undefined {
  const { runId, workflow, itemId, attempt, startAt } = run.envelope;
  const parked = repositories.writeIntents.listByRun(runId).filter(intent => intent.status === "parked");
  const intent = parked.length === 1 ? parked[0] : undefined;
  if (intent?.status !== "parked" || intent.recheck === undefined) return undefined;
  if (intent.runId !== runId || intent.runAttempt !== attempt || intent.workflowId !== workflow || intent.itemId !== itemId
    || intent.recheck.nodeId !== startAt) return undefined;
  if (repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length > 0) return undefined;
  return { ...intent, recheck: intent.recheck };
}

function continuationFenceMatches(
  command: Extract<ReturnType<AuthorityRepositories["lifecycleJournal"]["getCommand"]>, { kind: "run-lifecycle" }>,
  commandId: string, intent: RequestedIntent,
): boolean {
  return command.commandId === commandId && command.fence.kind === "version"
    && command.fence.expectedVersion === intent.recheck.expectedRunVersion;
}

function continuationRequest(repositories: AuthorityRepositories, intent: RequestedIntent) {
  const commandId = lifecycleCommandId("write-recheck", intent.recheck.commandId);
  const entry = appliedLifecycleCommand(repositories, commandId);
  if (entry === undefined || entry.command.operation !== "transition"
    || !continuationFenceMatches(entry.command, commandId, intent)) return undefined;
  const parsed = CanonicalWriteResolutionTransitionRequestSchema.safeParse(entry.command.request);
  return parsed.success && parsed.data.commandId === commandId ? { request: parsed.data, applied: entry.applied } : undefined;
}

function continuationBindsIntent(request: NonNullable<ReturnType<typeof continuationRequest>>["request"], intent: RequestedIntent): boolean {
  const resolution = request.writeResolution;
  return resolution.kind === "recheck" && resolution.commandId === intent.recheck.commandId
    && resolution.writeIntentId === intent.writeIntentId && resolution.generation === intent.generation
    && resolution.writeAttemptId === intent.currentAttemptId && resolution.bindingProofDigest === intent.bindingProofDigest
    && request.startAt === intent.recheck.nodeId && request.expectedVersion === intent.recheck.expectedRunVersion;
}
type History = { timeline: readonly TimelineEvent[]; proved: Set<string>; pause: ReturnType<typeof interruptEdit> };
type Check = { intent: RequestedIntent; queued: Applied & { generation: number; attemptedAt: number; verify(history: History): boolean } };
type CheckEnd = { descriptor: AnyWorkflowDescriptor | undefined; generation: number; recovery?: boolean; parked?: ClaimPark;
  version: number; continuation: Applied["continuation"]; pause: RunRecord["pause"] };

function continuationQueuedRun(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, end: CheckEnd): Check["queued"] | undefined {
  const continuation = continuationRequest(repositories, intent);
  if (continuation === undefined || !continuationBindsIntent(continuation.request, intent)) return undefined;
  const proof = readWriteAudit(() => authenticateStoredParkedWriteRecheck(repositories, intent, intent.recheck));
  if (proof.state !== "read" || proof.value.command.type === "fail-read-back" || proof.value.audit.cancelledSave !== undefined) return undefined;
  const { request, applied } = continuation;
  const absent = proof.value.command.type === "resolve-write-absent";
  const answer = { absent, startupResume: absent || confirmsSavedWrite(proof.value.command), writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation, fencedAt: intent.fencedAt, requestedAt: intent.recheck.requestedAt };
  if (request.runId !== run.envelope.runId || applied.runId !== run.envelope.runId
    || applied.appliedVersion !== request.expectedVersion + 1 || applied.appliedVersion > end.version || applied.terminal !== undefined) return undefined;
  const generation = repositories.lifecycleJournal.claimVersions(request.runId).filter(version => version < applied.appliedVersion).length;
  return { ...applied, generation, attemptedAt: Date.parse(proof.value.attempt.recordedAt),
    verify: history => authenticatedEdits(repositories, run, applied, { ...end, history, answer: { ...answer, proved: history.proved, timeline: history.timeline } }) === generation };
}
function matchesPause(run: CheckEnd, { pause, outstanding }: Edits) {
  if (pause === undefined) return run.pause === undefined;
  if (run.pause?.state === "requested" && pause !== outstanding) return false;
  return run.pause?.commandId === pause.request.commandId && run.pause.origin === (pause.request.origin ?? "operator");
}

type Edits = { pause: ReturnType<typeof interruptEdit>; outstanding: History["pause"]; continuation: Applied["continuation"]; count: number; generation?: number; startupResume: boolean };

function interruptRevision(repositories: AuthorityRepositories, run: RunRecord, version: number, edits: Edits) {
  const { runId } = run.envelope, { pause, outstanding, continuation } = edits;
  if (!pause) {
    const edit = interruptEdit(repositories, runId, version, "pause");
    if (!edit || !sameContinuation(edit.applied.continuation, continuation) || !authenticatedPause(repositories, run, undefined, edit)) return false;
    edits.pause = edit;
    return true;
  }
  const resumed = interruptEdit(repositories, runId, version, "resume");
  const edit = resumed ?? (pause === outstanding ? interruptEdit(repositories, runId, version, "pause") : undefined);
  const startup = resumed !== undefined && edits.startupResume && provedStartupResume(pause, resumed);
  if (!edit || !startup && !provedResume(repositories, run, pause, edit)) return false;
  const generation = repositories.lifecycleJournal.claimVersions(runId).filter(claim => claim < version).length;
  const before = { ...run, version: edit.request.expectedVersion, envelope: { ...run.envelope, continuation } };
  if (!sameContinuation(edit.applied.continuation, resumed ? continuationSnapshot(repositories, before, generation) : continuation)) return false;
  edits.continuation = edit.applied.continuation;
  edits.pause = undefined;
  return true;
}
function originalGeneration(end: CheckEnd, edits: Edits) {
  const original = end.generation - edits.count;
  if (original < 1 || edits.generation !== undefined && edits.generation !== original + 1) return undefined;
  if (end.recovery !== undefined && end.recovery !== (edits.count > 0)) return undefined;
  return sameContinuation(edits.continuation, end.continuation) && (end.parked !== undefined || matchesPause(end, edits)) ? original : undefined;
}

function authenticatedEdits(repositories: AuthorityRepositories, run: RunRecord, queued: Applied,
  end: CheckEnd & { answer: CheckAnswer & { startupResume: boolean }; history: History }): number | undefined {
  const { runId } = run.envelope;
  const edits: Edits = { continuation: queued.continuation, count: 0, pause: end.history.pause, outstanding: end.history.pause, startupResume: end.answer.startupResume };
  let parked = false;
  for (let version: number = queued.appliedVersion + 1; version <= end.version; version++) {
    const owner = repositories.lifecycleJournal.findRunRevision(runId, version, edits.pause !== undefined);
    if (owner === undefined) return undefined;
    if (owner.operation === "claim-next" && !edits.pause) {
      const released = checkClaimRelease(repositories, run, owner, { version, descriptor: end.descriptor, answer: end.answer,
        continuation: edits.continuation, through: end.version, parked: end.parked });
      if (!released || edits.generation !== undefined && released.generation !== edits.generation + edits.count) return undefined;
      edits.generation ??= released.generation;
      edits.count++;
      parked = released.parked;
      edits.pause = released.pause;
      version = released.version;
    } else if (owner.operation === "transition") {
      if (!authenticatedRename(repositories, runId, version, edits.continuation) && !authenticatedBump(repositories, run, version, edits.continuation)) return undefined;
    } else if (!interruptRevision(repositories, run, version, edits)) return undefined;
  }
  end.history.pause = edits.pause;
  return parked === (end.parked !== undefined) ? originalGeneration(end, edits) : undefined;
}

function authenticatedBump(repositories: AuthorityRepositories, run: RunRecord, version: number, continuation: Applied["continuation"]): boolean {
  const { runId, priority } = run.envelope;
  return priority === "interactive" && repositories.commands.listRunBumpCommands(runId).filter(source => {
    if (!authenticatedRunEdit(repositories, source, runId, version) || source.type !== "bump") return false;
    const commandId = lifecycleCommandId("operator-bump", source.commandId);
    const request = { commandId, runId, expectedVersion: version - 1, priority };
    const applied = authenticatedVersionTransition(repositories, request);
    return applied !== undefined && sameContinuation(applied.continuation, continuation);
  }).length === 1;
}

function parksIntent(event: TimelineEvent, run: RunRecord, intent: RequestedIntent): boolean {
  const { payload } = event;
  if (event.source.kind !== "native" || payload.kind !== "write-parked") return false;
  const { runId, attempt, traceId, workflow } = run.envelope;
  return payload.writeIntentId === intent.writeIntentId && payload.generation === intent.generation && payload.runId === runId
    && payload.attempt === attempt && payload.traceId === traceId && payload.workflow === workflow
    && payload.nodeId === intent.recheck.nodeId
    && intent.bindingProof.afterPrepareSpanPath === `${traceId}/${payload.nodeId}/prepare`;
}

function parkedLifecycle(intent: RequestedIntent, parkedAt: TimelineEvent["occurredAt"]): ParkedLifecycle {
  return { state: "parked-write", writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
    parkedAt, code: intent.parkedCode, message: intent.message };
}

function authenticatedVersionTransition(repositories: AuthorityRepositories, request: { commandId: string; runId: string; expectedVersion: number }): Applied | undefined {
  const { commandId, runId, expectedVersion } = request;
  const entry = appliedLifecycleCommand(repositories, commandId);
  return entry !== undefined && entry.command.operation === "transition" && entry.command.fence.kind === "version"
    && entry.command.fence.expectedVersion === expectedVersion && entry.applied.runId === runId
    && entry.applied.appliedVersion === expectedVersion + 1 && entry.applied.terminal === undefined
    && canonicalJsonStringify(entry.command.request) === canonicalJsonStringify(request) ? entry.applied : undefined;
}

function authenticatedPriorRestore(repositories: AuthorityRepositories, runId: string, lifecycle: ParkedLifecycle, version: number) {
  const expectedVersion = version - 1;
  const commandId = lifecycleCommandId("held-write-recheck", { runId, version: expectedVersion });
  const request = { commandId, runId, expectedVersion, lifecycle };
  return authenticatedVersionTransition(repositories, request);
}

function authenticatedRename(repositories: AuthorityRepositories, runId: string, version: number, continuation: Applied["continuation"]): boolean {
  const expectedVersion = version - 1;
  return repositories.commands.listRunRenames(runId, expectedVersion).filter(source => {
    if (!authenticatedRunEdit(repositories, source, runId, version) || source.type !== "rename") return false;
    const commandId = lifecycleCommandId("operator-rename", source.commandId);
    const request = { commandId, runId, expectedVersion, displayName: source.payload.displayName.trim() || null };
    const applied = authenticatedVersionTransition(repositories, request);
    return applied !== undefined && sameContinuation(applied.continuation, continuation);
  }).length === 1;
}

function checkHistory(repositories: AuthorityRepositories, intent: RequestedIntent) {
  const history: RequestedIntent[] = [];
  for (const source of repositories.commands.listRunWriteAnswers(intent.runId)) {
    const snapshot = parkedCheckSnapshot(repositories, source);
    if (snapshot?.writeIntentId === intent.writeIntentId && snapshot.currentAttemptId === intent.currentAttemptId
      && snapshot.recheck.expectedRunVersion < intent.recheck.expectedRunVersion) {
      history.push(snapshot);
    }
  }
  return history.sort((left, right) => left.recheck.expectedRunVersion - right.recheck.expectedRunVersion);
}

function priorCheck(current: RequestedIntent, history: RequestedIntent[], renewed: boolean) {
  if (renewed && current.authorityReason.code === "interrupted-write") return undefined;
  const prior = history.pop();
  if (prior === undefined || prior.recheck.expectedRunVersion === history.at(-1)?.recheck.expectedRunVersion
    || prior.recheck.nodeId !== current.recheck.nodeId || prior.version + 2 !== current.version
    || Date.parse(prior.recheck.requestedAt) > Date.parse(current.recheck.requestedAt)) return undefined;
  const park = renewed ? { parkedCode: current.parkedCode, message: current.message, authorityReason: current.authorityReason } : {};
  const next = { ...prior, ...park, version: current.version, updatedAt: current.updatedAt, recheck: current.recheck };
  return canonicalJsonStringify(next) === canonicalJsonStringify(current) ? prior : undefined;
}

function originalPark(repositories: AuthorityRepositories, intent: RequestedIntent, event: TimelineEvent) {
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  const listed = repositories.writeAttempts.listByIntent(intent.writeIntentId);
  const latest = listed.at(-1);
  if (!attempt || !latest || canonicalJsonStringify(latest) !== canonicalJsonStringify(attempt)
    || listed.slice(0, -1).some(row => row.generation >= intent.generation || row.writeAttemptId === intent.currentAttemptId)) return false;
  const outcome = attempt.outcome;
  return outcome.state === "parked" && attempt.recordedAt === event.occurredAt
    && outcome.code === intent.parkedCode && outcome.message === intent.message
    && canonicalJsonStringify(outcome.authorityReason) === canonicalJsonStringify(intent.authorityReason);
}

function parkBeforeAnswer(event: TimelineEvent, intent: RequestedIntent) {
  const requested = Date.parse(intent.recheck.requestedAt);
  return Date.parse(event.recordedAt) <= requested && Date.parse(event.occurredAt) <= requested;
}

function verifyOriginal(repositories: AuthorityRepositories, { intent, event, chain, pause, timeline }: { timeline: readonly TimelineEvent[]; intent: RequestedIntent; event: TimelineEvent;
  chain: Check["queued"][]; pause: History["pause"] }) {
  const history: History = { proved: new Set(), pause, timeline };
  return originalPark(repositories, intent, event) && chain.reverse().every(entry => entry.verify(history));
}

function parkedEdit(repositories: AuthorityRepositories, runId: string, version: number,
  { lifecycle, continuation }: { lifecycle: ParkedLifecycle; continuation: Applied["continuation"] }) {
  const restored = authenticatedPriorRestore(repositories, runId, lifecycle, version);
  if (restored) return sameContinuation(restored.continuation, continuation) ? "restored" : undefined;
  return authenticatedRename(repositories, runId, version, continuation) ? "renamed" : undefined;
}

function priorClaim(park: ReturnType<typeof authenticatedPark>) {
  return park && park !== "queued" ? park : undefined;
}

function authenticatedLatestPark(repositories: AuthorityRepositories, run: RunRecord,
  check: Check, { parks, timeline, descriptor }: { timeline: TimelineEvent[]; parks: TimelineEvent[]; descriptor: AnyWorkflowDescriptor | undefined }): boolean {
  let { intent, queued } = check;
  const chain = [queued];
  const history = checkHistory(repositories, intent);
  for (let version: number = intent.recheck.expectedRunVersion; version > 1;) {
    const event = parks.at(-1);
    if (!event || !parkBeforeAnswer(event, intent)) return false;
    const lifecycle = parkedLifecycle(intent, event.occurredAt);
    const renewed = authenticatedPark(repositories, run, { event, lifecycle, check: { intent, queued } }, version);
    if (renewed && parks.length === 1) {
      return !history.length && verifyOriginal(repositories, { intent, event, chain, timeline, pause: pendingPause(repositories, run, queued.generation, version) });
    }
    if (!renewed) {
      const edit = parkedEdit(repositories, run.envelope.runId, version, { lifecycle, continuation: queued.continuation });
      if (!edit) return false;
      if (edit === "renamed") {
        version--;
        continue;
      }
    }
    const prior = priorCheck(intent, history, Boolean(renewed));
    if (!prior) return false;
    if (renewed) parks.pop();
    const parked = priorClaim(renewed);
    const applied = continuationQueuedRun(repositories, run, prior, { descriptor, generation: queued.generation, parked,
      version: parked ? version : version - 1, continuation: queued.continuation, pause: undefined });
    if (!applied) return false;
    chain.push(applied);
    intent = prior;
    queued = applied;
    version = prior.recheck.expectedRunVersion;
  }
  return false;
}

function nativeParks(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, attemptedAt: number) {
  const requestedAt = Date.parse(intent.recheck.requestedAt);
  const parks: TimelineEvent[] = [];
  const timeline: TimelineEvent[] = [];
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: run.envelope.runId, after, limit: TIMELINE_PAGE });
    for (const event of page) {
      const { payload } = event;
      if (payload.kind === "checkpoint-recorded" || payload.kind === "checkpoint-replayed" || payload.kind === "write-parked") timeline.push(event);
      if (payload.kind !== "write-parked" || payload.writeIntentId !== intent.writeIntentId || payload.generation !== intent.generation) continue;
      const occurredAt = Date.parse(event.occurredAt);
      if (!parksIntent(event, run, intent)
        || occurredAt < attemptedAt || occurredAt > requestedAt || Date.parse(event.recordedAt) > requestedAt) return undefined;
      parks.push(event);
    }
    const last = page.at(-1);
    if (last === undefined || page.length < TIMELINE_PAGE) break;
    after = last.cursor;
  }
  return { parks, timeline };
}

function heldRecheck(source: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, paused = false) {
  if (!restingQueued(run, paused) || run.envelope.dryRun || run.envelope.startAt === undefined) return undefined;
  const repositories = checkEvidence(source, run.envelope.runId);
  const intent = requestedIntent(repositories, run);
  if (intent === undefined || holdsWriteAnswer(source, run)) return undefined;
  const queued = continuationQueuedRun(repositories, run, intent, { descriptor, version: run.version, continuation: run.envelope.continuation, generation: run.claimGeneration,
    recovery: run.lifecycle.state === "queued" && run.lifecycle.requeuedFrom === "recovery", pause: run.pause });
  if (queued === undefined) return undefined;
  const evidence = nativeParks(repositories, run, intent, queued.attemptedAt);
  const event = evidence?.parks.at(-1);
  if (!evidence || !event || !authenticatedLatestPark(repositories, run, { intent, queued }, { ...evidence, descriptor })) return undefined;
  return { intent, parkedAt: event.occurredAt };
}

export function hasHeldWriteRecheckEvidence(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined): boolean {
  return heldRecheck(repositories, run, descriptor) !== undefined;
}

function restoreProvedRecheck({ journal, repositories, now }: HeldRecheckRestore, run: RunRecord, held: NonNullable<ReturnType<typeof heldRecheck>>): boolean {
  const { intent, parkedAt } = held;
  const { runId } = run.envelope;
  const lifecycle = parkedLifecycle(intent, parkedAt);
  const request = { commandId: lifecycleCommandId("held-write-recheck", { runId, version: run.version }),
    runId, expectedVersion: run.version, lifecycle };
  const entry = journal.inspectJournal(repositories, "transition", request, { kind: "version", expectedVersion: run.version });
  if (entry.state !== "new") throw new Error("held-write-recheck-journal-divergent");
  const released = repositories.writeIntents.parkRecheck({ writeIntentId: intent.writeIntentId, generation: intent.generation,
    expectedVersion: intent.version, commandId: intent.recheck.commandId, code: intent.parkedCode, message: intent.message,
    authorityReason: intent.authorityReason, now });
  if (released.status !== "parked" || released.recheck !== undefined) throw new Error("held-write-recheck-park-required");
  const restored = journal.transitionRun(repositories, { runId, expectedVersion: run.version, lifecycle, now });
  if (restored.state !== "applied") throw new Error("held-write-recheck-run-conflict");
  journal.recordJournal(repositories, entry.command, journalRun(restored.run), lifecycle);
  return true;
}

export function restoreHeldWriteRecheck(input: HeldRecheckRestore, run: RunRecord): boolean {
  if (!launchHeld(run, input.dependencies)) return false;
  const held = heldRecheck(input.repositories, run, input.dependencies.resolveDescriptor?.(run.envelope.workflow));
  if (held === undefined) throw new Error("held-write-recheck-selection-unproved");
  return restoreProvedRecheck(input, run, held);
}

export function restoreColdPreflightRechecks(input: HeldRecheckRestore, candidates: readonly RunRecord[], homeWorkflow: string): boolean {
  if (input.repositories.runs.admission().state !== "open") return false;
  let restored = false;
  for (const candidate of candidates) {
    const run = input.repositories.runs.get(candidate.envelope.runId);
    if (run?.version !== candidate.version || run.claimGeneration !== candidate.claimGeneration || recordedFailure(input.repositories, run) !== undefined) continue;
    const held = heldRecheck(input.repositories, run, input.dependencies.resolveDescriptor?.(run.envelope.workflow));
    if (held !== undefined && authenticateDescendantHome(input.repositories, run, homeWorkflow)
      && input.repositories.dependencies.readiness(run.envelope.runId, "join").state === "ready") restored = restoreProvedRecheck(input, run, held);
  }
  return restored;
}
