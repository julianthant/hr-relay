import { readRunCheckpoint } from "../../../storage/sqlite/run-continuation.js";
import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { readStoredRunTimeline } from "../stored-run-read.js";
import { protectIdentityEvidencePacket, deriveIdentityEvidenceDigest, type IdentityEvidencePacket } from "../../../../rules/separations/index.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { MatchIdentityOutputSchema } from "../../../../models/workflows/separations/match-identity.js";
import { findGateDecision } from "../../../../models/trust/gate-decisions.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { maskedEid } from "../../../../rules/redaction/redaction.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { descriptorRuntimeNodes } from "../../../../workflow-kit/workflow.js";
import { taskImplFingerprint } from "../../../../workflow-kit/fingerprints.js";
import { checkpointLookupKey } from "../../../../models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { timelineCheckpointReference } from "../../../../models/events/timeline.js";
import { IDENTITY_REVIEW_TEXT } from "../../decisions/decision-catalog.js";

import type { RunDetailGateNodeView } from "../run-detail-types.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";

type ReadEvent = (eventId: string, runId: string) => TimelineEventRecord | undefined;
type Stored = NonNullable<ReturnType<typeof readRunCheckpoint>>;
type IdentityOption = Readonly<{ ref: string; eid: string; chosenFrom: "checked" | "name-search" | "manual"; displayName: string; maskedEid: string; origin: string }>;
type IdentityArm = Readonly<{ outcome: string; label: string; hint?: string; rejectReason?: string }>;
export type IdentityGateFacts = Readonly<{
  runId: string; gateId: string; label: string; parkedAt: string; version: number; resultSchemaHash: string;
  packet: IdentityEvidencePacket; evidenceDigest: string; gateRef: string; order: number | undefined;
  options: readonly IdentityOption[]; arms: readonly IdentityArm[]; rejected: IdentityArm | undefined;
}>;

export function identityGateRef(runId: string, gateId: string, version: number, evidenceDigest: string): string {
  return deriveStableUuid("identity-gate-ref", canonicalJsonStringify([runId, gateId, version, evidenceDigest]));
}
export const identityOptionRef = (evidenceDigest: string, eid: string): string => deriveStableUuid("identity-gate-option", canonicalJsonStringify([evidenceDigest, eid]));

const missing = () => ({ state: "missing" as const, reason: IDENTITY_REVIEW_TEXT.unavailable });

function validCheckpoint(stored: Stored, authority: RunRecord, expectedOutputHash: string, runtimeDescriptor: AnyWorkflowDescriptor) {
  if (stored.workflowId !== authority.envelope.workflow || stored.itemId !== authority.envelope.itemId
    || stored.attempt > authority.envelope.attempt || stored.descriptorVersion !== authority.envelope.descriptorVersion
    || stored.contractFingerprint !== authority.envelope.contractFingerprint
    || stored.output.schemaHash !== expectedOutputHash) return undefined;
  const parsed = MatchIdentityOutputSchema.safeParse(stored.output.value);
  if (!parsed.success || deriveIdentityEvidenceDigest(parsed.data.packet) !== parsed.data.evidenceDigest) return undefined;
  const runtimeNode = descriptorRuntimeNodes(runtimeDescriptor)
    .find((candidate) => candidate.kind === "task" && String(candidate.id) === String(stored.nodeId));
  if (runtimeNode === undefined || runtimeNode.kind !== "task"
    || deriveSchemaHash(runtimeNode.uses.output, "output") !== expectedOutputHash
    || stored.implFingerprint !== taskImplFingerprint(runtimeNode.uses)) return undefined;
  return parsed.data;
}

function recordedCheckpoint(stored: Stored, authority: RunRecord, readEvent: ReadEvent) {
  const runId = authority.envelope.runId;
  const currentExecution = stored.runId === runId && stored.attempt === authority.envelope.attempt
    && Number(stored.claimGeneration) === Number(authority.claimGeneration);
  const eventId = currentExecution
    ? deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(
      stored.workflowId,
      stored.itemId,
      stored.nodeId,
      stored.attempt,
      stored.claimGeneration,
    ))
    : lifecycleCommandId("timeline-checkpoint-replayed", {
      runId,
      nodeId: stored.nodeId,
      claimGeneration: authority.claimGeneration,
    });
  const checkpointEvent = readEvent(eventId, runId);
  const expectedReference = timelineCheckpointReference(stored);
  const expectedKind = currentExecution ? "checkpoint-recorded" : "checkpoint-replayed";
  if (checkpointEvent?.payload.kind !== expectedKind
    || canonicalJsonStringify(checkpointEvent.payload.checkpoint) !== canonicalJsonStringify(expectedReference)
    || checkpointEvent.payload.workflow !== authority.envelope.workflow
    || checkpointEvent.payload.runId !== runId
    || checkpointEvent.payload.attempt !== authority.envelope.attempt
    || Number(checkpointEvent.payload.claimGeneration) !== Number(authority.claimGeneration)) return false;
  return true;
}

function gateEvidence(deps: RunDetailQueryDeps, authority: RunRecord, readEvent: ReadEvent,
  { gate, runtimeDescriptor }: { gate: RunDetailGateNodeView; runtimeDescriptor: AnyWorkflowDescriptor }) {
  const expectedOutputHash = deriveSchemaHash(MatchIdentityOutputSchema, "output");
  const evidence = gate.dependsOn
    .map((nodeId) => readRunCheckpoint(deps.canonical!.database.authority, authority.envelope, nodeId, true))
    .flatMap((stored) => {
      if (stored === undefined) return [];
      const match = validCheckpoint(stored, authority, expectedOutputHash, runtimeDescriptor);
      return match !== undefined && recordedCheckpoint(stored, authority, readEvent) ? [match] : [];
    });
  return evidence;
}

