export * from "./ucpath-termination-errors.js";
import type {
  UcpathTransactionRow, UcpathPendingSweepTarget, UcpathTransactionScan,
} from "./ucpath-termination-transactions.js";
export * from "./ucpath-termination-transactions.js";
import { z } from "zod";
import {
  EidSchema,
  ElementIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ObservationIdSchema,
} from "../../rules/identity/ids.js";
import type { Eid, ElementId } from "../../rules/identity/ids.js";
import { UcpathTerminationTemplateSchema, UcpathUsDateSchema } from "../../rules/separations/index.js";
import type { MutationCapability, UiActionProof } from "./driver.js";
import { UcpathTransactionReceiptSchema } from "./ucpath-ss-smart-hr.js";
import type { UcpathTransactionFindings } from "./ucpath-transaction-findings.js";
export { UcpathUsDateSchema } from "../../rules/separations/index.js";

export const UcpathSmartHrSetupScreenSchema = z
  .literal("ucpath.smart-hr.setup").brand<"ScreenId">();
export const UcpathSmartHrDetailsScreenSchema = z
  .literal("ucpath.smart-hr.details").brand<"ScreenId">();
export const UcpathSmartHrInformationScreenSchema = z
  .literal("ucpath.smart-hr.information").brand<"ScreenId">();
export const UcpathSsSmartHrSearchScreenSchema = z
  .literal("ucpath.ss-smart-hr.search").brand<"ScreenId">();

export const UCPATH_SMART_HR_SETUP_SCREEN =
  UcpathSmartHrSetupScreenSchema.parse("ucpath.smart-hr.setup");
export const UCPATH_SMART_HR_DETAILS_SCREEN =
  UcpathSmartHrDetailsScreenSchema.parse("ucpath.smart-hr.details");
export const UCPATH_SMART_HR_INFORMATION_SCREEN =
  UcpathSmartHrInformationScreenSchema.parse("ucpath.smart-hr.information");
export const UCPATH_SS_SMART_HR_SEARCH_SCREEN =
  UcpathSsSmartHrSearchScreenSchema.parse("ucpath.ss-smart-hr.search");

export const UCPATH_SMART_HR_SETUP_READY =
  z.literal("ucpath.smart-hr.setup-ready").brand<"PageStateId">().parse("ucpath.smart-hr.setup-ready");
export const UCPATH_SMART_HR_DETAILS_READY =
  z.literal("ucpath.smart-hr.details-ready").brand<"PageStateId">().parse("ucpath.smart-hr.details-ready");
export const UCPATH_SMART_HR_INFORMATION_READY =
  z.literal("ucpath.smart-hr.information-ready").brand<"PageStateId">().parse("ucpath.smart-hr.information-ready");
export const UCPATH_SMART_HR_TERMINATION_STAGED =
  z.literal("ucpath.smart-hr.termination-staged").brand<"PageStateId">().parse("ucpath.smart-hr.termination-staged");
export const UCPATH_SS_SMART_HR_SEARCH_READY =
  z.literal("ucpath.ss-smart-hr.search-ready").brand<"PageStateId">().parse("ucpath.ss-smart-hr.search-ready");

export const UCPATH_SMART_HR_TEMPLATE_INPUT = ElementIdSchema.parse("ucpath.smart-hr.template-input");
export const UCPATH_SMART_HR_TRANSACTION_DATE_INPUT =
  ElementIdSchema.parse("ucpath.smart-hr.transaction-date-input");
export const UCPATH_SMART_HR_CREATE_TRANSACTION_BUTTON =
  ElementIdSchema.parse("ucpath.smart-hr.create-transaction-button");
export const UCPATH_SMART_HR_DETAILS_EID_INPUT = ElementIdSchema.parse("ucpath.smart-hr.details-eid-input");
export const UCPATH_SMART_HR_REASON_CODE_SELECT = ElementIdSchema.parse("ucpath.smart-hr.reason-code-select");
export const UCPATH_SMART_HR_CONTINUE_BUTTON = ElementIdSchema.parse("ucpath.smart-hr.continue-button");
export const UCPATH_SMART_HR_OVERRIDE_LDW_CHECKBOX =
  ElementIdSchema.parse("ucpath.smart-hr.override-ldw-checkbox");
export const UCPATH_SMART_HR_LAST_DATE_WORKED_INPUT =
  ElementIdSchema.parse("ucpath.smart-hr.last-date-worked-input");
export const UCPATH_SMART_HR_INITIATOR_COMMENTS_FIELD =
  ElementIdSchema.parse("ucpath.smart-hr.initiator-comments-field");
export const UCPATH_SMART_HR_TRANSACTION_COMMENTS_FIELD =
  ElementIdSchema.parse("ucpath.smart-hr.transaction-comments-field");
export const UCPATH_SMART_HR_DELETE_SELECTED_BUTTON =
  ElementIdSchema.parse("ucpath.smart-hr.delete-selected-button");
export const UCPATH_SS_SMART_HR_SEARCH_EID_INPUT =
  ElementIdSchema.parse("ucpath.ss-smart-hr.search-eid-input");
export const UCPATH_SS_SMART_HR_SEARCH_BUTTON = ElementIdSchema.parse("ucpath.ss-smart-hr.search-button");

export const UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON =
  ElementIdSchema.parse("ucpath.smart-hr.save-and-submit-button");

export const UCPATH_SMART_HR_DISPLAYED_PERSON_NAME =
  ObservationIdSchema.parse("ucpath.smart-hr.displayed-person-name");

export const UCPATH_SS_SMART_HR_DISPLAYED_NAME =
  ObservationIdSchema.parse("ucpath.ss-smart-hr.displayed-name");

