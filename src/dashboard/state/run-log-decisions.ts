import { projectFailureDisplay } from "../../models/dashboard/failure-display.js";
import type { FailureDetailWire, IdentityGateDetailWire, NativeRunEventWire, ParkedWriteDetailWire, RunDetailSectionResponse, RunDetailWire } from "../../models/dashboard/run-detail.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure, operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { I9ReadSection2Signer } from "../../models/systems/i9/read-section2-signer.js";
import { onboardingI9LookupClassification } from "../../models/workflows/onboarding/read-i9-lookup.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { formatTimeWithSeconds } from "../lib/date-format.js";
import { failureCardFacts, type LogDecision } from "../surfaces/run-detail/logs/log-decision-model.js";
import { workbookReferenceChoiceId, workbookReferenceLogDecision, workbookReferenceTimelineEvent, workbookWriteLogStep, type WorkbookReferenceChoice } from "../surfaces/run-detail/logs/workbook-write-model.js";
import { plainStepLabel } from "./log-display.js";
import { gateTimelineOwner, matchesOpenGateEvent, requireNative, requireOrder, type TimelineEvent } from "./run-log-identity.js";
import { failureScreenshotReason, writeStateNote } from "./run-log-notes.js";
import type { PlacedStep } from "./run-log-rows.js";

const gateJoined = ({ gate }: RunDetailWire): boolean => gate.state === "open" && gate.nodeId !== undefined;
const capturesRead = ({ captures }: RunDetailWire): boolean => captures !== undefined && captures.state !== "error";

export function gateOpen(detail: RunDetailWire): boolean {
  return gateJoined(detail) && capturesRead(detail);
}

export function timelineGateDecision(detail: RunDetailWire, events: readonly TimelineEvent[]) {
  const { gate } = detail;
  if (gate.state === "absent" || gate.nodeId === undefined) return undefined;
  const decision: LogDecision | undefined = gate.state === "open"
    ? gate.decision === undefined ? undefined : { state: "review", title: gate.decision.title, served: gate.decision }
    : gate.answer === undefined || gate.answer.at !== gate.resolvedAt
      ? undefined : { state: "review", title: plainStepLabel(gate.label), answered: gate.answer };
  if (decision === undefined) return undefined;
  const matches = events.filter(event => gate.state === "open" ? matchesOpenGateEvent(detail, event)
    : event.state === "done" && event.at === gate.resolvedAt && requireNative(event.native).nodeId === gate.nodeId);
  const [event] = matches;
  return matches.length === 1 ? { event, id: gate.gateId, title: plainStepLabel(gate.label), decision } : undefined;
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
    writeKey: `${id}/${write.generation}/${write.runAttempt}`, attempt: write.runAttempt, checkId: write.lastCheck?.commandId,
    ...(write.decision === undefined || detail.header.workflowUnavailable === true ? {} : { served: write.decision }),
    ...(write.decision?.answer === undefined ? {} : { answered: write.decision.answer }) };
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
  return I9ReadSection2Signer.errorCodes.some(code =>
    observation === `${operatorFailureSentence(code)}${NO_PROFILE_CREATED}`) ? observation : undefined;
}

export function unansweredParkedWrite(detail: RunDetailWire, sections: readonly RunDetailSectionResponse[]): NativeRunEventWire | undefined {
  if (detail.header.status !== "blocked") return undefined;
  const parked = sections.find(section => section.section === "parked-write");
  return parked === undefined || parked.payload.decision?.answer !== undefined ? undefined : requireNative(parked.payload.native);
}

function settledSaveStep({ id, order, decision: served }: NonNullable<RunDetailWire["settledSaveDecisions"]>[number]): PlacedStep[] {
  const { answer, title, options } = served;
  if (answer === undefined) return [];
  const time = formatTimeWithSeconds(answer.at);
  const message = options.find(option => option.id === answer.optionId)?.hint;
  const decision: LogDecision = { title, state: "resolved", ...(message === undefined ? {} : { message }), answered: answer };
  return [{ step: { id, time, title: "Save answered", entries: [{ kind: "decision", id, time, decision }] }, order }];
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

const failureTitle = (failure: FailureDetailWire): string => failure.display?.title ?? projectFailureDisplay(failure).title;

function failedEventId(failure: FailureDetailWire, { timeline }: RunDetailWire): string[] {
  const { nodeId } = requireNative(failure.native), title = plainStepLabel(failureTitle(failure));
  const named = timeline.events.findLast(event => event.state === "failed" && requireNative(event.native).nodeId === nodeId && plainStepLabel(event.label) === title);
  return named === undefined ? [] : [requireNative(named.native).eventId];
}

function failureStep(failure: FailureDetailWire, detail: RunDetailWire): PlacedStep {
  const { order, nodeId } = requireNative(failure.native);
  const id = failure.failureId, time = formatTimeWithSeconds(failure.occurredAt);
  const title = failureTitle(failure);
  return { step: { id, time, title, entries: [{ kind: "decision", id, time, decision: failureDecision(failure, detail, title) }] }, order, nodeId };
}

function identityDecision(gate: IdentityGateDetailWire, detail: RunDetailWire): LogDecision {
  const [person] = gate.options;
  const served = gateOpen(detail) ? gate.decision : undefined;
  return { title: served === undefined ? plainStepLabel(gate.label) : served.title, state: "review", message: gate.reason,
    comparison: gate.comparisons.map(comparison => ({ label: comparison.label, expected: comparison.request, observed: comparison.ucpath })),
    ...(person === undefined ? {} : { field: { label: "Approving employee", value: `${person.displayName} · ${directIdentifierDisplay(person.maskedEid)}`, outcome: person.origin } }),
    ...(served === undefined ? {} : { served }),
    ...(gateJoined(detail) && !capturesRead(detail) ? { unavailableCapture: "Screenshot unavailable." } : {}),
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
  return [...sections.flatMap(section => sectionSteps(section, detail)),
    ...(detail.settledSaveDecisions ?? []).flatMap(settledSaveStep)];
}

export function decisionEventIds(detail: RunDetailWire, sections: readonly RunDetailSectionResponse[]): ReadonlySet<string> {
  return new Set(sections.flatMap((section): string[] => {
    if (section.section === "workbook-writes") return (section.payload.referenceChoices ?? []).map(choice => choice.native.eventId);
    if (section.section === "failure" && section.payload.state === "available") return failedEventId(section.payload.value, detail);
    const owner = section.section === "identity-gate" && section.payload.state === "available" ? gateTimelineOwner(detail, section.payload.value) : undefined;
    return owner?.native === undefined ? [] : [owner.native.eventId];
  }));
}
