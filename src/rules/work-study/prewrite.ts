import { UcpathWorkStudyVerdictSchema, type UcpathWorkStudyVerdict } from "../../models/systems/ucpath/match-paypath-work-study.js";
import type { UcpathPayPathWorkStudyTarget } from "../../models/ui/ucpath-paypath.js";
import type { UcpathTransactionFindings } from "../../models/ui/ucpath-transaction-findings.js";
import { workStudyPrewriteVerdict } from "./transaction-verdict.js";

export function workStudyTargetPrewriteVerdict(target: UcpathPayPathWorkStudyTarget, findings: UcpathTransactionFindings): UcpathWorkStudyVerdict {
  if (target.originalDate !== undefined && findings.state === "read" && findings.completeness.state === "complete"
    && findings.rows.some(row => row.startDate === target.originalDate)) {
    return UcpathWorkStudyVerdictSchema.parse({
      state: "unknown", reason: "a transaction already shows the original date; file this person by hand", observedAt: findings.observedAt,
    });
  }
  return workStudyPrewriteVerdict(target, findings);
}
