import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { authenticateParkedWriteRecheck } from "../../../rules/write-safety/parked-resolution.js";
import { isFailedReadBack } from "../../../rules/write-safety/write-authority-reason.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import { readWriteAudit, recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalPauseRequestSchema, CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { authenticatedPresentationAudit, parkedCheckSnapshot } from "../commands/command-replay.js";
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

type HeldRecheckRestore = Readonly<{
  journal: HeldRecheckJournal; repositories: AuthorityRepositories; dependencies: LaunchDependencies; now: string;
}>;

const PLAIN_QUEUED = canonicalJsonStringify({ state: "queued" });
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

export function queuedCheckControl(repositories: AuthorityRepositories, run: RunRecord): "ending" | "resume" | "held" {
  if (provedEnding(repositories, run)) return "ending";
  return run.pause?.state === "paused" && heldRecheck(repositories, run, true) !== undefined ? "resume" : "held";
}

function restingQueued(run: RunRecord, paused: boolean): boolean {
  return canonicalJsonStringify(run.lifecycle) === PLAIN_QUEUED && run.cancelRequested !== true && run.claimGeneration > 0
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

function appliedLifecycleCommand(repositories: AuthorityRepositories, commandId: string) {
  const command = repositories.lifecycleJournal.getCommand(commandId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.commandId !== commandId
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") return undefined;
  if (String(audit.auditId) !== commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) return undefined;
  return { command, applied: audit.result, completedAt: audit.completedAt };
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

type Check = { intent: RequestedIntent; queued: Applied };
type CheckEnd = { version: number; continuation: Applied["continuation"]; pause: RunRecord["pause"] };

function continuationQueuedRun(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, end: CheckEnd): Applied | undefined {
  const continuation = continuationRequest(repositories, intent);
  if (continuation === undefined || !continuationBindsIntent(continuation.request, intent)) return undefined;
  const { request, applied } = continuation;
  return request.runId === run.envelope.runId && applied.runId === run.envelope.runId
    && applied.appliedVersion === request.expectedVersion + 1 && applied.appliedVersion <= end.version
    && applied.terminal === undefined && authenticatedEdits(repositories, run, applied, end) ? applied : undefined;
}

type Applied = NonNullable<ReturnType<typeof appliedLifecycleCommand>>["applied"];

function interruptEdit(repositories: AuthorityRepositories, runId: string, version: number, operation: "pause" | "resume") {
  const journal = repositories.lifecycleJournal;
  const audit = operation === "pause" ? journal.findRunPause(runId, version) : journal.findRunResume(runId, version);
  if (audit === undefined || audit.result.kind !== "run" || audit.result.appliedVersion !== version) return undefined;
  const entry = appliedLifecycleCommand(repositories, audit.request.commandId);
  if (entry === undefined || entry.command.operation !== operation || entry.command.fence.kind !== "version"
    || entry.command.fence.expectedVersion !== version - 1 || entry.applied.runId !== runId || entry.applied.terminal !== undefined
    || canonicalJsonStringify(entry.applied) !== canonicalJsonStringify(audit.result)) return undefined;
  return matchingInterruptRequest(entry, runId, version);
}

function matchingInterruptRequest(entry: NonNullable<ReturnType<typeof appliedLifecycleCommand>>, runId: string, version: number) {
  const parsed = CanonicalPauseRequestSchema.safeParse(entry.command.request);
  if (!parsed.success || parsed.data.commandId !== entry.command.commandId || parsed.data.runId !== runId || parsed.data.expectedVersion !== version - 1) return undefined;
  return { request: parsed.data, applied: entry.applied };
}

function sameContinuation(left: Applied["continuation"], right: Applied["continuation"]) {
  return canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);
}

function matchesPause(run: CheckEnd, pause: ReturnType<typeof interruptEdit>) {
  if (pause === undefined) return run.pause === undefined;
  return run.pause?.commandId === pause.request.commandId && run.pause.origin === (pause.request.origin ?? "operator");
}

function authenticatedEdits(repositories: AuthorityRepositories, run: RunRecord, queued: Applied, end: CheckEnd): boolean {
  const { runId } = run.envelope;
  let pause: ReturnType<typeof interruptEdit>;
  let continuation = queued.continuation;
  for (let version: number = queued.appliedVersion + 1; version <= end.version; version++) {
    if (authenticatedRename(repositories, runId, version) || authenticatedBump(repositories, run, version)) continue;
    const edit = interruptEdit(repositories, runId, version, pause === undefined ? "pause" : "resume");
    if (edit === undefined) return false;
    if (pause === undefined) {
      if (!sameContinuation(edit.applied.continuation, continuation)) return false;
      pause = edit;
    } else {
      if (edit.applied.continuation === undefined || edit.request.origin !== undefined) return false;
      continuation = edit.applied.continuation;
      pause = undefined;
    }
  }
  return sameContinuation(continuation, end.continuation) && matchesPause(end, pause);
}

function authenticatedBump(repositories: AuthorityRepositories, run: RunRecord, version: number): boolean {
  const { runId, priority } = run.envelope;
  return priority === "interactive" && repositories.commands.listRunBumpCommands(runId).filter(source => {
    if (!authenticatedPresentationAudit(repositories, source, runId, version) || source.type !== "bump") return false;
    const commandId = lifecycleCommandId("operator-bump", source.commandId);
    const request = { commandId, runId, expectedVersion: version - 1, priority };
    return authenticatedVersionTransition(repositories, request) !== undefined;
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

function authenticatedWorkerPark(repositories: AuthorityRepositories, run: RunRecord,
  { event, lifecycle, queued }: Readonly<{ event: TimelineEvent; lifecycle: ParkedLifecycle; queued: Applied }>, version: number): boolean {
  const { runId } = run.envelope;
  for (const operation of ["sequencer-transition", "executor-transition"]) {
    const commandId = lifecycleCommandId(operation, { runId, generation: run.claimGeneration, version: version - 1 });
    if (event.eventId !== lifecycleCommandId("timeline-lifecycle", commandId)) continue;
    const entry = appliedLifecycleCommand(repositories, commandId);
    if (entry === undefined || entry.command.operation !== "worker-transition" || entry.command.fence.kind !== "claim"
      || entry.applied.runId !== runId || entry.applied.appliedVersion !== version || entry.applied.terminal !== undefined
      || Date.parse(event.recordedAt) > Date.parse(entry.completedAt)) return false;
    const { workerId, claimGeneration } = entry.command.fence;
    const request = { commandId, runId, claim: { workerId, claimGeneration }, lifecycle,
      ...(operation === "sequencer-transition" ? { expectedVersion: version - 1 } : {}) };
    const runClaimGeneration: number = run.claimGeneration;
    return claimGeneration === runClaimGeneration && sameContinuation(entry.applied.continuation, queued.continuation)
      && canonicalJsonStringify(entry.command.request) === canonicalJsonStringify(request);
  }
  return false;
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

function authenticatedRename(repositories: AuthorityRepositories, runId: string, version: number): boolean {
  const expectedVersion = version - 1;
  return repositories.commands.listRunRenames(runId, expectedVersion).filter(source => {
    if (!authenticatedPresentationAudit(repositories, source, runId, version) || source.type !== "rename") return false;
    const commandId = lifecycleCommandId("operator-rename", source.commandId);
    const request = { commandId, runId, expectedVersion, displayName: source.payload.displayName.trim() || null };
    return authenticatedVersionTransition(repositories, request) !== undefined;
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

function priorCheck(repositories: AuthorityRepositories, current: RequestedIntent, history: RequestedIntent[]): RequestedIntent | undefined {
  const prior = history.pop();
  if (prior === undefined || prior.recheck.expectedRunVersion === history.at(-1)?.recheck.expectedRunVersion
    || prior.recheck.nodeId !== current.recheck.nodeId || prior.version + 2 !== current.version
    || Date.parse(prior.recheck.requestedAt) > Date.parse(current.recheck.requestedAt)) return undefined;
  const next = { ...prior, version: current.version, updatedAt: current.updatedAt, recheck: current.recheck };
  if (canonicalJsonStringify(next) !== canonicalJsonStringify(current)) return undefined;
  const proof = readWriteAudit(() => authenticateStoredParkedWriteRecheck(repositories, prior, prior.recheck));
  return proof.state === "read" && proof.value.command.type !== "fail-read-back" && proof.value.audit.cancelledSave === undefined ? prior : undefined;
}

function authenticatedLatestPark(repositories: AuthorityRepositories, run: RunRecord,
  check: Check, event: TimelineEvent): boolean {
  const lifecycle = parkedLifecycle(check.intent, event.occurredAt);
  const { runId } = run.envelope;
  let { intent, queued } = check;
  let history: RequestedIntent[] | undefined;
  for (let version: number = intent.recheck.expectedRunVersion; version > 1;) {
    if (authenticatedWorkerPark(repositories, run, { event, lifecycle, queued }, version)) return true;
    const restored = authenticatedPriorRestore(repositories, runId, lifecycle, version);
    if (restored === undefined) {
      if (!authenticatedRename(repositories, runId, version)) return false;
      version--;
      continue;
    }
    if (!sameContinuation(restored.continuation, queued.continuation)) return false;
    history ??= checkHistory(repositories, intent);
    const prior = priorCheck(repositories, intent, history);
    if (prior === undefined || Date.parse(event.recordedAt) > Date.parse(prior.recheck.requestedAt)
      || Date.parse(event.occurredAt) > Date.parse(prior.recheck.requestedAt)) return false;
    const applied = continuationQueuedRun(repositories, run, prior, { version: version - 1, continuation: restored.continuation, pause: undefined });
    if (applied === undefined) return false;
    intent = prior;
    queued = applied;
    version = prior.recheck.expectedRunVersion;
  }
  return false;
}

function nativeParkHistory(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, attemptedAt: number) {
  const requestedAt = Date.parse(intent.recheck.requestedAt);
  let latest: TimelineEvent | undefined;
  let repeated = false;
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: run.envelope.runId, after, limit: TIMELINE_PAGE });
    for (const event of page) {
      const { payload } = event;
      if (payload.kind !== "write-parked" || payload.writeIntentId !== intent.writeIntentId || payload.generation !== intent.generation) continue;
      const occurredAt = Date.parse(event.occurredAt);
      if (!parksIntent(event, run, intent)
        || occurredAt < attemptedAt || occurredAt > requestedAt || Date.parse(event.recordedAt) > requestedAt) return undefined;
      repeated ||= latest !== undefined;
      latest = event;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < TIMELINE_PAGE) break;
    after = last.cursor;
  }
  return latest === undefined ? undefined : { latest, repeated };
}

function originalPark(repositories: AuthorityRepositories, run: RunRecord, check: Check,
  attempt: ReturnType<typeof authenticateParkedWriteRecheck>["attempt"]): TimelineEvent["occurredAt"] | undefined {
  const history = nativeParkHistory(repositories, run, check.intent, Date.parse(attempt.recordedAt));
  if (history === undefined) return undefined;
  const readBack = attempt.outcome.state === "parked" && isFailedReadBack(attempt.outcome.authorityReason.code);
  if (history.repeated && !readBack && !authenticatedLatestPark(repositories, run, check, history.latest)) return undefined;
  return history.latest.occurredAt;
}

function heldRecheck(repositories: AuthorityRepositories, run: RunRecord, paused = false) {
  if (!restingQueued(run, paused) || run.envelope.dryRun || run.envelope.startAt === undefined) return undefined;
  const intent = requestedIntent(repositories, run);
  if (intent === undefined) return undefined;
  const queued = continuationQueuedRun(repositories, run, intent, { version: run.version, continuation: run.envelope.continuation, pause: run.pause });
  if (queued === undefined) return undefined;
  const request = readWriteAudit(() => authenticateStoredParkedWriteRecheck(repositories, intent, intent.recheck));
  if (request.state !== "read" || request.value.command.type === "fail-read-back") return undefined;
  const parkedAt = originalPark(repositories, run, { intent, queued }, request.value.attempt);
  return parkedAt === undefined ? undefined : { intent, parkedAt };
}

export function hasHeldWriteRecheckEvidence(repositories: AuthorityRepositories, run: RunRecord): boolean {
  return heldRecheck(repositories, run) !== undefined;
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
  const held = heldRecheck(input.repositories, run);
  if (held === undefined) throw new Error("held-write-recheck-selection-unproved");
  return restoreProvedRecheck(input, run, held);
}

export function restoreColdPreflightRechecks(input: HeldRecheckRestore, candidates: readonly RunRecord[], homeWorkflow: string): void {
  if (input.repositories.runs.admission().state !== "open") return;
  for (const candidate of candidates) {
    const run = input.repositories.runs.get(candidate.envelope.runId);
    if (run?.version !== candidate.version || run.claimGeneration !== candidate.claimGeneration || recordedFailure(input.repositories, run) !== undefined) continue;
    const held = heldRecheck(input.repositories, run);
    if (held !== undefined && authenticateDescendantHome(input.repositories, run, homeWorkflow)
      && input.repositories.dependencies.readiness(run.envelope.runId, "join").state === "ready") restoreProvedRecheck(input, run, held);
  }
}
