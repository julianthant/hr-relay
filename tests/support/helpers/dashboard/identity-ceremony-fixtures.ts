import { jobRowFromCells } from "../ucpath-job-rows.js";
import type { IdentityGateDetailWire } from "../../../../src/models/dashboard/run-detail.js";
import type { CommandAction } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { identityReviewWire } from "./identity-review-wire.js";
import type { ActionDescriptorWire } from "../../../../src/models/dashboard/actions.js";
import {
  type IdentityEvidencePacket,
  buildIdentityEvidencePacket,
  noSeparationWritePlan,
} from "../../../../src/rules/separations/index.js";

export function identityApprovalAction(label: string): CommandAction {
  return {
    key: "resolve-gate-approved",
    label,
    intent: "primary",
    placement: ["banner"],
    kind: "command",
    command: "resolve-gate",
    expectedVersion: 3,
    resolution: "approved",
  };
}

function jobRows() {
  return [jobRowFromCells([
    "0", "07/01/2025", "Active", "SDCMP", "40012345", "000414",
    "Housing Dining Hospitality", "004920", "STDT 3", "", "0.500000", "Student",
  ], 0)];
}

function identityPackets(NOW: string, CHECKED: string) {
  return (documentName: string): IdentityEvidencePacket => {
    const rows = jobRows();
    return buildIdentityEvidencePacket({
      documentNumber: "4510",
      documentName,
      documentEidText: CHECKED,
      emplIdSource: "document-eid",
      documentEidConflicts: false,
      jobSummary: {
        pageStateId: "ucpath.workforce-job-summary.detail-ready",
        emplId: CHECKED as never,
        displayedName: "Exampleperson, Identity Middle",
        jobRows: rows,
        rowCount: rows.length,
        renderContext: { entry: "auto-detail", searchResultRows: 0, employmentInstances: "already-complete" },
        observedAt: NOW as never,
      },
      nameSelection: {
        status: "resolved",
        selected: {
          emplId: CHECKED as never,
          name: "Exampleperson, Identity Middle",
          department: "Housing Dining Hospitality",
          jobTitle: "STDT 3",
          employeeStatus: "active",
          hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
          hdh: true,
        },
        candidateEids: [CHECKED as never],
      },
      plan: noSeparationWritePlan("this fixture composes no separation write plan"),
    });
  };
}

export function createIdentityCeremonyFixtures(NOW: string, CHECKED: string, runId: (n: number) => string) {
  const packetOf = identityPackets(NOW, CHECKED);
  const ONE_CLICK = packetOf("Exampleperson, Identity Middle");
  const NAME_MISMATCH = packetOf("Okonkwo, Adaeze");

  function gateDetail(packet: IdentityEvidencePacket, overrides: Record<string, unknown> = {}): IdentityGateDetailWire {
    const { actions, ...rest } = overrides;
    return identityReviewWire(packet, {
      runId: runId(1),
      label: "Identity Approval",
      parkedAt: NOW,
      expectedVersion: 3,
      actions: (actions as ActionDescriptorWire[] | undefined) ?? [identityApprovalAction("Approve this person")],
      overrides: rest,
    });
  }
  return { ONE_CLICK, NAME_MISMATCH, gateDetail };
}