export const UCPATH_SMART_HR_IN_PROGRESS_NAME =
  ObservationIdSchema.parse("ucpath.smart-hr.in-progress-displayed-name");

export const UcpathActionReasonSchema = z.string().min(1).max(80);
export type UcpathActionReason = z.infer<typeof UcpathActionReasonSchema>;

export const UcpathTerminationTargetSchema = z.strictObject({
  emplId: EidSchema,
  expectedName: z.string().min(1),
  emplRecord: z.string().min(1),
  positionNumber: z.string().regex(/^\d{7,8}$/u).optional(),
  typedJob: z.strictObject({
    payrollTitleCode: z.string().min(1), departmentCode: z.string().min(1), hrStatus: z.string().min(1),
  }).optional(),
  effectiveDate: UcpathUsDateSchema,
  template: UcpathTerminationTemplateSchema,
  reasonCode: UcpathActionReasonSchema,
  lastDateWorked: UcpathUsDateSchema,
  initiatorComments: z.string().min(1),
});
export type UcpathTerminationTarget = z.infer<typeof UcpathTerminationTargetSchema>;

const UcpathPendingSweepObservationFields = {
  kind: z.literal("ucpath-pending-terminations-clear"),
  emplId: EidSchema,
  scannedRowCount: z.number().int().min(0),
  observedAt: IsoInstantSchema,
  source: z.literal("ss-smart-hr-detail-read"),
} as const;

export const UcpathPendingTransactionIdListSchema = z.string().regex(
  /^(?:none|T\d{6,}(?:,T\d{6,})*)$/u,
  "a pending transaction id list is `none` or canonical comma-separated T ids",
);

export function ucpathPendingTransactionIdList(
  rows: readonly UcpathTransactionRow[],
): string {
  return UcpathPendingTransactionIdListSchema.parse(
    rows.length === 0 ? "none" : rows.map((row) => row.transactionId).join(","),
  );
}

export const UcpathPendingSweepSettlementProofSchema = z.strictObject({
  ...UcpathPendingSweepObservationFields,
  version: z.literal(2),
  selectedTransactionIds: UcpathPendingTransactionIdListSchema,
  protectedTransactionIds: UcpathPendingTransactionIdListSchema,
  setDigest: FingerprintSchema,
});
export type UcpathPendingSweepSettlementProof = z.infer<
  typeof UcpathPendingSweepSettlementProofSchema
>;

export const UcpathTerminationStagingSchema = z.strictObject({
  stagedPageState: z.literal(UCPATH_SMART_HR_TERMINATION_STAGED),
  emplId: EidSchema,
  observedName: z.string().min(1),
  observedEmplRecord: z.string().min(1),
  template: UcpathTerminationTemplateSchema,
  transactionDate: UcpathUsDateSchema,
  effectiveDate: UcpathUsDateSchema,
  resolvedReasonOption: z.string().min(1),
  observedReasonOptions: z.array(z.string().min(1)).min(1),
  lastDateWorked: UcpathUsDateSchema,
  lastDateWorkedOverridden: z.literal(true),
  transactionIdDisplay: z.literal("NEW"),
  observedAt: IsoInstantSchema,
});
export type UcpathTerminationStaging = z.infer<typeof UcpathTerminationStagingSchema>;

const UcpathInProgressRowSchema = z.strictObject({
  transactionType: z.string().min(1),
  effectiveDate: UcpathUsDateSchema,
  displayedName: z.string().min(1),
  emplId: EidSchema,
  action: z.string().min(1),
  country: z.string().min(1),
  transactionId: UcpathTransactionReceiptSchema,
});

export const UcpathPendingSweepStagingSchema = z.strictObject({
  stagedPageState: z.literal(UCPATH_SMART_HR_TERMINATION_STAGED),
  emplId: EidSchema,
  observedName: z.string().min(1),
  selected: z.array(UcpathInProgressRowSchema),
  observedAt: IsoInstantSchema,
});
export type UcpathPendingSweepStaging = z.infer<typeof UcpathPendingSweepStagingSchema>;

export type UcpathSmartHrScreens =
  | typeof UCPATH_SMART_HR_SETUP_SCREEN
  | typeof UCPATH_SMART_HR_DETAILS_SCREEN
  | typeof UCPATH_SMART_HR_INFORMATION_SCREEN
  | typeof UCPATH_SS_SMART_HR_SEARCH_SCREEN;

export type UcpathSmartHrStates =
  | typeof UCPATH_SMART_HR_SETUP_READY
  | typeof UCPATH_SMART_HR_DETAILS_READY
  | typeof UCPATH_SMART_HR_INFORMATION_READY
  | typeof UCPATH_SMART_HR_TERMINATION_STAGED
  | typeof UCPATH_SS_SMART_HR_SEARCH_READY;

export type UcpathSmartHrObservations = Readonly<{
  [UCPATH_SMART_HR_DISPLAYED_PERSON_NAME]: string;
  [UCPATH_SS_SMART_HR_DISPLAYED_NAME]: string;
  [UCPATH_SMART_HR_IN_PROGRESS_NAME]: string;
}>;

export type UcpathSmartHrTerminationDriver = Readonly<{
  readTransactionFindings(input: Readonly<{ emplId: Eid }>): Promise<UcpathTransactionFindings>;
  scanTerminationTransactions(
    input: Readonly<{ emplId: Eid; transactionId?: string; effectiveDate?: string }>,
  ): Promise<UcpathTransactionScan>;
  stageTermination(input: UcpathTerminationTarget): Promise<UcpathTerminationStaging>;
  stagePendingTerminationSweep(
    input: UcpathPendingSweepTarget,
  ): Promise<UcpathPendingSweepStaging>;
  commit(id: ElementId, capability: MutationCapability): Promise<UiActionProof>;
}>;
