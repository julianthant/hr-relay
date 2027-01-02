import { runClaim } from "../../../models/run/record.js";
import { currentJoinGroups } from "./run-retry.js";
import type { DelegationReadiness } from "../../../rules/workflow/dependencies.js";
import { UNAVAILABLE_WORKFLOW_ID } from "../../../models/dashboard/projection.js";
import { privateRunTitle } from "../projections/served-run-projection.js";
import { readStoredRunTitle } from "./stored-run-read.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import { projectDecision, rowActionOption } from "../decisions/project-decision.js";
import { projectTypedSteps } from "./run-detail/typed-values.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { resolveSubjectTitle } from "../projections/run-subject-title.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { delegationCancellationAvailability, readDelegationCancellation } from "../../storage/sqlite/delegation-authority.js";
import { buildTimelineSteps } from "./run-detail-steps.js";
import { replayPresentation } from "../projections/run-state-presentation.js";
import type { projectDetailEvents } from "./run-detail-events.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import type { DetailFacts } from "./run-detail.js";

function confirmedDetailResult({ authority, deps, readCheckpoints }: Pick<DetailFacts, "authority" | "deps" | "readCheckpoints">) {
  const receipt = deps.canonical?.database.authority.evidenceReceipts.findByRun(authority.envelope.runId);
  if (receipt !== undefined) return receipt.actions.some(action => action.proved?.proofSource === "operator-attestation") ? receipt.result : undefined;
  const attested = readCheckpoints().some(record => {
    const outcome = TransactionOutcomeSchema.safeParse(record.output.value);
    return outcome.success && (outcome.data.proofSource === "operator-attestation"
      || record.output.reusedWrite !== undefined && record.provenance.some(fact => fact.source === "operator"));
  });
  return attested ? "operator-confirmed" as const : undefined;
}

export function detailOutcome({ authority, displayStatus, deps, readCheckpoints }: DetailFacts, omittedSteps: readonly string[]) {
  const { lifecycle } = authority;

  if (lifecycle.state === "terminal" && lifecycle.launchFailure !== undefined) {
    return { state: "absent", reason: "The worker could not start. This run never began." };
  }
  const rehearsed = lifecycle.state === "terminal"
    && lifecycle.outcome === "done"
    && authority.envelope.dryRun;

  const omitted = lifecycle.state === "terminal"
    && lifecycle.outcome === "done"
    && omittedSteps.length > 0;
  const confirmedResult = lifecycle.state === "terminal" && lifecycle.outcome === "done"
    ? confirmedDetailResult({ authority, deps, readCheckpoints }) : undefined;
  const outcome = lifecycle.state === "terminal"
    ? lifecycle.outcome === "interrupted"
      ? { state: "absent", reason: "run interrupted; ref write-safety recovery will requeue or settle it" }
      : {
        state: "terminal",
        result: rehearsed || omitted
          ? "partial"
          : ({ done: confirmedResult ?? "verified-done", failed: "failed", cancelled: "cancelled",
            discarded: "cancelled", superseded: "cancelled" } as const)[lifecycle.outcome],
        completedAt: lifecycle.endedAt,
        ...(rehearsed ? { rehearsal: true } : {}),
      }
    : { state: "absent", reason: `run is ${displayStatus}` };

  return outcome;
}

export function detailCancellation({ deps, authority, runId }: DetailFacts) {
  const { lifecycle } = authority;
  const canonical = deps.canonical;
  let cancellation: RunDetailWire["cancellation"];
  if (lifecycle.state === "terminal" && lifecycle.outcome === "cancelled") {
    const requestedBy = canonical !== undefined && canonical.database.authority.lifecycleJournal.findCancellation(runId) !== undefined
      ? readDelegationCancellation(canonical.database.authority, runId).cancelledBy : "unavailable";
    cancellation = { title: "Run cancelled", at: lifecycle.endedAt, requestedBy,
      outcome: requestedBy === "parent" ? "This run was cancelled when its parent was stopped."
        : requestedBy === "operator" ? "You cancelled this run." : "This run was cancelled." };
  }
  return cancellation;
}

