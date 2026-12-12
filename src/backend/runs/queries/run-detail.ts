import { readStoredGateRecords, readStoredRunWorkflow } from "./stored-run-read.js";
import { runDetailDecisions } from "../decisions/decision-answer.js";
import { availableSections } from "./run-detail/availability.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { buildRunGate } from "./run-detail/gate-park.js";
import { readRunCaptureAvailability } from "./run-captures.js";
import { childRunControls } from "./emergency-contact-filing-presentation.js";
import { endedUnfinished, hostedOcrRun, offeredOcrReview } from "./ocr-record-members.js";
import { RunDetailWireSchema, type RunDetailWire, type RunCaptureAvailabilityWire } from "../../../models/dashboard/run-detail.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { SubjectCheckpointSource } from "../projections/run-subject-title.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveRunStatus, panelKindOf } from "../../../rules/runs/run-status.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { requireCanonicalRun } from "./run-read.js";
import { requestRunRead } from "./run-detail/read-lane.js";
import { readDetailTimeline, timelineEvents } from "./run-detail-events.js";
import { runLevelDecision, detailHeader, detailTimeline, detailOutcome, detailContext, detailCancellation } from "./run-detail-content.js";
import { readPanel } from "./run-detail-reads.js";

export { readRunAttemptHistoryBody } from "./run-detail/read-lane.js";
export { availableSections } from "./run-detail/availability.js";
export { buildRunSection, readRunSection } from "./run-sections.js";
export { resolveGateArmAnswer, resolveIdentityGateAnswer } from "./run-detail/gate-park.js";
export type { RunLogScanEntry, RunNoteScanEntry, RunNoteScanCache } from "./run-logs.js";
export type {
  RunDetailTrustDeps,
  RunDetailGateNodeView,
  RunDetailWriteContractView,
  RunDetailDataOriginView,
  RunDetailDescriptorView,
  RunDetailQueryDeps,
} from "./run-detail-types.js";

function checkpointSource(deps: RunDetailQueryDeps, authority: RunRecord, runId: string, workflowAvailable: boolean) {
  let retainedCheckpoints: readonly RunCheckpointRecord[] | undefined;
  const readCheckpoints = () => retainedCheckpoints ??= workflowAvailable
    ? deps.authority.listCheckpoints(authority.envelope.workflow, authority.envelope.itemId, runId) : [];
  let latestByNode: Map<string, RunCheckpointRecord> | undefined;
  const checkpoints: SubjectCheckpointSource = {
    latestCheckpoint: (_workflowId, _itemId, nodeId) => {
      if (latestByNode === undefined) {
        latestByNode = new Map();
        for (const checkpoint of readCheckpoints()) {
          const latest = latestByNode.get(checkpoint.nodeId);
          if (latest === undefined || checkpoint.attempt > latest.attempt
            || checkpoint.attempt === latest.attempt && checkpoint.claimGeneration > latest.claimGeneration) {
            latestByNode.set(checkpoint.nodeId, checkpoint);
          }
        }
      }
      return latestByNode.get(nodeId);
    },
  };
  return { readCheckpoints, checkpoints };
}

export type DetailFacts = ReturnType<typeof detailFacts>;

function detailFacts(deps: RunDetailQueryDeps, runId: string) {
  const { row, authority } = requireCanonicalRun(deps, runId);
  const delegationWait = deps.authority.delegationWait?.(runId);
  const status = deriveRunStatus({ ...authority, delegationWait });
  const storedWorkflow = readStoredRunWorkflow(deps, authority);
  const workflowAvailable = storedWorkflow.state === "registered";
  const descriptorView = workflowAvailable ? deps.descriptors.resolve(authority.envelope.workflow) : undefined;
  const { readCheckpoints, checkpoints } = checkpointSource(deps, authority, runId, workflowAvailable);
  const { timeline, descriptorDrift, nativeRecords } = readDetailTimeline({ deps, authority, row, descriptorView,
    evidence: { listCheckpoints: readCheckpoints, listGateResults: () => readStoredGateRecords(deps, authority, storedWorkflow) } });
  return { deps, runId, row, authority, delegationWait, status, storedWorkflow, workflowAvailable, descriptorView,
    checkpoints, readCheckpoints, timeline, descriptorDrift, nativeRecords };
}

