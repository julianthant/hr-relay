import { z } from "zod";
import { DateOnlySchema, EidSchema, IsoInstantSchema } from "../../rules/identity/ids.js";
import { UcpathUsDateSchema } from "../../rules/separations/index.js";
import { UcpathApprovalStatusSchema, UcpathTransactionReceiptSchema } from "./ucpath-ss-smart-hr.js";
import { TerminationReceiptDispositionSchema } from "../write-safety/write-resolution.js";
export const UcpathTransactionRowSchema = z.strictObject({
  transactionId: UcpathTransactionReceiptSchema,
  emplId: EidSchema,
  action: z.string().min(1),
  approvalStatus: UcpathApprovalStatusSchema,
  startDate: UcpathUsDateSchema,
  displayedName: z.string().min(1),
});
export type UcpathTransactionRow = z.infer<typeof UcpathTransactionRowSchema>;

export const UcpathPendingTransactionSetSchema = z.strictObject({
  kind: z.literal("ucpath-pending-termination-set"),
  emplId: EidSchema,
  eligible: z.array(UcpathTransactionRowSchema),
  protected: z.array(UcpathTransactionRowSchema),
  observedAt: IsoInstantSchema,
  source: z.literal("ss-smart-hr-detail-read"),
}).superRefine((set, ctx) => {
  const rows = [...set.eligible, ...set.protected];
  const ids = rows.map((row) => row.transactionId);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: "custom", message: "a pending transaction set requires unique transaction ids" });
  }
  for (const [partition, partitionRows] of [
    ["eligible", set.eligible],
    ["protected", set.protected],
  ] as const) {
    const sorted = [...partitionRows].sort((left, right) =>
      left.transactionId.localeCompare(right.transactionId));
    if (partitionRows.some((row, index) => row.transactionId !== sorted[index]?.transactionId)) {
      ctx.addIssue({ code: "custom", message: `${partition} transaction rows must be ordered by transaction id` });
    }
    for (const row of partitionRows) {
      if (row.emplId !== set.emplId) {
        ctx.addIssue({ code: "custom", message: `${partition} transaction ${row.transactionId} belongs to another EID` });
      }
      const inProgress = isUcpathTerminationInProgress(row);
      if ((partition === "eligible") !== inProgress) {
        ctx.addIssue({ code: "custom", message: `${partition} transaction ${row.transactionId} is in the wrong partition` });
      }
    }
  }
});
export type UcpathPendingTransactionSet = z.infer<typeof UcpathPendingTransactionSetSchema>;

export const UcpathPendingSweepTargetSchema = z.strictObject({
  emplId: EidSchema,
  expectedName: z.string().min(1),
  observedSet: UcpathPendingTransactionSetSchema,
  filing: z.strictObject({
    emplRecord: z.string().regex(/^\d+$/u),
    positionNumber: z.string().regex(/^\d{7,8}$/u).optional(),
    effectiveDate: UcpathUsDateSchema,
    initiatorComments: z.string().min(1),
  }).optional(),
}).superRefine((target, ctx) => {
  if (target.observedSet.emplId !== target.emplId) {
    ctx.addIssue({ code: "custom", message: "the pending transaction set belongs to another EID" });
  }
});
export type UcpathPendingSweepTarget = z.infer<typeof UcpathPendingSweepTargetSchema>;

export const UcpathSsSmartHrSettlementDiagnosticSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("captured"),
    banner: z.enum(["absent", "no-match", "positive-count", "other"]),
    oldRowCount: z.number().int().min(0),
    route: z.enum(["ss-smart-hr-search", "other"]),
    iframeCount: z.number().int().min(0),
    errorRegionCount: z.number().int().min(0),
    searchVisible: z.boolean(),
    searchEnabled: z.boolean(),
  }),
  z.strictObject({
    state: z.literal("not-attempted"),
    cause: z.literal("not-indeterminate-settlement"),
  }),
  z.strictObject({
    state: z.literal("capture-failed"),
    cause: z.literal("page-evaluation-failed"),
  }),
]);
export type UcpathSsSmartHrSettlementDiagnostic = z.infer<
  typeof UcpathSsSmartHrSettlementDiagnosticSchema