export function detailHeader(facts: DetailFacts, admission: ReturnType<RunDetailQueryDeps["projection"]["admission"]>) {
  const { runId, authority, workflowAvailable, storedWorkflow, descriptorView, deps, checkpoints, displayStatus } = facts;
  return {
    runId,
    ...(authority.envelope.parent === undefined ? {} : { parentRunId: authority.envelope.parent.runId }),
    ...(authority.envelope.retryOf === undefined ? {} : { retryOf: authority.envelope.retryOf }),
    traceId: authority.envelope.traceId,
    ...(workflowAvailable ? { workflowId: authority.envelope.workflow } : { workflowId: UNAVAILABLE_WORKFLOW_ID, workflowUnavailable: true }),
    ...(admission === undefined ? {} : { actorId: admission.actorId }),

    title: (deps.canonical && privateRunTitle(authority, workflow => deps.canonical?.descriptors.resolve(workflow), id => deps.authority.getRun(id)))
      ?? readStoredRunTitle(storedWorkflow, authority, () => (retainedRunProtectedBindings(authority).length > 0 ? undefined : authority.displayName)
      ?? (descriptorView?.titleProjection === undefined ? undefined : deps.projection.queueSurface(runId)?.title)
      ?? resolveSubjectTitle(
        descriptorView?.subjectProjection,
        { workflowId: authority.envelope.workflow, itemId: authority.envelope.itemId, runId },
        checkpoints,
      )
      ?? admission?.title ?? authority.envelope.runId),
    status: displayStatus,
    ...(runClaim(authority) === undefined ? {} : { claimed: true as const }),
    attempt: authority.envelope.attempt,
  };
}

type Repositories = NonNullable<RunDetailQueryDeps["canonical"]>["database"]["authority"];
type CurrentGroup = ReturnType<typeof currentJoinGroups>[number];

function groupWaits({ readiness, group }: CurrentGroup, deps: RunDetailQueryDeps, repositories: Repositories) {
  const waits: DelegationReadiness[] = [readiness];
  for (const { child } of group.children) {
    const current = deps.authority.getRun(child.envelope.runId);
    if (current?.envelope.runId !== child.envelope.runId || current.version !== child.version || current.envelope.attempt !== child.envelope.attempt) return;
    if (child.lifecycle.state === "terminal" && child.lifecycle.outcome === "cancelled"
      && delegationCancellationAvailability(repositories, child.envelope.runId).state === "unavailable") {
      waits.push({ state: "blocked", childRunId: child.envelope.runId, reason: "child-cancellation-unavailable" });
    }
    waits.push(repositories.dependencies.readiness(child.envelope.runId, "join"));
  }
  return waits.filter(wait => wait.state !== "ready");
}

function uniqueCategory(timeline: DetailFacts["timeline"], nodeId: string) {
  const matches = timeline?.filter(category => category.key === nodeId || category.nodes.some(node => node.id === nodeId));
  if (matches?.length !== 1) return;
  const owner = matches[0];
  if (owner?.nodes.filter(node => node.id === nodeId).length !== 1
    || timeline?.filter(category => category.key === owner.key).length !== 1) return;
  return owner;
}

function currentAttempt({ authority, descriptorView, row }: DetailFacts) {
  return authority.lifecycle.state === "queued" && !authority.cancelRequested
    && descriptorView?.version === authority.envelope.descriptorVersion && descriptorView.contractFingerprint === authority.envelope.contractFingerprint
    && row?.attempt === authority.envelope.attempt;
}

function waitingCategory(facts: DetailFacts) {
  const { authority, delegationWait, deps, runId } = facts;
  if (delegationWait == null || !currentAttempt(facts)) return;
  const repositories = deps.canonical?.database.authority;
  if (repositories === undefined || repositories.runs.get(runId)?.version !== authority.version) return;
  const readiness = deps.authority.delegationReadiness?.(runId, "join");
  if (readiness === undefined || readiness.state === "ready") return;
  if ((readiness.state === "blocked") !== (delegationWait.state === "blocked")) return;
  const owner = currentOwner(repositories, readiness, facts);
  if (authority.delegationRefresh === undefined && uniqueCategory(facts.timeline, delegationWait.nodeId) !== owner) return;
  return owner;
}