function gateOrder(deps: RunDetailQueryDeps, authority: RunRecord, gate: RunDetailGateNodeView) {
  const nativeEvents = readStoredRunTimeline(deps, authority).filter(record =>
    record.payload.kind === "span" && record.payload.event.t === "gate.opened"
    && record.payload.event.gate === gate.nodeId && record.payload.event.attempt === authority.envelope.attempt);
  if (nativeEvents.length > 1) throw new LogIdentityRefusedError("RUN_LOG_GATE_NATIVE_IDENTITY_DUPLICATE");
  const nativeEvent = nativeEvents[0];
  const native = nativeEvent?.payload.kind === "span" && nativeEvent.payload.event.t === "gate.opened"
    ? nativeEvent.payload.event : undefined;
  if (native !== undefined && native.traceId !== authority.envelope.traceId) throw new LogIdentityRefusedError("RUN_LOG_GATE_NATIVE_IDENTITY_MISMATCH");
  return native === undefined || nativeEvent === undefined ? undefined : nativeEvent.cursor;
}

function identityFacts(deps: RunDetailQueryDeps, authority: RunRecord, gate: RunDetailGateNodeView,
  { packet, parkedAt }: { packet: IdentityEvidencePacket; parkedAt: string }): ReturnType<typeof readIdentityGate> {
  const runId = authority.envelope.runId;
  const evidenceDigest = deriveIdentityEvidenceDigest(packet);
  if (packet.emplIdSource !== "name-resolved" && packet.emplIdSource !== "operator-entered") {
    return missing();
  }
  const source = packet.emplIdSource;
  const nameSearchEid = packet.nameSearch.status === "resolved" ? packet.nameSearch.candidate.eid : undefined;
  const gateRef = identityGateRef(runId, gate.nodeId, authority.version, evidenceDigest);
  const { origin, value: text } = IDENTITY_REVIEW_TEXT;
  const options: IdentityOption[] = packet.approvableEids.map((eid) => ({
    ref: identityOptionRef(evidenceDigest, eid),
    eid,
    chosenFrom: eid === packet.emplId ? "checked" : eid === nameSearchEid ? "name-search" : "manual",
    displayName: eid === packet.emplId
      ? packet.ucpathName
      : eid === nameSearchEid && packet.nameSearch.status === "resolved"
        ? packet.nameSearch.candidate.name
        : text.unnamed,
    maskedEid: maskedEid(eid),
    origin: eid === packet.emplId ? origin[source] : eid === nameSearchEid ? origin["name-search"] : origin.manual,
  }));
  const order = gateOrder(deps, authority, gate);
  const arms = findGateDecision(authority.envelope.workflow, String(gate.nodeId))?.arms ?? [];
  return { state: "available", facts: {
    runId, gateId: gate.nodeId, label: gate.label, parkedAt, version: authority.version,
    resultSchemaHash: gate.resultSchemaHash, packet, evidenceDigest, gateRef,
    order,
    options, arms, rejected: arms.find(arm => arm.outcome === "rejected"),
  } };
}

export function readIdentityGate(deps: RunDetailQueryDeps, authority: RunRecord, readEvent: ReadEvent):
  Readonly<{ state: "missing"; reason: string }> | Readonly<{ state: "available"; facts: IdentityGateFacts }> {
  const { lifecycle } = authority;
  const runId = authority.envelope.runId;
  if (lifecycle.state !== "parked-gate") {
    throw new Error(`run ${runId} advertises an identity-gate section while it is ${lifecycle.state}`);
  }
  if (deps.canonical === undefined) {
    return missing();
  }
  const runtimeDescriptor = deps.canonical.descriptors.resolve(authority.envelope.workflow);
  if (runtimeDescriptor === undefined) {
    return missing();
  }
  if (runtimeDescriptor.version !== authority.envelope.descriptorVersion
    || runtimeDescriptor.contractFingerprint !== authority.envelope.contractFingerprint) {
    return { state: "missing", reason: "This gate was opened under an earlier workflow definition. Its identity review is unavailable." };
  }
  const gate = deps.descriptors.resolve(authority.envelope.workflow)?.gateNodes
    ?.find(({ nodeId }) => nodeId === String(lifecycle.gateId));
  if (gate === undefined) return missing();
  if (!matchesGate(runtimeDescriptor, gate)) return missing();
  const evidence = gateEvidence(deps, authority, readEvent, { gate, runtimeDescriptor });
  if (evidence.length !== 1) return missing();
  const found = evidence[0];
  if (found === undefined) throw new Error(`gate "${gate.nodeId}" evidence disappeared mid-projection`);
  const packet = protectIdentityEvidencePacket(found.packet, retainedRunProtectedBindings(authority));
  return identityFacts(deps, authority, gate, { packet, parkedAt: lifecycle.parkedAt });
}

function matchesGate(runtimeDescriptor: AnyWorkflowDescriptor, gate: RunDetailGateNodeView) {
  const runtimeGate = descriptorRuntimeNodes(runtimeDescriptor)
    .find((candidate) => candidate.kind === "gate" && String(candidate.id) === gate.nodeId);
  if (runtimeGate === undefined || runtimeGate.kind !== "gate"
    || deriveSchemaHash(runtimeGate.result, "output") !== gate.resultSchemaHash
    || canonicalJsonStringify(runtimeGate.dependsOn.map(String)) !== canonicalJsonStringify(gate.dependsOn)) {
    return false;
  }
  return true;
}
