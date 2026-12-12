import type { TimelineEventRecord } from "../../models/events/timeline.js";
import { readTimelineRecords } from "../storage/events/timeline-reader.js";
import { authenticateRootRun } from "../storage/sqlite/delegation-root-authority.js";
import { validateNativeLifecycleRequest } from "../storage/sqlite/native-lifecycle-request.js";
import { CanonicalWorkerTransitionRequestSchema } from "../storage/sqlite/run-store-contracts.js";
import { parseCanonicalInputSnapshot } from "../../models/workflow/canonical-input.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { NativeRunEventWireSchema } from "../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveStableUuid, lifecycleCommandId } from "../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { OnboardingCanonicalInput, OnboardingCanonicalValueSchema } from "../../models/workflows/onboarding/input.js";
import { ONBOARDING_ROSTER_GATE_ID, ONBOARDING_ROSTER_TYPE_ID } from "../../models/workflows/onboarding/roster.js";
import { bindOnboardingRosterSources } from "../../rules/onboarding/roster.js";
import { references } from "./workbook-references.js";

export function onboardingReference(run: RunRecord) {
  if (run.envelope.workflow !== "onboarding") throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const input = parseCanonicalInputSnapshot(OnboardingCanonicalInput, run.input.parsed);
  const roster = OnboardingCanonicalValueSchema.parse(input).roster;
  const group = references(run).filter(reference => reference.value.request.typeId === ONBOARDING_ROSTER_TYPE_ID);
  if (group.length === 0) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const binding = roster.state === "resolved" ? roster.row.binding : roster.binding;
  const rebound = bindOnboardingRosterSources(group.map(reference => reference.bound), input.email, binding.capturedAt);
  const historicalChoice = run.envelope.descriptorVersion < 4 && roster.state === "resolve-required"
    && roster.reason === "row-ambiguous" && rebound.copies.length > 0
    && canonicalJsonStringify(rebound.anchor) === canonicalJsonStringify(roster.binding);
  if (!historicalChoice && canonicalJsonStringify(rebound.roster) !== canonicalJsonStringify(roster)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const reference = group.find(candidate => candidate.digest === binding.referenceDigest) ?? group[0];
  return { roster, reference, group, binding, copies: historicalChoice ? [] : rebound.copies };
}

export function referenceNative(run: RunRecord, record: TimelineEventRecord | undefined) {
  const event = record?.payload.kind === "span" ? record.payload.event : undefined;
  if (record === undefined || record.source.kind !== "native" || record.scope.kind !== "run"
    || record.scope.runId !== run.envelope.runId || record.workflow !== run.envelope.workflow
    || event === undefined || !("runId" in event)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const checkSpan = () => {
    if (event.runId !== run.envelope.runId || event.workflow !== run.envelope.workflow || event.traceId !== run.envelope.traceId
      || event.attempt > run.envelope.attempt || event.spanPath !== run.envelope.traceId
      || record.occurredAt !== event.ts) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  };
  checkSpan();
  return NativeRunEventWireSchema.parse({ eventId: record.eventId, order: record.cursor, runId: event.runId,
    attempt: event.attempt, traceId: event.traceId, spanPath: event.spanPath });
}

export function queuedReferenceNative(repositories: AuthorityRepositories, run: RunRecord) {
  const authority = authenticateRootRun(repositories, run);
  const records = readTimelineRecords(repositories.timelineEvents, 0, run.envelope.runId).records
    .filter(record => record.payload.kind === "span" && record.payload.event.t === "run.queued");
  const record = records[0];
  const event = record?.payload.kind === "span" && record.payload.event.t === "run.queued" ? record.payload.event : undefined;
  const id = deriveStableUuid("timeline-span-singleton", canonicalJsonStringify({ scope: { kind: "run", runId: run.envelope.runId },
    attempt: run.envelope.attempt, spanPath: run.envelope.traceId, type: "run.queued" }));
  if (records.length !== 1 || record?.eventId !== id || event === undefined || event.ts !== run.envelope.enqueuedAt) {
    throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  }
  const checkSnapshot = () => {
    if (event.attempt !== run.envelope.attempt || event.itemId !== run.envelope.itemId
      || event.actorId !== authority.command.requestedBy || event.descriptorVersion !== run.envelope.descriptorVersion
      || event.contractFingerprint !== run.envelope.contractFingerprint || event.configFingerprint !== run.envelope.configFingerprint
      || event.configSnapshotId !== run.envelope.configSnapshotId
      || canonicalJsonStringify(event.resolvedInstance) !== canonicalJsonStringify(run.envelope.resolvedInstance)) {
      throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    }
  };
  checkSnapshot();
  return referenceNative(run, record);
}

export function pendingReferenceNative(repositories: AuthorityRepositories, run: RunRecord, gateId = ONBOARDING_ROSTER_GATE_ID) {
  if (run.lifecycle.state === "parked-gate" && run.lifecycle.gateId === gateId) {
    const lifecycle = run.lifecycle;
    const parked = repositories.lifecycleJournal.findGatePark(run.envelope.runId, lifecycle.gateId, run.version);
    if (parked === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    validateNativeLifecycleRequest(parked);
    const audit = repositories.lifecycleJournal.findAuditByCommand(parked.commandId);
    const request = CanonicalWorkerTransitionRequestSchema.parse(parked.request);
    const checkAudit = () => {
      if (parked.operation !== "worker-transition" || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
        || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(parked) || audit.result.kind !== "run"
        || audit.result.runId !== run.envelope.runId || audit.result.appliedVersion > run.version
        || request.runId !== run.envelope.runId || Number(request.claim.claimGeneration) !== Number(run.claimGeneration)
        || canonicalJsonStringify(request.lifecycle) !== canonicalJsonStringify(lifecycle)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    };
    checkAudit();
    const record = repositories.timelineEvents.get(lifecycleCommandId("timeline-lifecycle", parked.commandId));
    const event = record?.payload.kind === "span" ? record.payload.event : undefined;
    if (event?.t !== "gate.opened" || event.gate !== lifecycle.gateId || event.ts !== lifecycle.parkedAt) {
      throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
    }
    return referenceNative(run, record);
  }
  if (run.lifecycle.state === "terminal") {
    return terminalReferenceNative(repositories, run, run.lifecycle);
  }
  return queuedReferenceNative(repositories, run);
}

function terminalReferenceNative(repositories: AuthorityRepositories, run: RunRecord,
  lifecycle: Extract<RunRecord["lifecycle"], { state: "terminal" }>) {
  const records = readTimelineRecords(repositories.timelineEvents, 0, run.envelope.runId).records
    .filter(record => record.payload.kind === "span" && record.payload.event.t === "span.ended" && record.payload.event.kind === "run");
  const record = records[0];
  const event = record?.payload.kind === "span" ? record.payload.event : undefined;
  if (records.length !== 1 || event?.t !== "span.ended" || event.kind !== "run" || event.outcome !== lifecycle.outcome
    || event.ts !== lifecycle.endedAt || lifecycle.outcome === "failed" && event.failureId !== lifecycle.failureId) {
    throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  }
  return referenceNative(run, record);
}
