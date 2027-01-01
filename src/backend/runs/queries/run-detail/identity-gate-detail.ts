import { employeeIdFromLookupComparison } from "../../../../rules/separations/index.js";
import type { IdentityEvidencePacket } from "../../../../rules/separations/index.js";
import { IdentityGateDetailWireSchema } from "../../../../models/dashboard/run-detail.js";
import { maskedEid } from "../../../../rules/redaction/redaction.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { IDENTITY_REVIEW_TEXT } from "../../decisions/decision-catalog.js";
import { projectDecision } from "../../decisions/project-decision.js";

import type { IdentityGateFacts } from "./identity-gate-evidence.js";

export function identityDetail(facts: IdentityGateFacts, actions: ActionDescriptorWire[]) {
  return {
    state: "available",
    value: IdentityGateDetailWireSchema.parse({
      runId: facts.runId,
      gateRef: facts.gateRef,
      label: facts.label,
      parkedAt: facts.parkedAt,
      expectedVersion: facts.version,
      ...(facts.order === undefined ? {} : { order: facts.order }),
      reason: identityReviewReason(facts.packet),
      comparisons: identityComparisons(facts.packet),
      options: facts.options.map(({ ref, displayName, maskedEid, origin }) => ({ ref, displayName, maskedEid, origin })),
      actions,
      decision: identityGateDecision(actions, facts.arms),
    }),
  };
}

export function identityReviewReason(packet: IdentityEvidencePacket): string {
  const { reason } = IDENTITY_REVIEW_TEXT;
  if (packet.emplIdSource === "operator-entered") return reason["eid-entered"];
  const first = packet.comparisons.find(({ agrees }) => !agrees);
  if (first === undefined) return reason.agreed;
  if (employeeIdFromLookupComparison(first) !== undefined) return IDENTITY_REVIEW_TEXT.employeeIdLookup.reason;
  return reason[first.field];
}

function identityComparisons(packet: IdentityEvidencePacket): readonly Readonly<{ label: string; request: string; ucpath: string; agrees: boolean }>[] {
  const { label, value } = IDENTITY_REVIEW_TEXT;
  const { jobs, nameSearch } = packet;
  const cells: Readonly<Record<IdentityEvidencePacket["comparisons"][number]["field"], readonly [string, string]>> = {
    name: [packet.documentName, packet.ucpathName],
    eid: [/^\d{8}$/u.test(packet.documentEidText) ? maskedEid(packet.documentEidText) : value.noFormEid, maskedEid(packet.emplId)],
    employment: [value.oneActiveJob, jobs.disposition === "single-active-job" ? value.oneActiveJob
      : jobs.disposition === "sole-record" ? value.soleRecord
      : jobs.disposition === "no-active-job" ? value.noActiveJob
        : jobs.disposition === "concurrent-active-jobs" ? `${String(jobs.activeRowCount)} active jobs` : value.unknownJob],
    "name-search": [packet.documentName, nameSearch.status === "resolved" ? `${nameSearch.candidate.name} · ${maskedEid(nameSearch.candidate.eid)}`
      : nameSearch.status === "ambiguous" ? `${String(nameSearch.candidateEids.length)} people` : value.noMatch],
  };
  return packet.comparisons.map(comparison => {
    const { field, agrees } = comparison;
    const searchedEmployeeId = employeeIdFromLookupComparison(comparison);
    const [request, ucpath] = cells[field];
    return searchedEmployeeId === undefined
      ? { label: label[field], request, ucpath, agrees }
      : { label: IDENTITY_REVIEW_TEXT.employeeIdLookup.label, request: maskedEid(searchedEmployeeId), ucpath, agrees };
  });
}

export function identityGateDecision(
  actions: readonly ActionDescriptorWire[],
  arms: readonly Readonly<{ outcome: string; label: string; hint?: string }>[],
): RunDecisionWire {
  const find = (resolution: "approved" | "rejected") => actions.find(action => action.kind === "command" && action.resolution === resolution);
  const approved = find("approved"), approve = approved?.key, reject = find("rejected")?.key;
  const approveConfirm = approved?.kind === "command" && approved.confirm !== undefined ? { confirm: approved.confirm } : {};
  const text = (outcome: string) => { const arm = arms.find(candidate => candidate.outcome === outcome); return arm === undefined ? {} : { label: arm.label, hint: arm.hint }; };
  return projectDecision("identity-mismatch", [
    ...(approve === undefined ? [] : [{ id: "approve", send: { via: "action" as const, actionKey: approve }, ...text("approved"), ...approveConfirm }]),
    ...(reject === undefined ? [] : [{ id: "reject", send: { via: "action" as const, actionKey: reject }, ...text("rejected") }]),
  ]);
}