>;

export const UcpathTerminationEmploymentRecordObservationSchema = z.strictObject({
  transactionId: UcpathTransactionReceiptSchema,
  positionNumber: z.string().regex(/^\d{7,8}$/u).optional(),
  comments: z.string().optional(),
  initiatorComments: z.string().optional(),
  emplRecord: z.string().regex(/^\d+$/u),
});
export type UcpathTerminationEmploymentRecordObservation =
  z.infer<typeof UcpathTerminationEmploymentRecordObservationSchema>;

export const UcpathTransactionScanSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("read"),
    emplId: EidSchema,
    rows: z.array(UcpathTransactionRowSchema),
    pendingGridIds: z.array(UcpathTransactionReceiptSchema).optional(),
    employmentRecords: z.array(UcpathTerminationEmploymentRecordObservationSchema).optional(),
    scannedRowCount: z.number().int().min(0),
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("unreadable"),
    emplId: EidSchema,
    reason: z.string().min(1),
    diagnostic: UcpathSsSmartHrSettlementDiagnosticSchema,
    observedAt: IsoInstantSchema,
  }),
]);
export type UcpathTransactionScan = z.infer<typeof UcpathTransactionScanSchema>;

export const UcpathTerminationProofSchema = z.strictObject({
  kind: z.literal("ucpath-termination"),
  emplId: EidSchema,
  effectiveDate: UcpathUsDateSchema,
  transactionId: UcpathTransactionReceiptSchema,
  approvalStatus: UcpathApprovalStatusSchema,
  displayedName: z.string().min(1),
  source: z.literal("ss-smart-hr-detail-read"),
});
export type UcpathTerminationProof = z.infer<typeof UcpathTerminationProofSchema>;

export const UcpathTerminationFilingPresenceProofSchema = z.strictObject({
  kind: z.literal("ucpath-termination-filing-presence"),
  transactionId: UcpathTransactionReceiptSchema,
  emplId: EidSchema,
  effectiveDate: UcpathUsDateSchema,
  approvalStatus: UcpathApprovalStatusSchema,
  displayedName: z.string().min(1),
  observedAt: IsoInstantSchema,
  source: z.literal("ss-smart-hr-detail-read"),
  receiptDisposition: TerminationReceiptDispositionSchema,
  authority: z.literal("kuali-finalization-precondition"),
});
export type UcpathTerminationFilingPresenceProof = z.infer<
  typeof UcpathTerminationFilingPresenceProofSchema
>;
export function isUcpathTerminationAction(action: string): boolean {
  const normalized = action.trim().toLowerCase();
  return ["ter", "terminatn", "termination", "terminat"].includes(normalized);
}

function unrelatedAction(action: string): boolean {
  return /^(?:HIR|Hire|REH|Rehire|XFR|Transfer)$/iu.test(action.trim());
}

export function holdsTerminationFiling(row: UcpathTransactionRow): boolean {
  return (row.approvalStatus === "Pending" || row.approvalStatus === "Pushed Back") && !unrelatedAction(row.action);
}

export function isClassifiedTransaction(row: UcpathTransactionRow, effectiveDate: string): boolean {
  const [month, day, year] = row.startDate.split("/");
  if (!DateOnlySchema.safeParse(`${year}-${month}-${day}`).success || !UcpathUsDateSchema.safeParse(row.startDate).success) return false;
  return isUcpathTerminationAction(row.action) || unrelatedAction(row.action)
    || (row.startDate !== effectiveDate && !holdsTerminationFiling(row));
}

export function isUcpathTerminationInProgress(row: UcpathTransactionRow): boolean {
  return holdsTerminationFiling(row) && /^(?:ter$|terminat)/iu.test(row.action.trim());
}
