import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { isLaunchRoot, type RunRecord } from "../../../models/run/record.js";
import type { WorkerSlotRecord } from "../../../models/run/worker-slot.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { assertCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import { appliedLifecycleCommand } from "./held-check-journal.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { launchFailureTransition } from "../../storage/sqlite/launch-failure-transition.js";
import { commandAudit, createdByStart } from "../commands/command-replay.js";
import type { SubmittedStart } from "../commands/run-worker-capacity.js";
import { reviewedRunSettingsCurrent } from "../settings/run-settings.js";
import { journalRun } from "./run-lifecycle-outcome.js";
import type { RunRecordOperationPort } from "./run-record-service.js";

type Terminal = Extract<RunRecord["lifecycle"], { state: "terminal" }>;
export type LaunchFailure = Readonly<{
  submitted: SubmittedStart;
  candidates: readonly RunRecord[];
  members: readonly WorkerSlotRecord[];
  reason: NonNullable<Terminal["launchFailure"]>["reason"];
}>;

type Settlement = Readonly<{
  repositories: AuthorityRepositories;
  journal: Pick<RunRecordOperationPort, "inspectJournal" | "recordJournal" | "transitionRun">;
  now: string;
}>;

function matchesSession(repositories: AuthorityRepositories, run: RunRecord, request: SubmittedStart["request"]) {
  const session = run.sessionId === undefined ? undefined : repositories.runSessions.get(run.sessionId);
  return session?.origin.kind === "start-plan" && session.workflow === request.target.workflowId
    && session.origin.startPlanId === request.target.startPlanId && session.origin.actorId === request.requestedBy;
}

function eligible(run: RunRecord, repositories: AuthorityRepositories, workflow: string): boolean {
  const { runId } = run.envelope;
  return run.envelope.workflow === workflow && isLaunchRoot(run.envelope)
    && run.lifecycle.state === "queued" && run.version === 1 && run.claimGeneration === 0
    && run.pause === undefined && run.cancelRequested !== true && run.delegationRefresh === undefined
    && repositories.writeIntents.listByRun(runId).length === 0 && repositories.runs.listChildren(runId).length === 0
    && repositories.dependencies.readiness(runId, "join").state === "ready";
}

export function settleFailedLaunch({ repositories, journal, now }: Settlement, { submitted, candidates, members, reason }: LaunchFailure) {
  if (repositories.runs.admission().state !== "open") return;
  const { request: { commandId, target } } = submitted;
  const slots = repositories.workerSlots.active(target.workflowId);
  if (slots.length === 0 || slots.length !== members.length || slots.some(slot => slot.paused
    || !members.some(member => member.workerId === slot.workerId && member.updatedAt === slot.updatedAt && member.poolIndex === slot.poolIndex)
    || repositories.runs.listByWorker(slot.workerId).length !== 0)) return;
  const queued = new Set(candidates.filter(run => run.version === 1).map(run => run.envelope.runId));
  for (const runId of createdByStart(repositories, submitted)) {
    if (!queued.has(runId)) continue;
    const run = repositories.runs.get(runId);
    if (!run || !eligible(run, repositories, target.workflowId)) continue;
    if (!matchesSession(repositories, run, submitted.request)) throw new Error("launch-failure-session-mismatch");
    const lifecycle = { state: "terminal", outcome: "interrupted", endedAt: now, launchFailure: { commandId, queuedVersion: 1, reason } } as const;
    const request = { commandId: lifecycleCommandId("failed-launch", { commandId, runId }), runId, expectedVersion: run.version, lifecycle };
    const entry = journal.inspectJournal(repositories, "transition", request, { kind: "version", expectedVersion: run.version });
    if (entry.state !== "new") throw new Error("launch-failure-journal-divergent");
    const outcome = journal.transitionRun(repositories, launchFailureTransition({ runId, expectedVersion: run.version, lifecycle, now }));
    if (outcome.state !== "applied") throw new Error("launch-failure-version-conflict");
    journal.recordJournal(repositories, entry.command, journalRun(outcome.run));
  }
}

function launchEvidence(repositories: AuthorityRepositories, run: RunRecord) {
  if (run.lifecycle.state !== "terminal" || !run.lifecycle.launchFailure) return false;
  const { commandId, queuedVersion } = run.lifecycle.launchFailure;
  const { runId } = run.envelope;
  const source = repositories.commands.get(commandId);
  if (source?.family !== "start" || run.envelope.workflow !== source.target.workflowId || !isLaunchRoot(run.envelope) || !matchesSession(repositories, run, source)) return false;
  const audit = commandAudit(repositories, source);
  if (audit?.result.state !== "applied" || !createdByStart(repositories, { request: source, result: audit.result }).includes(runId)) return false;
  const id = lifecycleCommandId("failed-launch", { commandId, runId });
  const entry = appliedLifecycleCommand(repositories, id);
  return entry?.command.operation === "transition" && entry.command.fence.kind === "version" && entry.command.fence.expectedVersion === queuedVersion
    && entry.applied.runId === runId && entry.applied.appliedVersion === queuedVersion + 1
    && canonicalJsonStringify(entry.command.request) === canonicalJsonStringify({ commandId: id, runId, expectedVersion: queuedVersion, lifecycle: run.lifecycle });
}

export function assertLaunchEvidence(repositories: AuthorityRepositories | undefined, run: RunRecord) {
  if (repositories === undefined || !launchEvidence(repositories, run)) throw new Error("launch-failure-evidence-unavailable");
}

export function failedLaunchRetryAvailable(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined) {
  assertLaunchEvidence(repositories, run);
  const { runId, workflow, itemId, contractFingerprint, descriptorVersion } = run.envelope;
  return descriptor?.id === workflow && descriptor.version === descriptorVersion && descriptor.contractFingerprint === contractFingerprint
    && descriptor.actions.enabled.includes("retry") && repositories.runs.admission().state === "open"
    && reviewedRunSettingsCurrent(repositories, run.envelope)
    && repositories.writeIntents.listByRun(runId).length === 0 && repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length === 0
    && repositories.runs.nextItemAttempt({ workflow, itemId }) === run.envelope.attempt + 1
    && !repositories.runs.listByItem({ workflow, itemId }).some(other => other.lifecycle.state !== "terminal");
}

export function authorizeLaunchRetry(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor,
  request: { sourceCommandId?: string; commandId: string }) {
  const source = request.sourceCommandId === undefined ? undefined : repositories.commands.get(request.sourceCommandId);
  if (source?.family !== "run" || source.type !== "retry" || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
    || source.target.runId !== run.envelope.runId || source.target.expectedVersion !== run.version
    || request.commandId !== lifecycleCommandId("operator-retry", source.commandId)) return false;
  assertCanonicalRunCommandScope(repositories, source);
  return failedLaunchRetryAvailable(repositories, run, descriptor);
}
