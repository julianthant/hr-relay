import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck } from "../../../rules/write-safety/parked-resolution.js";
import { isFailedReadBack } from "../../../rules/write-safety/write-authority-reason.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { launchRefusal } from "../start/launch-modes.js";
import { journalRun } from "./run-lifecycle-outcome.js";
import type { RunRecordOperationPort } from "./run-record-service.js";

type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
type RequestedIntent = ParkedIntent & Readonly<{ recheck: NonNullable<ParkedIntent["recheck"]> }>;
type ParkedLifecycle = Extract<RunRecord["lifecycle"], { state: "parked-write" }>;
type ResolveDescriptor = ((workflow: string) => AnyWorkflowDescriptor | undefined) | undefined;
type JournalRecord = RunRecordOperationPort["recordJournal"];
type TimelineEvent = ReturnType<AuthorityRepositories["timelineEvents"]["page"]>[number];

type HeldRecheckJournal = Pick<RunRecordOperationPort, "inspectJournal" | "transitionRun"> & Readonly<{
  recordJournal(repositories: Parameters<JournalRecord>[0], command: Parameters<JournalRecord>[1],
    result: Parameters<JournalRecord>[2], previousLifecycle: RunRecord["lifecycle"]): void;
}>;

type HeldRecheckRestore = Readonly<{
  journal: HeldRecheckJournal; repositories: AuthorityRepositories; resolveDescriptor: ResolveDescriptor; now: string;
}>;

const PLAIN_QUEUED = canonicalJsonStringify({ state: "queued" });
const TIMELINE_PAGE = 1000;

function launchHeld(run: RunRecord, resolveDescriptor: ResolveDescriptor): boolean {
  const descriptor = resolveDescriptor?.(run.envelope.workflow);
  return descriptor !== undefined
    && launchRefusal(descriptor, run.envelope.dryRun, run.envelope.parent !== undefined, [run.input.parsed.value]) !== undefined;
}

function restingQueued(run: RunRecord): boolean {
  return canonicalJsonStringify(run.lifecycle) === PLAIN_QUEUED && run.cancelRequested !== true && run.pause === undefined;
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

function continuationQueuedRun(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent): boolean {
  const continuation = continuationRequest(repositories, intent);
  if (continuation === undefined || !continuationBindsIntent(continuation.request, intent)) return false;
  const { request, applied } = continuation;
  return request.runId === run.envelope.runId && applied.runId === run.envelope.runId
    && applied.appliedVersion === request.expectedVersion + 1 && applied.appliedVersion === run.version
    && applied.terminal === undefined
    && canonicalJsonStringify(applied.continuation ?? null) === canonicalJsonStringify(run.envelope.continuation ?? null);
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
  { event, lifecycle }: Readonly<{ event: TimelineEvent; lifecycle: ParkedLifecycle }>, version: number): boolean {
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
    return claimGeneration === runClaimGeneration && canonicalJsonStringify(entry.command.request) === canonicalJsonStringify(request);
  }
  return false;
}

function authenticatedVersionTransition(repositories: AuthorityRepositories, request: { commandId: string; runId: string; expectedVersion: number }): boolean {
  const { commandId, runId, expectedVersion } = request;
  const entry = appliedLifecycleCommand(repositories, commandId);
  return entry !== undefined && entry.command.operation === "transition" && entry.command.fence.kind === "version"
    && entry.command.fence.expectedVersion === expectedVersion && entry.applied.runId === runId
    && entry.applied.appliedVersion === expectedVersion + 1 && entry.applied.terminal === undefined
    && canonicalJsonStringify(entry.command.request) === canonicalJsonStringify(request);
}

function authenticatedPriorRestore(repositories: AuthorityRepositories, runId: string, lifecycle: ParkedLifecycle, version: number): boolean {
  const expectedVersion = version - 1;
  const commandId = lifecycleCommandId("held-write-recheck", { runId, version: expectedVersion });
  const request = { commandId, runId, expectedVersion, lifecycle };
  return authenticatedVersionTransition(repositories, request);
}

