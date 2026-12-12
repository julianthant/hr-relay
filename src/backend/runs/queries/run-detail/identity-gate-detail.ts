import { employeeIdFromLookupComparison } from "../../../../rules/separations/index.js";
import type { IdentityEvidencePacket } from "../../../../rules/separations/index.js";
import { IdentityGateDetailWireSchema } from "../../../../models/dashboard/run-detail.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { maskedEid } from "../../../../rules/redaction/redaction.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { correctionStartRequest } from "./receipts-failures.js";
import type { ActionDescriptorWire } from "../../../../models/dashboard/actions.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { IDENTITY_REVIEW_TEXT } from "../../decisions/decision-catalog.js";
import { projectDecision, rowActionOption } from "../../decisions/project-decision.js";

import type { IdentityGateFacts } from "./identity-gate-evidence.js";

type IdentityOption = IdentityGateFacts["options"][number];

export function identityDetail(deps: RunDetailQueryDeps, authority: RunRecord, facts: IdentityGateFacts, actions: ActionDescriptorWire[]) {
  const correction = facts.options.length > 1 ? identityGateCorrection(deps, authority, facts.gateId) : undefined;
  return {
    state: "available",
    value: IdentityGateDetailWireSchema.parse({
      runId: facts.runId,
      gateRef: facts.gateRef,
      label: facts.label,
      parkedAt: facts.parkedAt,
      expectedVersion: facts.version,
      ...(facts.order === undefined ? {} : { order: facts.order }),
      reason: identityReviewReason(facts.packet, facts.options.length),
      comparisons: identityComparisons(facts.packet),
      options: facts.options.map(({ ref, displayName, maskedEid, origin }) => ({ ref, displayName, maskedEid, origin })),
      approvalShape: facts.options.length > 1 ? "choose-a-candidate" : "one-click",
      actions,
      decision: identityGateDecision(facts.options, actions, facts.arms, {
        rowActions: deps.projection.queueSurface(facts.runId)?.actions,
        subject: { documentName: facts.packet.documentName }, typed: correction,
      }),
      ...(correction === undefined ? {} : { correction }),
    }),
  };
}

function identityGateCorrection(deps: RunDetailQueryDeps, authority: RunRecord, gateId: string) {
  const canonical = deps.canonical;
  const descriptor = canonical?.descriptors.resolve(authority.envelope.workflow);
  const declared = descriptor?.gateCorrections?.find(entry => entry.gateId === gateId);
  if (canonical === undefined || descriptor === undefined || declared === undefined) return undefined;
  const request = correctionStartRequest(canonical, descriptor, authority, { gateCorrection: { gateId, inputField: declared.inputField } });
  return request === undefined ? undefined : { inputField: declared.inputField, label: declared.label, placeholder: declared.placeholder,
    pattern: declared.pattern, expectedVersion: authority.version, confirm: { ...IDENTITY_REVIEW_TEXT.lookup, tone: "neutral" as const }, request };
}

export function identityReviewReason(packet: IdentityEvidencePacket, candidates: number): string {
  const { reason } = IDENTITY_REVIEW_TEXT;
  if (candidates > 1) return reason["several-people"];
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
  options: readonly Pick<IdentityOption, "ref" | "displayName" | "maskedEid" | "origin">[],
  actions: readonly ActionDescriptorWire[],
  arms: readonly Readonly<{ outcome: string; label: string; hint?: string }>[],
  { rowActions, subject, typed }: {
    rowActions: readonly ActionDescriptorWire[] | undefined;
    subject?: Readonly<{ documentName: string }>;
    typed?: Readonly<{ label: string; placeholder: string; pattern: string }>;
  }
): RunDecisionWire {
  const find = (resolution: "approved" | "rejected") => actions.find(action => action.kind === "command" && action.resolution === resolution);
  const approved = find("approved"), approve = approved?.key, reject = find("rejected")?.key;
  const approveConfirm = approved?.kind === "command" && approved.confirm !== undefined ? { confirm: approved.confirm } : {};
  const text = (outcome: string) => { const arm = arms.find(candidate => candidate.outcome === outcome); return arm === undefined ? {} : { label: arm.label, hint: arm.hint }; };
  if (options.length === 1) {
    return projectDecision("identity-mismatch", [
      ...(approve === undefined ? [] : [{ id: "approve", send: { via: "action" as const, actionKey: approve }, ...text("approved"), ...approveConfirm }]),
      ...(reject === undefined ? [] : [{ id: "reject", send: { via: "action" as const, actionKey: reject }, ...text("rejected") }]),
    ]);
  }
  return projectDecision("pick-person", [
    ...(approve === undefined ? [] : [{ id: "confirm", send: { via: "action" as const, actionKey: approve }, ...approveConfirm, input: { kind: "candidate" as const, table: {
      title: "Search results",
      columns: [{ id: "name", label: "Name" }, { id: "eid", label: "Employee ID" }, { id: "origin", label: "Found by" }],
      rows: options.map(option => ({ id: option.ref, name: option.displayName, cells: [
        { columnId: "name", value: option.displayName }, { columnId: "eid", value: option.maskedEid }, { columnId: "origin", value: option.origin },
      ] })),
      ...(typed === undefined ? {} : { typed: { label: typed.label, placeholder: typed.placeholder, pattern: typed.pattern, lookup: true as const } }),
    } } }]),
    ...rowActionOption("cancel-run", "cancel", rowActions),
  ], subject === undefined ? {} : { title: `Which ${subject.documentName} is this run about?`, context: `${options.length} UCPath name matches` });
}