function currentOwner(repositories: Repositories, readiness: Exclude<DelegationReadiness, { state: "ready" }>,
  { deps, timeline, authority }: DetailFacts) {
  let owner: ReturnType<typeof uniqueCategory>;
  let confirmed = false;
  for (const entry of currentJoinGroups(repositories, authority)) {
    const waits = groupWaits(entry, deps, repositories);
    if (waits === undefined) return;
    if (waits.length === 0) continue;
    const category = uniqueCategory(timeline, entry.group.invocation.nodeId);
    if (category === undefined || owner !== undefined && owner !== category) return;
    owner = category;
    if (waits.some(wait => wait.state === readiness.state && wait.childRunId === readiness.childRunId)) confirmed = true;
  }
  return confirmed ? owner : undefined;
}

type CurrentGates = ReturnType<typeof projectDetailEvents>["currentGates"];

function stepFold(row: NonNullable<DetailFacts["row"]>, { lifecycle, delegationRefresh, envelope }: DetailFacts["authority"], current: CurrentGates) {
  const openGates = row.openGates.filter(gate => {
    const event = current.get(gate.gate);
    return event?.state === "blocked" && event.at === gate.openedAt;
  });
  const resolvedGates = row.resolvedGates.filter(gate => {
    const event = current.get(gate.gate);
    return event?.state === "done" && event.at === gate.resolvedAt;
  });
  if (delegationRefresh === undefined || lifecycle.state === "terminal") return { ...row, openGates, resolvedGates };
  return { ...row, resolvedGates, openGates: openGates.filter(gate => lifecycle.state === "parked-gate" && row.attempt === envelope.attempt
    && gate.gate === lifecycle.gateId && gate.openedAt === lifecycle.parkedAt) };
}

export function detailTimeline(facts: DetailFacts, events: ReturnType<typeof projectDetailEvents>) {
  const { row, authority, readCheckpoints, delegationWait, deps: { canonical, authority: evidence } } = facts;
  const { timelineWire, referenceReviews } = events;
  const readReplayEvent = (id: string, runId: string) => events.nativeById.get(id) ?? evidence.readReplayEvent?.(id, runId);
  return {
    events: timelineWire,
    ...(facts.timeline === undefined || row === undefined ? {} : {
      steps: buildTimelineSteps({
        timeline: facts.timeline, row: stepFold(row, authority, events.currentGates),
        attempt: authority.envelope.attempt,
        runTerminal: authority.lifecycle.state === "terminal",
        runCancelled: authority.lifecycle.state === "terminal" && authority.lifecycle.outcome === "cancelled",
        replaySource: replayPresentation(authority, { readReplayEvent,
          readRunResult: runId => evidence.readRunResult?.(runId) }, readCheckpoints),
        wait: delegationWait?.consumedHandoff === true ? null : delegationWait,
        cancelling: authority.cancelRequested === true,
        childWait: waitingCategory(facts),
        typed: canonical === undefined ? new Map() : projectTypedSteps(authority, canonical.descriptors.resolve(authority.envelope.workflow)),
        referenceReviews,
      }),
    }),
  };
}

export function detailContext({ row, authority, readCheckpoints }: DetailFacts) {
  return {
    dataFacts: row?.taskSpans.filter((span) => span.outcome === "done"
      && readCheckpoints().some(checkpoint => checkpoint.runId === authority.envelope.runId && checkpoint.nodeId === nodeIdOfTaskSpanPath(span.spanPath))).length ?? 0,
    evidenceFacts: 0,
    attempts: authority.envelope.attempt,
  };
}

export function runLevelDecision(facts: Readonly<{
  status: string; childRetryKey?: string; paused: boolean; stalled: boolean; failedLaunch?: boolean; rowActions?: readonly ActionDescriptorWire[];
}>): RunDecisionWire | undefined {
  if (facts.childRetryKey !== undefined) return projectDecision("member-failed", [{ id: "retry", send: { via: "action", actionKey: facts.childRetryKey } }]);
  if (facts.status === "cancelling") return projectDecision("cancelling", []);
  if (facts.paused) return projectDecision("paused", [...rowActionOption("resume", "resume", facts.rowActions), ...rowActionOption("cancel-run", "cancel", facts.rowActions)]);
  if (facts.failedLaunch) {
    const retry = facts.rowActions?.filter(action => action.key === "retry-launch");
    return projectDecision("failed-retryable", rowActionOption("retry-launch", "retry", retry),
      { title: "The worker could not start", context: "This run never began." });
  }
  if (facts.stalled) return projectDecision("stalled", []);
  return undefined;
}
