import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { projectFailureDisplay } from "../../../../models/dashboard/failure-display.js";
import type { FailureDisplaySchema } from "../../../../models/dashboard/failure-display.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import { projectObservedOperatorFields } from "../run-logs.js";
import { hasRunDescriptorDrift } from "../run-timeline-compatibility.js";
import { nodeIdOfTaskSpanPath } from "../../lifecycle/support.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { z } from "zod";
import { projectFailureForOperator, type FailureRecord } from "../../../../models/trust/failure.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { assertTrustEvidenceIdentity } from "../../trust/run-reader.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { onboardingI9LookupClassification } from "../../../../models/workflows/onboarding/read-i9-lookup.js";
import { I9ReadSection2Signer } from "../../../../models/systems/i9/read-section2-signer.js";
import { isAuthorityInspectionIntegrityFailure } from "../../../storage/sqlite/authority-errors.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";

function failureSpan(record: TimelineEventRecord, failure: FailureRecord) {
  if (Date.parse(record.occurredAt) > Date.parse(failure.occurredAt)) return undefined;
  const payload = record.payload;
  if (payload.kind !== "span" && payload.kind !== "note") return undefined;
  const identity = payload.kind === "span" ? payload.event : payload.note;
  if (!("runId" in identity) || identity.attempt !== failure.attempt) return undefined;
  if (identity.traceId !== failure.traceId) throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_MISMATCH");
  if (payload.kind !== "span") return undefined;
  const event = payload.event;
  return event;
}

type Observation = Extract<NonNullable<ReturnType<typeof failureSpan>>, { t: "data.observed" }>;
type Display = z.infer<typeof FailureDisplaySchema>;
type ProgressContext = {
  descriptor: ReturnType<RunDetailQueryDeps["descriptors"]["resolve"]>;
  historical: boolean;
  protectedInput: boolean;
};
const unverifiedI9Observation = { state: "unverified" } as const;

function observedProgress(event: Observation, failure: FailureRecord,
  { descriptor, historical, protectedInput }: ProgressContext,
  progress: { lastCompleted?: string; field?: Display["field"] }) {
  if (Date.parse(event.observedAt) > Date.parse(failure.occurredAt)) return;
  if (event.nodeId !== nodeIdOfTaskSpanPath(event.spanPath)) throw new LogIdentityRefusedError("RUN_LOG_FAILURE_NATIVE_IDENTITY_MISMATCH");
  const origin = descriptor?.dataOrigins?.find(entry => entry.nodeId === event.nodeId && entry.taskId === event.taskId);
  const fields = historical ? origin?.operatorFields?.filter(field => field.display === undefined) : origin?.operatorFields;
  for (const observed of projectObservedOperatorFields(event, fields)) {
    const outcome = observedOutcome(observed, event, failure);
    if (outcome === undefined) continue;
    progress.lastCompleted = `${outcome} ${observed.label}`;
    if (!protectedInput && observed.point.values.every(value => value.state === "allowed")) {
      progress.field = { label: observed.label, value: observed.value, outcome };
    }
  }
}

function observedOutcome(observed: ReturnType<typeof projectObservedOperatorFields>[number], event: Observation, failure: FailureRecord) {
  return observed.direction === "read" ? "Read"
    : observed.direction === "write" && observed.point.field === "emplId"
      && event.taskId === "ucpath/read-paypath-position" && event.taskId === failure.taskId
      && event.nodeId === failure.nodeId && failure.code === "UNEXPECTED_PAGE_STATE" ? "Provided" : undefined;
}

export function failureDisplayFacts(deps: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord,
  records: readonly TimelineEventRecord[]): z.infer<typeof FailureDisplaySchema> {
  const descriptor = deps.descriptors.resolve(run.envelope.workflow);
  const historical = hasRunDescriptorDrift(run, descriptor);
  const labels = new Map(descriptor?.timeline?.flatMap(step => step.nodes.map(node => [node.id, node.label] as const)));
  const title = failure.nodeId === undefined ? undefined : labels.get(failure.nodeId);
  const protectedInput = retainedRunProtectedBindings(run).length > 0;
  const projected = projectFailureForOperator(failure, protectedInput);
  const delegated = delegatedI9Observation(deps, run, failure);
  const observation = delegated?.state === "unverified"
    ? `${projected.summary} The delegated I-9 lookup reason could not be verified.`
    : delegated?.text ?? projected.summary;
  const display = { ...projectFailureDisplay(projected), ...(title === undefined ? {} : { title }), observation };
  const progress = timelineProgress(records, failure, labels, { descriptor, historical, protectedInput });
  return { ...display, ...(title === undefined ? {} : { attemptedAction: title }), ...progress };
}

