import { projectFailureDisplay } from "../../models/dashboard/failure-display.js";
import type { FailureDetailWire, IdentityGateDetailWire, ParkedWriteDetailWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { onboardingI9LookupClassification } from "../../models/workflows/onboarding/read-i9-lookup.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { formatTimeWithSeconds } from "../lib/date-format.js";
import { identityCeremonyFor } from "../surfaces/run-detail/identity/identity-ceremony.js";
import { failureCardFacts, type LogDecision } from "../surfaces/run-detail/logs/log-decision-model.js";
import { workbookReferenceChoiceId, workbookReferenceLogDecision, workbookReferenceTimelineEvent, workbookWriteLogStep, type WorkbookReferenceChoice } from "../surfaces/run-detail/logs/workbook-write-model.js";
import { plainStepLabel } from "./log-display.js";
import { gateTimelineOwner, requireNative, requireOrder } from "./run-log-identity.js";
import { failureScreenshotReason, writeStateNote } from "./run-log-notes.js";
import type { PlacedStep } from "./run-log-rows.js";

export function gateOpen(detail: RunDetailWire): boolean {
  return detail.gate.state === "open" && detail.gate.nodeId !== undefined && detail.captures !== undefined && detail.captures.state !== "error";
}

function referenceStep(choice: WorkbookReferenceChoice, detail: RunDetailWire): PlacedStep {
  const id = workbookReferenceChoiceId(choice), event = workbookReferenceTimelineEvent(choice, detail);
  const time = choice.resolution.state === "resolved" ? formatTimeWithSeconds(choice.resolution.resolvedAt) : event === undefined ? "—" : formatTimeWithSeconds(event.at);
  return { step: { id, time, title: "Look up in roster", entries: [{ kind: "decision", id, time, decision: workbookReferenceLogDecision(choice) }] },
    order: choice.native.order, nodeId: event?.native?.nodeId ?? choice.native.nodeId };
}

function parkedWriteStep(write: ParkedWriteDetailWire, detail: RunDetailWire): PlacedStep {
  const { order, nodeId } = requireNative(write.native);
  const id = write.writeIntentId, time = formatTimeWithSeconds(write.parkedAt);
  const message = write.lastCheck === undefined ? write.parkedMessage
    : formatErrorCatalogFailure(createErrorCatalogFailure(write.lastCheck.code, {})).text;
  const decision: LogDecision = { title: write.decision?.title ?? "Write parked", state: "parked", message,
    ...(write.decision === undefined || detail.header.workflowUnavailable === true ? {} : { served: write.decision }) };
  return { step: { id, time, title: "Write parked", system: write.system, entries: [{ kind: "decision", id, time, decision }] }, order, nodeId };
}

const NO_PROFILE_CREATED = " No profile was created.";

function failureObservation(failure: FailureDetailWire, detail: RunDetailWire): string | undefined {
  const observation = failure.display?.observation;
  if (failure.code === "CRM_SIGN_IN_FAILED") return observation;
  if (!onboardingI9LookupClassification.matchesFailure(failure)
    || !onboardingI9LookupClassification.matchesParentWorkflow(failure.workflowId)
    || detail.header.workflowId !== failure.workflowId || detail.header.workflowUnavailable === true
    || detail.header.status !== "failed" || detail.header.traceId !== failure.traceId
    || failure.writeState !== "not-attempted") return undefined;
  return ["I9_AUDIT_INCONCLUSIVE", "I9_SEARCH_INCOMPLETE_RECORD"].some(code =>
    observation === `${operatorFailureSentence(code)}${NO_PROFILE_CREATED}`) ? observation : undefined;
}

function failureDecision(failure: FailureDetailWire, detail: RunDetailWire, title: string): LogDecision {
  const noScreenshot = failureScreenshotReason(failure);
  const observation = failureObservation(failure, detail);
  const unresolvedLookup = failure.code === "ONBOARDING_I9_LOOKUP_UNRESOLVED";
  const catalogMessage = operatorFailureSentence(failure.code);
  const message = unresolvedLookup && failure.writeState !== "not-attempted"
    ? catalogMessage.replace(NO_PROFILE_CREATED, "") : observation ?? catalogMessage;
  const writeNote = unresolvedLookup && failure.writeState === "not-attempted"
    ? "No changes were made by this step." : writeStateNote(failure.writeState);
  return { title, state: failure.writeState === "unknown" && failure.code !== "RUN_READ_BACK_FAILED" ? "unconfirmed" : "failed",
    message, ...failureCardFacts(failure.display),
    ...(failure.writeState === "not-attempted" ? { footer: writeNote } : { caution: writeNote }),
    ...(noScreenshot === undefined ? {} : { unavailableCapture: noScreenshot }),
    ...(failure.decision === undefined ? {} : { served: failure.decision }) };
}

function failureStep(failure: FailureDetailWire, detail: RunDetailWire): PlacedStep {
  const { order, nodeId } = requireNative(failure.native);
  const id = failure.failureId, time = formatTimeWithSeconds(failure.occurredAt);
  const title = failure.display?.title ?? projectFailureDisplay(failure).title;
  return { step: { id, time, title, entries: [{ kind: "decision", id, time, decision: failureDecision(failure, detail, title) }] }, order, nodeId };
}

function identityDecision(gate: IdentityGateDetailWire, detail: RunDetailWire): LogDecision {
  const ceremony = identityCeremonyFor(gate);
  const served = gateOpen(detail) ? gate.decision : undefined;
  return { title: served === undefined ? plainStepLabel(gate.label) : served.title, state: "review", message: gate.reason,
    comparison: gate.comparisons.map(comparison => ({ label: comparison.label, expected: comparison.request, observed: comparison.ucpath })),
    ...(ceremony.kind === "confirm" ? { field: { label: "Approving employee", value: `${ceremony.option.displayName} · ${directIdentifierDisplay(ceremony.option.maskedEid)}`,
      outcome: ceremony.option.origin } } : {}),
    ...(served === undefined ? {} : { served }),
    ...(detail.gate.state === "resolved" && detail.gate.answer !== undefined ? { answered: detail.gate.answer } : {}) };
}

function identityGateStep(gate: IdentityGateDetailWire, detail: RunDetailWire): PlacedStep {
  const id = gate.gateRef, time = formatTimeWithSeconds(gate.parkedAt);
  return { step: { id, time, title: plainStepLabel(gate.label), entries: [{ kind: "decision", id, time, decision: identityDecision(gate, detail) }] },
    order: requireOrder(gate.order), nodeId: gateTimelineOwner(detail, gate)?.native?.nodeId ?? (detail.gate.state === "open" ? detail.gate.nodeId : undefined) };
}

function sectionSteps(section: RunDetailSectionResponse, detail: RunDetailWire): PlacedStep[] {
  if (section.section === "workbook-writes") return [
    ...section.payload.operations.map(operation => ({ step: workbookWriteLogStep(operation), order: operation.native.order })),
    ...(section.payload.referenceChoices ?? []).map(choice => referenceStep(choice, detail)),
  ];
  if (section.section === "parked-write") return [parkedWriteStep(section.payload, detail)];
  if (section.section === "failure" && section.payload.state === "available") return [failureStep(section.payload.value, detail)];
  if (section.section === "identity-gate" && section.payload.state === "available") return [identityGateStep(section.payload.value, detail)];
  return [];
}

export function decisionSteps(detail: RunDetailWire, sections: readonly RunDetailSectionResponse[]): PlacedStep[] {
  return sections.flatMap(section => sectionSteps(section, detail));
}

export function decisionEventIds(detail: RunDetailWire, sections: readonly RunDetailSectionResponse[]): ReadonlySet<string> {
  return new Set(sections.flatMap((section): string[] => {
    if (section.section === "workbook-writes") return (section.payload.referenceChoices ?? []).map(choice => choice.native.eventId);
    const owner = section.section === "identity-gate" && section.payload.state === "available" ? gateTimelineOwner(detail, section.payload.value) : undefined;
    return owner?.native === undefined ? [] : [owner.native.eventId];
  }));
}
