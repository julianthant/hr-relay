import { identityGateDecision } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { IDENTITY_REVIEW_TEXT } from "../../../../src/backend/runs/decisions/decision-catalog.js";
import type { ActionDescriptorWire } from "../../../../src/models/dashboard/actions.js";
import { IdentityGateDetailWireSchema, type IdentityGateDetailWire } from "../../../../src/models/dashboard/run-detail.js";
import type { IdentityEvidencePacket } from "../../../../src/rules/separations/index.js";

const IDENTITY_GATE_REF = "00000000-0000-4000-8000-0000000000a1";
const IDENTITY_OPTION_REF = "00000000-0000-4000-8000-0000000000b0";
const masked = (eid: string): string => `••••${eid.slice(-4)}`;

export function identityReviewReason(packet: IdentityEvidencePacket): string {
  const { reason } = IDENTITY_REVIEW_TEXT;
  const first = packet.comparisons.find(({ agrees }) => !agrees);
  return first === undefined ? reason.agreed : reason[first.field];
}

export function identityReviewWire(packet: IdentityEvidencePacket, input: Readonly<{
  runId: string;
  label: string;
  parkedAt: string;
  expectedVersion: number;
  actions: readonly ActionDescriptorWire[];
  order?: number;
  rejectable?: boolean;
  overrides?: Record<string, unknown>;
}>): IdentityGateDetailWire {
  const { origin, label, value } = IDENTITY_REVIEW_TEXT;
  const options = [{ ref: IDENTITY_OPTION_REF, displayName: packet.ucpathName, maskedEid: masked(String(packet.emplId)), origin: origin["name-resolved"] }];
  const comparisons = packet.comparisons.map(({ field, agrees }) => ({
    label: label[field],
    request: field === "eid" ? value.noFormEid : packet.documentName,
    ucpath: field === "eid" ? masked(String(packet.emplId)) : packet.ucpathName,
    agrees,
  }));
  return IdentityGateDetailWireSchema.parse({
    runId: input.runId,
    gateRef: IDENTITY_GATE_REF,
    label: input.label,
    parkedAt: input.parkedAt,
    expectedVersion: input.expectedVersion,
    ...(input.order === undefined ? {} : { order: input.order }),
    reason: identityReviewReason(packet),
    comparisons,
    options,
    actions: input.actions,
    decision: identityGateDecision(input.actions, []),
    ...input.overrides,
  });
}
