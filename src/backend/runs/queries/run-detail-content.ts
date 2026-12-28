import { UNAVAILABLE_WORKFLOW_ID } from "../../../models/dashboard/projection.js";
import { privateRunTitle } from "../projections/served-run-projection.js";
import { readStoredGateRecords, readStoredRunTitle } from "./stored-run-read.js";
import type { ActionDescriptorWire } from "../../../models/dashboard/actions.js";
import type { RunDecisionWire } from "../../../models/dashboard/run-decision.js";
import { projectDecision, rowActionOption } from "../decisions/project-decision.js";
import { projectTypedSteps } from "./run-detail/typed-values.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { resolveSubjectTitle } from "../projections/run-subject-title.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { readDelegationCancellation } from "../../storage/sqlite/delegation-authority.js";
import { buildTimelineSteps } from "./run-detail-steps.js";
import { recordedSteps, replayPresentation, sinceRetry } from "../projections/run-state-presentation.js";
import type { projectDetailEvents } from "./run-detail-events.js";
import { latestStep, runPositionOf } from "../../../rules/runs/run-status.js";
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

export function detailOutcome({ authority, status, deps, readCheckpoints }: DetailFacts, omittedSteps: readonly string[]) {
  const { lifecycle } = authority;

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
    : { state: "absent", reason: `run is ${status}` };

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
  const { runId, authority, workflowAvailable, storedWorkflow, descriptorView, deps, checkpoints, status } = facts;
  return {
    runId,
    ...(authority.envelope.parent === undefined ? {} : { parentRunId: authority.envelope.parent.runId }),
    ...(authority.envelope.retryOf === undefined ? {} : { retryOf: authority.envelope.retryOf }),
    traceId: authority.envelope.traceId,
    ...(workflowAvailable ? { workflowId: authority.envelope.workflow } : { workflowId: UNAVAILABLE_WORKFLOW_ID, workflowUnavailable: true }),
    ...(admission === undefined ? {} : { actorId: admission.actorId }),

    title: privateRunTitle(authority, workflow => deps.canonical?.descriptors.resolve(workflow),
      id => deps.authority.getRun(id), deps.privacyDescriptor?.bind(deps))
      ?? readStoredRunTitle(storedWorkflow, authority, () => (retainedRunProtectedBindings(authority).length > 0 ? undefined : authority.displayName)
      ?? (descriptorView?.titleProjection === undefined ? undefined : deps.projection.queueSurface(runId)?.title)
      ?? resolveSubjectTitle(
        descriptorView?.subjectProjection,
        { workflowId: authority.envelope.workflow, itemId: authority.envelope.itemId, runId },
        checkpoints,
      )
      ?? admission?.title ?? authority.envelope.runId),
    status,
    attempt: authority.envelope.attempt,
  };
}

function recordedPosition({ row, authority, delegationWait }: DetailFacts, stages: NonNullable<DetailFacts["timeline"]>, answers: ReturnType<typeof readStoredGateRecords>) {
  const { attempt } = authority.envelope;
  const spans = row?.taskSpans ?? [];
  const recent = sinceRetry(spans, attempt);
  const open = (row?.openGates ?? []).filter(({ gate, openedAt }) => recent(openedAt)
    && !answers.some(({ gateId, resolvedAt }) => gateId === gate && resolvedAt >= openedAt));
  const recorded = recordedSteps(spans, attempt, [
    ...answers.map(({ gateId, resolvedAt }) => ({ nodeId: gateId, at: resolvedAt })),
    ...(row?.resolvedGates ?? []).map(({ gate, resolvedAt }) => ({ nodeId: gate, at: resolvedAt })),
    ...open.map(({ gate, openedAt }) => ({ nodeId: gate, at: openedAt })),
  ]);
  return {
    position: runPositionOf(authority.lifecycle, delegationWait, stages, recorded),
    lastRecorded: latestStep(recorded),
    openReviews: new Set(open.map(({ gate }) => gate)),
    answered: new Set<string>(answers.map(({ gateId }) => gateId)),
  };
}

export function detailTimeline(facts: DetailFacts, events: ReturnType<typeof projectDetailEvents>) {
  const { row, authority, readCheckpoints, deps: { canonical, authority: evidence } } = facts;
  const { timelineWire, referenceReviews } = events;
  const answers = readStoredGateRecords(facts.deps, authority, facts.storedWorkflow);
  const readReplayEvent = (id: string, runId: string) => events.nativeById.get(id) ?? evidence.readReplayEvent?.(id, runId);
  return {
    events: timelineWire,
    ...(facts.timeline === undefined || row === undefined ? {} : {
      steps: buildTimelineSteps({
        timeline: facts.timeline, row,
        attempt: authority.envelope.attempt,
        ...recordedPosition(facts, facts.timeline, answers),
        runCancelled: authority.lifecycle.state === "terminal" && authority.lifecycle.outcome === "cancelled",
        replaySource: replayPresentation(authority, { readReplayEvent,
          readRunResult: runId => evidence.readRunResult?.(runId) }, readCheckpoints),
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

export function runLevelDecision(facts: Readonly<{ status: string; childRetryKey?: string; paused: boolean; stalled: boolean; rowActions?: readonly ActionDescriptorWire[] }>): RunDecisionWire | undefined {
  if (facts.childRetryKey !== undefined) return projectDecision("member-failed", [{ id: "retry", send: { via: "action", actionKey: facts.childRetryKey } }]);
  if (facts.status === "cancelling") return projectDecision("cancelling", []);
  if (facts.paused) return projectDecision("paused", [...rowActionOption("resume", "resume", facts.rowActions), ...rowActionOption("cancel-run", "cancel", facts.rowActions)]);
  if (facts.stalled) return projectDecision("stalled", []);
  return undefined;
}
