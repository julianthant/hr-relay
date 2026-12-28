import type { CheckAnswer } from "./held-check-prefix.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { continuationSnapshot } from "../../storage/sqlite/run-continuation.js";
import { appliedLifecycleCommand, claimedPause, interruptEdit, operatorPause, provedResume, parkClaimWorker, sameContinuation, type Applied, type ParkCommand } from "./held-check-claim.js";
import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveWriteAuthorityReason } from "../../../rules/write-safety/write-authority-reason.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import { readWriteAudit, recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalRequeueRequestSchema, CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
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
  return run.pause?.state === "paused" && heldRecheck(repositories, run, descriptor, true) !== undefined ? "resume" : "held";
}

function restingQueued(run: RunRecord, paused: boolean): boolean {
  return run.lifecycle.state === "queued" && run.lifecycle.notBefore === undefined
    && (run.lifecycle.requeuedFrom === undefined || run.lifecycle.requeuedFrom === "recovery") && run.cancelRequested !== true && run.claimGeneration > 0
    && (paused ? run.pause?.state === "paused" : run.pause === undefined);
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
type Check = { intent: RequestedIntent; queued: Applied & { generation: number; attemptedAt: number } };
type CheckEnd = { descriptor: AnyWorkflowDescriptor | undefined; generation: number; recovery?: boolean;
  version: number; continuation: Applied["continuation"]; pause: RunRecord["pause"] };

function continuationQueuedRun(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, end: CheckEnd): Check["queued"] | undefined {
  const continuation = continuationRequest(repositories, intent);
  if (continuation === undefined || !continuationBindsIntent(continuation.request, intent)) return undefined;
  const proof = readWriteAudit(() => authenticateStoredParkedWriteRecheck(repositories, intent, intent.recheck));
  if (proof.state !== "read" || proof.value.command.type === "fail-read-back" || proof.value.audit.cancelledSave !== undefined) return undefined;
  const { request, applied } = continuation;
  const answer = { proved: new Set<string>(), absent: proof.value.command.type === "resolve-write-absent", writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation, fencedAt: intent.fencedAt, requestedAt: intent.recheck.requestedAt };
  return request.runId === run.envelope.runId && applied.runId === run.envelope.runId
    && applied.appliedVersion === request.expectedVersion + 1 && applied.appliedVersion <= end.version
    && applied.terminal === undefined ? authenticatedEdits(repositories, run, applied, { ...end, answer, attemptedAt: Date.parse(proof.value.attempt.recordedAt) }) : undefined;
}

function matchesPause(run: CheckEnd, pause: ReturnType<typeof interruptEdit>) {
  if (pause === undefined) return run.pause === undefined;
  return run.pause?.commandId === pause.request.commandId && run.pause.origin === (pause.request.origin ?? "operator");
}

type Edits = { pause: ReturnType<typeof interruptEdit>; continuation: Applied["continuation"]; count: number; generation?: number };

function interruptRevision(repositories: AuthorityRepositories, run: RunRecord, version: number, edits: Edits) {
  const { runId } = run.envelope;
  const edit = interruptEdit(repositories, runId, version, edits.pause ? "resume" : "pause");
  if (!edit) return false;
  if (edits.pause) {
    if (!provedResume(repositories, run, edits.pause, edit)) return false;
    const generation = repositories.lifecycleJournal.claimVersions(runId).filter(claim => claim < version).length;
    const before = { ...run, version: edit.request.expectedVersion, envelope: { ...run.envelope, continuation: edits.continuation } };
    if (!sameContinuation(edit.applied.continuation, continuationSnapshot(repositories, before, generation))) return false;
    edits.continuation = edit.applied.continuation;
    edits.pause = undefined;
  } else {
    if (!sameContinuation(edit.applied.continuation, edits.continuation)) return false;
    if ((edit.request.origin ?? "operator") === "operator" && !operatorPause(repositories, run, undefined, edit)) return false;
    edits.pause = edit;
  }
  return true;
}

function originalGeneration(end: CheckEnd, edits: Edits) {
  const original = end.generation - edits.count;
  if (original < 1 || edits.generation !== undefined && edits.generation !== original + 1) return undefined;
  if (end.recovery !== undefined && end.recovery !== (edits.count > 0)) return undefined;
  return sameContinuation(edits.continuation, end.continuation) && matchesPause(end, edits.pause) ? original : undefined;
}

function authenticatedEdits(repositories: AuthorityRepositories, run: RunRecord, queued: Applied,
  end: CheckEnd & { answer: CheckAnswer; attemptedAt: number }): Check["queued"] | undefined {
  const { runId } = run.envelope;
  const edits: Edits = { continuation: queued.continuation, count: 0, pause: undefined };
  for (let version: number = queued.appliedVersion + 1; version <= end.version; version++) {
    const owner = repositories.lifecycleJournal.findRunRevision(runId, version, edits.pause !== undefined);
    if (owner === undefined) return undefined;
    if (owner.operation === "claim-next" && !edits.pause) {
      const released = claimedPause(repositories, run, owner, { version, descriptor: end.descriptor, answer: end.answer, continuation: edits.continuation, through: end.version });
      if (!released || edits.generation !== undefined && released.generation !== edits.generation + edits.count) return undefined;
      edits.generation ??= released.generation;
      edits.count++;
      edits.pause = released.pause;
      version = released.version;
    } else if (owner.operation === "transition") {
      if (!authenticatedRename(repositories, runId, version, edits.continuation) && !authenticatedBump(repositories, run, version, edits.continuation)) return undefined;
    } else if (!interruptRevision(repositories, run, version, edits)) return undefined;
  }
  const generation = originalGeneration(end, edits);
  return generation === undefined ? undefined : { ...queued, generation, attemptedAt: end.attemptedAt };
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

type ParkOwner = { workerId: string; envelope: RunRecord["envelope"]; claimGeneration: number };

function workerPark(command: ParkCommand, run: ParkOwner, lifecycle: ParkedLifecycle, expectedVersion: number): boolean {
  const { commandId, fence } = command;
  if (fence.kind !== "claim" || fence.workerId !== run.workerId || fence.claimGeneration !== Number(run.claimGeneration)) return false;
  const runId = run.envelope.runId, identity = { runId, generation: run.claimGeneration, version: expectedVersion };
  const sequencer = commandId === lifecycleCommandId("sequencer-transition", identity);
  if (!sequencer && commandId !== lifecycleCommandId("executor-transition", identity)) return false;
  const claim = { workerId: fence.workerId, claimGeneration: fence.claimGeneration };
  const request = { commandId, runId, claim, lifecycle, ...(sequencer ? { expectedVersion } : {}) };
  return canonicalJsonStringify(command.request) === canonicalJsonStringify(request);
}

function recoveryReason(intent: RequestedIntent, detail: string): boolean {
  const reason = deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", detail);
  return intent.parkedCode === "unknown" && canonicalJsonStringify(intent.authorityReason) === canonicalJsonStringify(reason);
}

function recoveryPark(command: ParkCommand, run: ParkOwner, intent: RequestedIntent, lifecycle: ParkedLifecycle): boolean {
  const { commandId, fence, operation } = command;
  const { runId } = run.envelope;
  if (operation === "transition" && fence.kind === "version") {
    const { expectedVersion } = fence;
    return commandId === lifecycleCommandId("recover-stopped-write", { runId, version: expectedVersion })
      && recoveryReason(intent, "recheck-blocked-by-earlier-stop")
      && canonicalJsonStringify(command.request) === canonicalJsonStringify({ commandId, runId, expectedVersion, lifecycle });
  }
  if (operation === "recover-crash" && fence.kind === "terminal") {
    const claim = { workerId: fence.workerId, claimGeneration: fence.claimGeneration };
    const request = { commandId, runId, expectedVersion: fence.expectedVersion, claim, now: lifecycle.parkedAt };
    return fence.workerId === run.workerId && fence.claimGeneration === Number(run.claimGeneration) && canonicalJsonStringify(command.request) === canonicalJsonStringify(request)
      && (recoveryReason(intent, "recheck-worker-crashed") || recoveryReason(intent, "absence-unused-before-crash"));
  }
  if (operation !== "requeue" || fence.kind !== "version") return false;
  return lostClaimPark(command, run, fence.expectedVersion) && recoveryReason(intent, "recheck-claim-lost");
}

function lostClaimPark(command: ParkCommand, run: ParkOwner, version: number): boolean {
  const request = CanonicalRequeueRequestSchema.safeParse(command.request);
  return request.success && request.data.commandId === command.commandId && request.data.runId === run.envelope.runId
    && request.data.expectedVersion === version
    && request.data.claim?.workerId === run.workerId && request.data.claim.claimGeneration === Number(run.claimGeneration);
}

function authenticatedPark(repositories: AuthorityRepositories, run: RunRecord,
  { event, lifecycle, check }: { event: TimelineEvent; lifecycle: ParkedLifecycle; check: Check }, version: number): boolean {
  const command = repositories.lifecycleJournal.findRunRevision(run.envelope.runId, version);
  if (command === undefined || event.eventId !== lifecycleCommandId("timeline-lifecycle", command.commandId)) return false;
  const entry = appliedLifecycleCommand(repositories, command.commandId, command);
  if (entry === undefined || entry.applied.runId !== run.envelope.runId || entry.applied.appliedVersion !== version || entry.applied.terminal !== undefined
    || Date.parse(event.recordedAt) > Date.parse(entry.completedAt) || !sameContinuation(entry.applied.continuation, check.queued.continuation)) return false;
  const workerId = parkClaimWorker(repositories, run, check.queued.generation, version);
  if (workerId === undefined) return false;
  const owner = { workerId, envelope: run.envelope, claimGeneration: check.queued.generation };
  if (command.operation === "worker-transition") return workerPark(command, owner, lifecycle, version - 1);
  return "expectedVersion" in command.fence && command.fence.expectedVersion === version - 1 && recoveryPark(command, owner, check.intent, lifecycle);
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
    if (snapshot?.writeIntentId === intent.writeIntentId && snapshot.recheck.expectedRunVersion < intent.recheck.expectedRunVersion) {
      history.push(snapshot);
    }
  }
  return history.sort((left, right) => left.recheck.expectedRunVersion - right.recheck.expectedRunVersion);
}

function priorCheck(repositories: AuthorityRepositories, current: RequestedIntent, history: RequestedIntent[]) {
  const prior = history.pop();
  if (prior === undefined || prior.recheck.expectedRunVersion === history.at(-1)?.recheck.expectedRunVersion
    || prior.recheck.nodeId !== current.recheck.nodeId || prior.version + 2 !== current.version
    || Date.parse(prior.recheck.requestedAt) > Date.parse(current.recheck.requestedAt)) return undefined;
  const next = { ...prior, version: current.version, updatedAt: current.updatedAt, recheck: current.recheck };
  return canonicalJsonStringify(next) === canonicalJsonStringify(current) ? prior : undefined;
}

function authenticatedLatestPark(repositories: AuthorityRepositories, run: RunRecord,
  check: Check, { event, descriptor }: { event: TimelineEvent; descriptor: AnyWorkflowDescriptor | undefined }): boolean {
  const lifecycle = parkedLifecycle(check.intent, event.occurredAt);
  let { intent, queued } = check;
  let history: RequestedIntent[] | undefined;
  for (let version: number = intent.recheck.expectedRunVersion; version > 1;) {
    if (authenticatedPark(repositories, run, { event, lifecycle, check: { intent, queued } }, version)) return true;
    const restored = authenticatedPriorRestore(repositories, run.envelope.runId, lifecycle, version);
    if (restored === undefined) {
      if (!authenticatedRename(repositories, run.envelope.runId, version, queued.continuation)) return false;
      version--;
      continue;
    }
    if (!sameContinuation(restored.continuation, queued.continuation)) return false;
    history ??= checkHistory(repositories, intent);
    const prior = priorCheck(repositories, intent, history);
    if (!prior || Date.parse(event.recordedAt) > Date.parse(prior.recheck.requestedAt)
      || Date.parse(event.occurredAt) > Date.parse(prior.recheck.requestedAt)) return false;
    const applied = continuationQueuedRun(repositories, run, prior, { descriptor, generation: queued.generation,
      version: version - 1, continuation: restored.continuation, pause: undefined });
    if (applied === undefined) return false;
    intent = prior;
    queued = applied;
    version = prior.recheck.expectedRunVersion;
  }
  return false;
}

function latestNativePark(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, attemptedAt: number) {
  const requestedAt = Date.parse(intent.recheck.requestedAt);
  let latest: TimelineEvent | undefined;
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: run.envelope.runId, after, limit: TIMELINE_PAGE });
    for (const event of page) {
      const { payload } = event;
      if (payload.kind !== "write-parked" || payload.writeIntentId !== intent.writeIntentId || payload.generation !== intent.generation) continue;
      const occurredAt = Date.parse(event.occurredAt);
      if (!parksIntent(event, run, intent)
        || occurredAt < attemptedAt || occurredAt > requestedAt || Date.parse(event.recordedAt) > requestedAt) return undefined;
      latest = event;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < TIMELINE_PAGE) break;
    after = last.cursor;
  }
  return latest;
}

function heldRecheck(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined, paused = false) {
  if (!restingQueued(run, paused) || run.envelope.dryRun || run.envelope.startAt === undefined) return undefined;
  const intent = requestedIntent(repositories, run);
  if (intent === undefined) return undefined;
  const queued = continuationQueuedRun(repositories, run, intent, { descriptor, version: run.version, continuation: run.envelope.continuation, generation: run.claimGeneration,
    recovery: run.lifecycle.state === "queued" && run.lifecycle.requeuedFrom === "recovery", pause: run.pause });
  if (queued === undefined) return undefined;
  const event = latestNativePark(repositories, run, intent, queued.attemptedAt);
  if (event === undefined || !authenticatedLatestPark(repositories, run, { intent, queued }, { event, descriptor })) return undefined;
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