function reviewControls(facts: DetailFacts) {
  const { deps, runId, authority, workflowAvailable, descriptorView, status } = facts;
  const { canonical } = deps;
  const { lifecycle } = authority;
  const review = !workflowAvailable || canonical === undefined ? undefined : canonical.database.withAuthorityReadSnapshot(() => {
    const ocr = authority.envelope.workflow === "ocr" ? authority : hostedOcrRun(canonical.database.authority, authority);
    return ocr === undefined || endedUnfinished(authority) ? undefined : offeredOcrReview(canonical.database.authority, canonical.reader, ocr,
      id => canonical.descriptors.resolve(id));
  });
  const reviewAvailable = review !== undefined;
  const { filingAttempts, retryAvailable } = childRunControls(descriptorView === undefined ? undefined : canonical, authority);
  const childRetry = retryAvailable ? {
    key: "retry-child", label: "Retry", kind: "command", command: "retry", expectedVersion: authority.version,
    intent: "neutral", icon: "retry", placement: ["banner"],
  } : undefined;
  const surface = deps.projection.queueSurface(runId);
  const admission = deps.projection.admission(authority);
  const decision = runLevelDecision({ status, childRetryKey: filingAttempts === undefined ? childRetry?.key : undefined, paused: surface?.pauseControl?.state === "paused",
    stalled: lifecycle.state === "terminal" && lifecycle.outcome === "interrupted", rowActions: surface?.actions });
  return { review, reviewAvailable, filingAttempts, childRetry, admission, decision };
}

function detailControls(facts: DetailFacts, controls: ReturnType<typeof reviewControls>, eventCount: number) {
  const { deps, authority, workflowAvailable } = facts;
  const { review, childRetry, filingAttempts, decision } = controls;
  return {
    ...(review === undefined ? {} : { ocrRecordCount: review.revision.records.length }),
    ...(review === undefined || review.invalidatedCorrections.length === 0 ? {} : { ocrReviewChanges: review.invalidatedCorrections }),
    ...(childRetry === undefined ? {} : { childRetry }), ...(filingAttempts === undefined ? {} : { filingAttempts }),
    ...runDetailDecisions(deps, authority, workflowAvailable, decision),
    ...(authority.pause?.state === "paused" ? { pausedAt: authority.pause.pausedAt } : {}),
    ...((authority.claimGeneration !== 0 && eventCount > 0) || authority.pause?.state !== "paused" ? {}
      : { heldBeforeStart: { queuedAt: authority.envelope.enqueuedAt, pausedAt: authority.pause.pausedAt } }),
  };
}

export function buildRunDetail(
  deps: RunDetailQueryDeps,
  runId: string,
  captures?: RunCaptureAvailabilityWire,
): ServedRunProjection<RunDetailWire> {
  const facts = detailFacts(deps, runId);
  const { row, authority, workflowAvailable } = facts;
  const omittedSteps = [...new Set(
    (authority.envelope.stepOmissions ?? []).map((entry) => String(entry.step)),
  )].sort();
  const events = timelineEvents(facts);
  const gate = buildRunGate(deps, runId, row, authority);
  const outcome = detailOutcome(facts, omittedSteps);
  const cancellation = detailCancellation(facts);
  const controls = reviewControls(facts);
  const { admission, reviewAvailable } = controls;
  return serveRunProjection(RunDetailWireSchema, {
    runId,
    rowRevision: authority.version,
    ...detailControls(facts, controls, events.timelineWire.length),
    panelKind: panelKindOf(authority.envelope.shape, reviewAvailable),
    header: detailHeader(facts, admission),
    timeline: detailTimeline(facts, events),
    gate,
    outcome,
    ...(cancellation === undefined ? {} : { cancellation }),
    context: detailContext(facts),
    ...(captures === undefined ? {} : { captures }),
    ...(omittedSteps.length === 0 ? {} : { omittedSteps }),
    availableSections: availableSections(workflowAvailable, authority, deps.trust, { captures, review: reviewAvailable }),
  }, authority, id => deps.authority.getRun(id));
}

export { runLevelDecision } from "./run-detail-content.js";

export async function readRunDetailBody(deps: RunDetailQueryDeps, runId: string, signal?: AbortSignal, tab?: string): Promise<string> {
  const captures = await readRunCaptureAvailability(deps, runId, signal);
  return await requestRunRead(deps, { kind: "detail", runId, captures }, signal, tab)
    ?? JSON.stringify(buildRunDetail(deps, runId, captures));
}

export { readRunLogSearchBody, readRunSectionBody, readCommittedRunNotes, readRunPanels } from "./run-detail-reads.js";

export function readRunPanel(deps: RunDetailQueryDeps, runId: string, signal: AbortSignal) {
  return readPanel(readRunDetail, deps, runId, signal);
}

export async function readRunDetail(
  deps: RunDetailQueryDeps,
  runId: string,
  signal?: AbortSignal,
): Promise<RunDetailWire> {
  const captures = await readRunCaptureAvailability(deps, runId, signal);
  return buildRunDetail(deps, runId, captures);
}
