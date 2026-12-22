import { failureCodeFromTaskCode } from "../../../../models/failures/error-catalog.js";
import { StartPlanRequestSchema, type StartPlanRequest } from "../../../../models/dashboard/start-plan.js";
import { isSupersededOnboardingLookupFailure, RerunRefusedError, previewRerunWarnings } from "../../start/rerun.js";
import { sourceBrowserMode } from "../../start/rerun-values.js";
import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { readStoredFailureEvidence, readStoredRunTimeline, readStoredRunWorkflow } from "../stored-run-read.js";
import { FailureRetryWireSchema } from "../../../../models/dashboard/failure-display.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";
import { aggregateMemberRetryAvailable } from "../run-retry.js";
import { ocrChildRetryAvailable } from "../../lifecycle/ocr-review-authority.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import {
  FailureDetailWireSchema,
  RunDetailSectionResponseSchema,
  type FailureDetailWire,
  type RunDetailSectionResponse,
} from "../../../../models/dashboard/run-detail.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { projectDecision } from "../../decisions/project-decision.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { projectReceiptForOperator } from "../../../../models/trust/evidence.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { RunDetailQueryDeps, RunDetailTrustDeps } from "../run-detail-types.js";
import { requireTrustRun, assertTrustEvidenceIdentity } from "../../trust/run-reader.js";
import { availableSections, runWorkflowAvailable } from "./availability.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/projection.js";
import { finishedEmergencyContactFilingAncestors } from "../../../storage/sqlite/emergency-contact-filing-retry.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";
import { failureDetailWire } from "./failure-evidence.js";
import { failureDisplayFacts } from "./failure-progress.js";

export type ReceiptFailureSection = "receipt" | "failure";

export function buildReceiptFailureSection(
  deps: RunDetailQueryDeps,
  runId: string,
  section: ReceiptFailureSection,
): RunDetailSectionResponse {
  const authority = requireTrustRun(deps.runReader, runId);
  const registered = runWorkflowAvailable(deps, authority);
  const served = availableSections(registered, authority, deps.trust);
  if (!served.includes(section)) {
    if (section === "receipt") {
      return RunDetailSectionResponseSchema.parse({
        section,
        payload: { state: "missing", reason: registered ? receiptAbsenceReason(authority, deps.trust) : UNAVAILABLE_WORKFLOW_LABEL },
      });
    }
    return RunDetailSectionResponseSchema.parse({
      section,
      payload: {
        state: "missing",
        reason: deps.trust === undefined
          ? "this composition wires no trust service, so the structured failure record cannot be read"
          : "this run holds no structured failure record",
      },
    });
  }
  const trust = deps.trust;
  if (trust === undefined) {
    throw new Error(`section ${section} was advertised for run ${runId} without a trust service`);
  }

  if (section === "receipt") {
    const storedReceipt = trust.ensureReceipt(runId);
    assertTrustEvidenceIdentity(authority, storedReceipt, "receipt");
    const receipt = projectReceiptForOperator(storedReceipt);
    return RunDetailSectionResponseSchema.parse({
      section,
      payload: { state: "available", value: receipt.value },
    });
  }

  return failureSection(deps, runId, authority, trust);
}

function failureSection(deps: RunDetailQueryDeps, runId: string, authority: RunRecord, trust: RunDetailTrustDeps) {
  if (authority.lifecycle.state !== "terminal" || authority.lifecycle.outcome !== "failed"
    || authority.lifecycle.failureId === undefined) {
    throw new Error(`run ${runId} advertises a failure section without a terminal failure record`);
  }
  const { failureId } = authority.lifecycle;
  const failure = trust.getFailure(failureId);
  if (failure === undefined) {
    throw new Error(
      `run ${runId} terminalized failed against failure ${failureId}, which authority does not hold`,
    );
  }
  assertTrustEvidenceIdentity(authority, failure, "failure");
  if (failure.failureId !== failureId) throw new Error(`TRUST_EVIDENCE_IDENTITY_MISMATCH: failure ${failureId}`);
  const { records, event, native } = failureEvents(deps, authority, failure, runId);
  const recovery = failureRecovery(deps, authority, failure);
  const value = FailureDetailWireSchema.parse(readStoredFailureEvidence(FailureDetailWireSchema.parse({ ...native,
    ...recovery, ...failureDetailWire(
      runId,
      failure,
      trust,
      { protectedInput: retainedRunProtectedBindings(authority).length > 0, captures: deps.captures },
    ), display: failureDisplayFacts(deps, authority, failure, event === undefined ? records : records.filter(record => record.cursor < event.cursor)),
    retry: "recovery" in recovery ? undefined : failureRetry(deps, authority, failure),
  }), readStoredRunWorkflow(deps, authority)));
  return RunDetailSectionResponseSchema.parse({
    section: "failure",
    payload: { state: "available", value: { ...value, decision: failureDecision(value) } },
  });
}

