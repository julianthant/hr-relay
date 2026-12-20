import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { SctVerdict } from "../../ui/ucpath-salary-cost-transfer-driver.js";
import { SctPhaseInput, stagedSubject } from "./stage-sct-phase.js";

export const sctRead = {
  effect: "read", input: SctPhaseInput, output: SctVerdict, errorCodes: ["subject-mismatch", "unexpected-page-state"],
  subject: { ...stagedSubject, requiredAt: "before-subject-read" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["salary-cost-transfer/submitted"],
} as const;
export const MatchSctPhase = defineTaskContract({
  ...sctRead, id: taskId("ucpath/match-sct-phase"), title: "Check for an existing transfer action",
  example: { state: "unknown", reason: "Cannot reopen the exact transfer.", observedAt: "2026-11-24T18:00:00.000Z" },
});
