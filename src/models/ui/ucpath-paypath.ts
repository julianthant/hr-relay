import { z } from "zod";
import { EidSchema, IsoInstantSchema, PageStateIdSchema } from "../../rules/identity/ids.js";
import type { MutationCapability } from "./driver.js";
import { UcpathUsDateSchema } from "./ucpath-smart-hr-termination.js";

export const UCPATH_PAYPATH_POSITION_READY = PageStateIdSchema.parse("ucpath.paypath.position-data-ready");
export const UCPATH_PAYPATH_WORK_STUDY_STAGED = PageStateIdSchema.parse("ucpath.paypath.work-study-staged");
export const UcpathPayPathDisplayedNameSchema = z.literal("ucpath.paypath.displayed-name").brand<"ObservationId">();
export const UCPATH_PAYPATH_DISPLAYED_NAME = UcpathPayPathDisplayedNameSchema.parse("ucpath.paypath.displayed-name");
export type UcpathPayPathObservations = Readonly<Record<typeof UCPATH_PAYPATH_DISPLAYED_NAME, string>>;

export const UcpathPayPathPositionSchema = z.strictObject({
  effectiveDate: z.string(),
  positionChangeReason: z.string(),
  positionPool: z.string(),
  positionNumber: z.string(),
});
export type UcpathPayPathPosition = z.infer<typeof UcpathPayPathPositionSchema>;

export const UcpathPayPathReadSchema = z.strictObject({
  pageStateId: z.literal(UCPATH_PAYPATH_POSITION_READY),
  emplId: EidSchema,
  displayedName: z.string().trim().min(1),
  position: UcpathPayPathPositionSchema,
  observedAt: IsoInstantSchema,
});
export type UcpathPayPathRead = z.infer<typeof UcpathPayPathReadSchema>;

export const UcpathPayPathWorkStudyTargetSchema = z.strictObject({
  emplId: EidSchema,
  emplRecord: z.string().regex(/^\d+$/u).optional(),
  originalDate: UcpathUsDateSchema.optional(),
  verifiedOn: UcpathUsDateSchema.optional(),
  expectedName: z.string().trim().min(1),
  positionNumber: z.string().trim().min(1),
  effectiveDate: UcpathUsDateSchema,
  positionChangeReason: z.literal("JRL"),
  positionPool: z.literal("F"),
  comments: z.string().trim().min(1),
});
export type UcpathPayPathWorkStudyTarget = z.infer<typeof UcpathPayPathWorkStudyTargetSchema>;

export const UcpathPayPathStagedValuesSchema = z.strictObject({
  effectiveDate: z.string(),
  positionChangeReason: z.string(),
  positionPool: z.string(),
  jobDataComments: z.string(),
  initiatorComments: z.string(),
});
export type UcpathPayPathStagedValues = z.infer<typeof UcpathPayPathStagedValuesSchema>;

export const UcpathPayPathStagedSchema = z.strictObject({
  pageStateId: z.literal(UCPATH_PAYPATH_WORK_STUDY_STAGED),
  emplId: EidSchema,
  displayedName: z.string().trim().min(1),
  values: UcpathPayPathStagedValuesSchema,
  observedAt: IsoInstantSchema,
});
export type UcpathPayPathStaged = z.infer<typeof UcpathPayPathStagedSchema>;

export const UCPATH_PAYPATH_REFUSAL_CODES = [
  "paypath-hr-tasks-not-shown",
  "paypath-search-not-shown",
  "employee-not-found",
  "subject-mismatch",
  "paypath-multiple-records",
  "paypath-alert-shown",
  "paypath-identity-unreadable",
  "paypath-position-already-dated",
  "paypath-position-mismatch",
  "unexpected-page-state",
  "staged-value-mismatch",
] as const;
export type UcpathPayPathRefusalCode = (typeof UCPATH_PAYPATH_REFUSAL_CODES)[number];

export class UcpathPayPathRefusedError extends Error {
  constructor(readonly code: UcpathPayPathRefusalCode, readonly alertText?: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "UcpathPayPathRefusedError";
  }
}

export class UcpathPayPathSubmitRefusedError extends Error {
  constructor(readonly alertText: string) {
    super("paypath-submit-refused");
    this.name = "UcpathPayPathSubmitRefusedError";
  }
}

export interface UcpathPayPathDriver {
  checkWorkStudyDate(input: UcpathPayPathWorkStudyTarget): Promise<{ emplRecord: string; observedAt: string; alert?: string; historyDate?: string }>;
  readPayPathPosition(input: Readonly<{ emplId: z.output<typeof EidSchema> }>): Promise<UcpathPayPathRead>;
  stagePayPathWorkStudy(input: UcpathPayPathWorkStudyTarget): Promise<UcpathPayPathStaged>;
  readPayPathSubject(): Promise<string>;
  submitPayPathWorkStudy(input: UcpathPayPathWorkStudyTarget, capability: MutationCapability): Promise<void>;
}