function failureEvents(deps: RunDetailQueryDeps, authority: RunRecord, failure: FailureRecord, runId: string) {
  const { failureId } = failure;
  const records = readStoredRunTimeline(deps, authority);
  const events = records.filter(record =>
    record.payload.kind === "span" && record.payload.event.t === "span.ended"
    && record.payload.event.kind === "run" && record.payload.event.failureId === failureId);
  if (events.length > 1) throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_DUPLICATE");
  const event = events[0];
  const source = event?.payload.kind === "span" && "runId" in event.payload.event ? event.payload.event : undefined;
  if (source !== undefined && (source.traceId !== failure.traceId || source.attempt !== failure.attempt)) {
    throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_MISMATCH");
  }
  const native = source === undefined || event === undefined ? {} : { native: {
    eventId: event.eventId, order: event.cursor, runId, attempt: failure.attempt,
    traceId: failure.traceId, spanPath: source.spanPath,
    ...(failure.nodeId === undefined ? {} : { nodeId: failure.nodeId }),
  } };
  return { records, event, native };
}

export function failureDecision(failure: FailureDetailWire): RunDecisionWire {
  const annotate = { via: "command" as const, family: "failure-resolution", type: "annotate-failure" };
  const resolvable = failure.resolution?.capture.resolution.status === "unresolved";
  const recovery = failure.recovery;
  if (recovery !== undefined) {
    const { correction, retry } = recovery;
    return projectDecision("correct-value", [
      { id: "retry-with-value", send: { via: "start-plan" }, label: correction.actionLabel, confirm: recovery.confirm,
        input: { kind: "text", label: correction.label, ...(correction.placeholder === undefined ? {} : { placeholder: correction.placeholder }), ...(correction.pattern === undefined ? {} : { pattern: correction.pattern }), ...(recovery.prefill === undefined ? {} : { prefill: recovery.prefill }) } },
      { id: "check-again", send: { via: "action", actionKey: retry.key }, ...(retry.kind === "command" && retry.confirm !== undefined ? { confirm: retry.confirm } : {}) },
    ]);
  }
  if (failure.writeState === "committed" || failure.writeState === "verified") {
    return projectDecision("failed-after-write", resolvable ? [{ id: "mark-as-failed", send: annotate }] : []);
  }
  return projectDecision("failed-retryable", failure.retry === undefined ? []
    : [{ id: "retry", send: { via: "action", actionKey: failure.retry.key } }]);
}

function failureRetry(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord): FailureDetailWire["retry"] {
  const canonical = deps.canonical;
  if (canonical === undefined || failure.writeState !== "not-attempted") return undefined;
  return canonical.database.withAuthorityReadSnapshot(() => {
    const repositories = canonical.database.authority;
    if (finishedEmergencyContactFilingAncestors(repositories, run) !== undefined) return undefined;
    const descriptor = canonical.descriptors.resolve(run.envelope.workflow), source = canonical.reader.read(run.envelope.runId);
    if (descriptor === undefined || hasRunDescriptorDrift(run, descriptor)
      || source.state !== "present" || source.disposition !== "live"
      || run.input.parsed?.value === undefined || repositories.runs.admission().state !== "open"
      || repositories.writeIntents.listByRun(run.envelope.runId).length > 0) return undefined;
    if (isSupersededOnboardingLookupFailure(repositories, source.run)) return undefined;
    if (descriptor.enqueue === "reject-active" && repositories.runs.listByItem({ workflow: run.envelope.workflow, itemId: run.envelope.itemId })
      .some(attempt => attempt.envelope.runId !== run.envelope.runId && attempt.lifecycle.state !== "terminal")) return undefined;
    if (!failureRetryAllowedByParent(repositories, canonical, run)) return undefined;
    return FailureRetryWireSchema.parse({ key: "retry-failed-step", label: "Retry step", kind: "command", command: "retry",
      expectedVersion: run.version, intent: "neutral", icon: "retry", placement: ["banner"] });
  });
}

