import { z } from "zod";
import { EidSchema, FingerprintSchema, TaskIdSchema, ObservationIdSchema, taskId } from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import {
  UCPATH_SMART_HR_IN_PROGRESS_NAME,
  UcpathPendingSweepSettlementProofSchema,
  UcpathPendingSweepTargetSchema,
  ucpathPendingTransactionIdList,
  type UcpathPendingSweepTarget,
} from "../../ui/ucpath-smart-hr-termination.js";
import type { UcpathPendingSweepSettlementProof } from "../../ui/ucpath-smart-hr-termination.js";
import type { UcpathPendingTransactionSet } from "../../ui/ucpath-smart-hr-termination.js";
import { ContractFieldPathSchema, defineTaskContract } from "../../task/task-contract.js";
import type { WriteProofEffect } from "../../task/write-safety.js";

export const UcpathDeletePendingTerminationsOutputSchema = z.strictObject({
  cleared: UcpathPendingSweepSettlementProofSchema,
});
export type UcpathDeletePendingTerminationsOutput =
  z.infer<typeof UcpathDeletePendingTerminationsOutputSchema>;

export function ucpathPendingSweepIdempotencyKey(
  input: z.output<typeof UcpathPendingSweepTargetSchema>,
): string {
  return [
    "ucpath:pending-terminations-clear:v2",
    input.emplId,
    ucpathPendingTransactionSetDigest(input.observedSet),
  ].join("|");
}

export function ucpathPersonSweepIdempotencyKey(
  input: z.output<typeof UcpathPendingSweepTargetSchema>,
): string {
  return ["ucpath:pending-terminations-clear", input.emplId].join("|");
}

export function ucpathPendingTransactionSetDigest(
  set: UcpathPendingTransactionSet,
): string {
  const facts = (row: UcpathPendingTransactionSet["eligible"][number]) => [
    row.transactionId,
    row.emplId,
    row.action,
    row.approvalStatus,
    row.startDate,
    row.displayedName,
  ];
  return FingerprintSchema.parse(sha256Hex(JSON.stringify({
    schema: "hrauto:ucpath-pending-termination-set:v2",
    emplId: set.emplId,
    eligible: set.eligible.map(facts),
    protected: set.protected.map(facts),
  })));
}

function pendingSweepProofEffect({ emplId, observedSet }: UcpathPendingSweepTarget, proof: UcpathPendingSweepSettlementProof): WriteProofEffect {
  if (proof.emplId !== emplId || proof.setDigest !== ucpathPendingTransactionSetDigest(observedSet)
    || proof.selectedTransactionIds !== ucpathPendingTransactionIdList(observedSet.eligible)
    || proof.protectedTransactionIds !== ucpathPendingTransactionIdList(observedSet.protected)) return "mismatch";
  return observedSet.eligible.length === 0 ? "no-write" : "possible-write";
}

export const UcpathDeletePendingTerminations = defineTaskContract({
  id: taskId("ucpath/delete-pending-terminations"),
  title: "Clear Pending UCPath Terminations",
  effect: "commit", launch: { state: "live" },
  input: UcpathPendingSweepTargetSchema,
  output: UcpathDeletePendingTerminationsOutputSchema,
  errorCodes: ["ucpath-unavailable", "unexpected-page-state", "subject-mismatch", "delete-refused"],
  subject: {
    kind: "person",
    expected: { fromInput: ContractFieldPathSchema.parse("expectedName"), identity: "name" },
    observe: ObservationIdSchema.parse(UCPATH_SMART_HR_IN_PROGRESS_NAME),
    match: "normalized-exact-name",
    requiredAt: "after-prepare-before-fence",
  },
  scenarios: ["separations-ucpath-termination/pending-sweep-nothing-to-do"],
  writeSafety: {
    proofEffect: pendingSweepProofEffect,
    completion: {
      kind: "save-verify",
      verify: {
        taskId: TaskIdSchema.parse("ucpath/verify-pending-terminations-cleared"),
        effect: "read",
      },
      proofSchema: UcpathPendingSweepSettlementProofSchema,
      effectIdentity: ({ observedAt: _observedAt, ...effect }: UcpathPendingSweepSettlementProof) => effect,
      proofFromOutput: (
        output: z.output<typeof UcpathDeletePendingTerminationsOutputSchema>,
      ) => output.cleared,
      proofFromPresentProbe: ({ proof }: { proof: UcpathPendingSweepSettlementProof }) => proof,
      outputFromProof: (proof: UcpathPendingSweepSettlementProof) => ({ cleared: proof }),
    },
    idempotency: {
      probe: { taskId: TaskIdSchema.parse("ucpath/match-pending-terminations"), effect: "read" },
      key: ucpathPendingSweepIdempotencyKey,
      retiredKeys: [{
        key: ucpathPersonSweepIdempotencyKey,
        reason:
          "a person-only sweep key did not identify a stable transaction set; its immutable "
          + "intent cannot authorize or suppress an exact-set deletion",
      }],
      recoveryAbsence: {
        kind: "operator-only",
        reason:
          "no propagation window has been measured for a UCPath in-progress-grid delete, and a guessed "
          + "`minSinceFenceMs` on a control that DELETES rows is worse than one on a control that adds "
          + "them. A post-fence absence parks for a human.",
      },
    },
  },
  example: {
    cleared: {
      kind: "ucpath-pending-terminations-clear",
      emplId: EidSchema.parse("10800000"),
      scannedRowCount: 3,
      observedAt: "2026-08-13T10:18:00.000Z",
      source: "ss-smart-hr-detail-read",
      version: 2,
      selectedTransactionIds: "none",
      protectedTransactionIds: "T002204014",
      setDigest: "0".repeat(64),
    },
  },
});