function timelineProgress(records: readonly TimelineEventRecord[], failure: FailureRecord,
  labels: ReadonlyMap<string, string>, context: ProgressContext) {
  const progress: { lastCompleted?: string; field?: Display["field"] } = {};
  for (const record of records) {
    const event = failureSpan(record, failure);
    if (event === undefined) continue;
    if (event.t === "span.ended" && event.kind === "task" && event.outcome === "done") {
      const nodeId = nodeIdOfTaskSpanPath(event.spanPath);
      const label = nodeId === undefined ? undefined : labels.get(nodeId);
      if (label !== undefined) progress.lastCompleted = label;
    } else if (event.t === "data.observed") {
      observedProgress(event, failure, context, progress);
    }
  }
  return progress;
}

function delegatedI9Observation({ canonical }: RunDetailQueryDeps, run: RunRecord, failure: FailureRecord) {
  if (canonical === undefined || !onboardingI9LookupClassification.matchesParentWorkflow(failure.workflowId)
    || !onboardingI9LookupClassification.matchesFailure(failure)) return undefined;
  return canonical.database.withAuthorityReadSnapshot(() => {
    const authority = canonical.database.authority;
    if (authority.runs.get(run.envelope.runId) === undefined) return undefined;
    let groups: ReturnType<AuthorityRepositories["dependencies"]["groups"]>;
    try {
      groups = authority.dependencies.groups(run.envelope.runId);
    } catch (error) {
      if (!isDelegatedTerminalProofRefusal(error)) throw error;
      return unverifiedI9Observation;
    }
    const lookup = groups.find(({ group }) => onboardingI9LookupClassification.matchesInvocation(group.invocation));
    if (lookup === undefined) return unverifiedI9Observation;
    const child = lookup.group.children[0]?.terminal?.run;
    if (lookup.group.children.length !== 1 || child === undefined
      || !onboardingI9LookupClassification.matchesChildWorkflow(child.envelope.workflow)
      || child.lifecycle.state !== "terminal" || child.lifecycle.outcome !== "failed") return unverifiedI9Observation;
    return i9FailureObservation(child, child.lifecycle.failureId, authority.failures, failure);
  });
}

function isDelegatedTerminalProofRefusal(error: unknown): boolean {
  return error instanceof Error && (error.message === "delegation-group-incomplete"
    || error.message === "delegation-child-terminal-evidence-unavailable"
    || error.message === "delegation-child-terminal-evidence-mismatch"
    || (error.message === "terminal-failure-result-mismatch" && isAuthorityInspectionIntegrityFailure(error)));
}

function i9FailureObservation(child: RunRecord, failureId: string | undefined,
  failures: AuthorityRepositories["failures"], parentFailure: FailureRecord) {
  if (failureId === undefined) return unverifiedI9Observation;
  const failed = failures.get(failureId);
  if (failed === undefined || failed.failureId !== failureId) return unverifiedI9Observation;
  try {
    assertTrustEvidenceIdentity(child, failed, "delegated I-9 lookup failure");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("TRUST_EVIDENCE_IDENTITY_MISMATCH: ")) throw error;
    return unverifiedI9Observation;
  }
  if (Date.parse(failed.occurredAt) > Date.parse(parentFailure.occurredAt) || failed.taskId !== I9ReadSection2Signer.id) {
    return unverifiedI9Observation;
  }
  const signerCode = I9ReadSection2Signer.errorCodes.find(candidate => candidate === failed.code);
  return signerCode === undefined
    ? unverifiedI9Observation
    : { state: "verified", text: `${operatorFailureSentence(signerCode)} No profile was created.` } as const;
}