function failureRetryAllowedByParent(repositories: AuthorityRepositories, canonical: NonNullable<RunDetailQueryDeps["canonical"]>, run: RunRecord) {
  if (run.envelope.parent === undefined) return true;
  const resolve = (workflowId: string) => canonical.descriptors.resolve(workflowId);
  return ocrChildRetryAvailable(repositories, canonical.reader, run, resolve)
    || aggregateMemberRetryAvailable(repositories, canonical.reader, run, resolve);
}

export function failureRecovery(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord): object {
  const canonical = deps.canonical;
  const descriptor = canonical?.descriptors.resolve(run.envelope.workflow);
  const correction = descriptor?.failureCorrections?.find(entry => entry.nodeId === failure.nodeId && failureCodeFromTaskCode(entry.code) === failure.code);
  if (canonical === undefined || descriptor === undefined || correction === undefined || failure.writeState !== "not-attempted"
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint || descriptor.version !== run.envelope.descriptorVersion) return {};
  const request = correctionStartRequest(canonical, descriptor, run, { failureCorrection: { failureId: failure.failureId, inputField: correction.inputField } });
  if (request === undefined) return {};
  const rejected = correction.displaySafe === true ? (run.input.parsed.value as Record<string, unknown> | null)?.[correction.inputField] : undefined;
  return { recovery: { correction, expectedVersion: run.version, ...(typeof rejected === "string" && rejected !== "" ? { prefill: rejected } : {}),
    retry: { kind: "command", command: "retry", key: "check-again", label: "Check again", intent: "neutral", placement: ["banner"], expectedVersion: run.version,
      confirm: { title: "Check again", body: "Retries from the saved checkpoints.", confirmLabel: "Check again", tone: "neutral" } },
    confirm: { title: correction.actionLabel, body: "Relay checks the value first; identity still needs approval.", confirmLabel: correction.actionLabel, tone: "neutral" },
    request } };
}

export function correctionStartRequest(canonical: NonNullable<RunDetailQueryDeps["canonical"]>, descriptor: AnyWorkflowDescriptor, run: RunRecord,
  correction: Readonly<{ failureCorrection: { failureId: string; inputField: string } }> | Readonly<{ gateCorrection: { gateId: string; inputField: string } }>): StartPlanRequest | undefined {
  const source = { runId: run.envelope.runId, expectedVersion: run.version, intent: "rerun" as const,
    selectedStepKeys: descriptor.timeline.filter(step => !run.envelope.stepOmissions?.some(omission => omission.step === step.key)).map(step => step.key),
    ...correction };
  try {
    const warnings = canonical.database.withAuthorityReadSnapshot(() => previewRerunWarnings(canonical.database.authority, descriptor, source));
    if (warnings.warnings.length > 0) return undefined;
  } catch (error) {
    if (error instanceof RerunRefusedError) return undefined;
    throw error;
  }
  const browserMode = sourceBrowserMode(canonical.database.authority, run);
  if (browserMode === undefined) return undefined;
  return StartPlanRequestSchema.parse({ workflowId: descriptor.id, rerunSource: source, submissions: [{}],
    selectedStepKeys: source.selectedStepKeys, dryRun: run.envelope.dryRun, browserMode,
    captureBrowserScreenshots: run.envelope.captureBrowserScreenshots ?? false, priority: run.envelope.priority,
    ...(run.envelope.requestedInstance === undefined ? {} : { requestedInstance: run.envelope.requestedInstance }) });
}

function receiptAbsenceReason(authority: RunRecord, trust?: RunDetailTrustDeps): string {
  if (trust === undefined) {
    return "this composition wires no trust service, so no receipt can be derived";
  }
  const { lifecycle } = authority;
  if (lifecycle.state !== "terminal") {
    return `run is ${lifecycle.state}; a receipt states a settled verdict and this run has none yet`;
  }
  if (trust.receiptAvailable?.(authority.envelope.runId) === false) return "The imported backup has no receipt for this run.";
  return "run was interrupted; ref write-safety recovery will requeue or settle it before a receipt can name a verdict";
}