function authenticatedRename(repositories: AuthorityRepositories, runId: string, version: number): boolean {
  const expectedVersion = version - 1;
  const target = { family: "run", runId };
  return repositories.commands.listRunRenames(runId, expectedVersion).filter(source => {
    if (source.family !== "run" || source.type !== "rename" || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || source.target.runId !== runId
      || source.target.expectedVersion !== expectedVersion) return false;
    const audit = repositories.commandAudits.findByCommand(source.commandId);
    if (audit?.result.state !== "applied" || audit.result.commandId !== source.commandId
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)
      || canonicalJsonStringify(audit.result.affectedTargets) !== canonicalJsonStringify([target])
      || canonicalJsonStringify(audit.versionChanges) !== canonicalJsonStringify([{ target, before: expectedVersion, after: version }])) return false;
    const commandId = lifecycleCommandId("operator-rename", source.commandId);
    const request = { commandId, runId, expectedVersion, displayName: source.payload.displayName.trim() || null };
    return authenticatedVersionTransition(repositories, request);
  }).length === 1;
}

function authenticatedLatestPark(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent, event: TimelineEvent): boolean {
  const lifecycle = parkedLifecycle(intent, event.occurredAt);
  const { runId } = run.envelope;
  for (let version: number = intent.recheck.expectedRunVersion; version > 1;) {
    if (authenticatedWorkerPark(repositories, run, { event, lifecycle }, version)) return true;
    if (authenticatedPriorRestore(repositories, runId, lifecycle, version)) version -= 2;
    else if (authenticatedRename(repositories, runId, version)) version -= 1;
    else return false;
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

function originalPark(repositories: AuthorityRepositories, run: RunRecord, intent: RequestedIntent,
  attempt: ReturnType<typeof authenticateParkedWriteRecheck>["attempt"]): TimelineEvent["occurredAt"] | undefined {
  const history = nativeParkHistory(repositories, run, intent, Date.parse(attempt.recordedAt));
  if (history === undefined) return undefined;
  const readBack = attempt.outcome.state === "parked" && isFailedReadBack(attempt.outcome.authorityReason.code);
  if (history.repeated && !readBack && !authenticatedLatestPark(repositories, run, intent, history.latest)) return undefined;
  return history.latest.occurredAt;
}

function authenticatedRequest(repositories: AuthorityRepositories, intent: RequestedIntent) {
  const evidence = authenticateStoredParkedWriteRecheck.readEvidence(repositories, intent, intent.recheck);
  try {
    return { state: "proved" as const, evidence: authenticateParkedWriteRecheck(intent, ...evidence) };
  } catch {
    return { state: "unproved" as const };
  }
}

function heldRecheck(repositories: AuthorityRepositories, run: RunRecord) {
  if (!restingQueued(run)) return undefined;
  const intent = requestedIntent(repositories, run);
  if (intent === undefined || !continuationQueuedRun(repositories, run, intent)) return undefined;
  const request = authenticatedRequest(repositories, intent);
  if (request.state !== "proved") return undefined;
  const parkedAt = originalPark(repositories, run, intent, request.evidence.attempt);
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
  if (!launchHeld(run, input.resolveDescriptor)) return false;
  const held = heldRecheck(input.repositories, run);
  if (held === undefined) throw new Error("held-write-recheck-selection-unproved");
  return restoreProvedRecheck(input, run, held);
}

export function restoreColdPreflightRechecks(input: HeldRecheckRestore, candidates: readonly RunRecord[], homeWorkflow: string): void {
  for (const candidate of candidates) {
    const run = input.repositories.runs.get(candidate.envelope.runId);
    if (run?.version !== candidate.version) continue;
    const held = heldRecheck(input.repositories, run);
    if (held !== undefined && authenticateDescendantHome(input.repositories, run, homeWorkflow)
      && input.repositories.dependencies.readiness(run.envelope.runId, "join").state === "ready") restoreProvedRecheck(input, run, held);
  }
}
