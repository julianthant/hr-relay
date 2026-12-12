export * from "./kuali-finalization-errors.js";
import {
  KualiFinalizationVariablesSchema, type KualiFinalizationVariables, KUALI_FINALIZATION_ASSERTIONS,
  KualiFinalizationFieldsSchema, type KualiFinalizationFields,
} from "./kuali-finalization-values.js";
export * from "./kuali-finalization-values.js";
import { SeparationsProtectedInputBindingsSchema } from "../write-safety/protected-input.js";
import { z } from "zod";
import { EidSchema, IsoInstantSchema, ObservationIdSchema, PageStateIdSchema } from "../../rules/identity/ids.js";
import {
  KUALI_RRSS_TIMEKEEPER_FORM_KEY,
  KualiActionIdSchema,
  KualiDocumentNumberSchema,
} from "./kuali-document-identity.js";
import { KualiFinalPayChoiceSchema } from "./kuali-separation-document.js";
export const KUALI_RRSS_FINALIZATION_STAGED = PageStateIdSchema.parse(
  "kuali.rrss-document.finalization-staged",
);

export const KUALI_RRSS_DISPLAYED_TRANSACTION_NUMBER = ObservationIdSchema.parse(
  "kuali.rrss-document.displayed-transaction-number",
);
export const KualiFinalizationFieldNameSchema = z.enum([
  "department",
  "payrollTitleCode",
  "payrollTitle",
  "requestAcknowledged",
  "timekeeperName",
  "lastDayWorked",
  "separationDate",
  "terminationEffectiveDate",
  "submittedTerminationTemplate",
  "transactionNumber",
  "finalPay",
  "timekeeperComments",
]);
export type KualiFinalizationFieldName = z.infer<typeof KualiFinalizationFieldNameSchema>;

export const KUALI_FINALIZATION_FIELD_NAMES: readonly KualiFinalizationFieldName[] = Object.freeze(
  KualiFinalizationFieldNameSchema.options,
);

export function kualiFinalizationFields(
  variables: KualiFinalizationVariables,
): KualiFinalizationFields {
  return KualiFinalizationFieldsSchema.parse({
    department: variables.department,
    payrollTitleCode: variables.payrollTitleCode,
    payrollTitle: variables.payrollTitle,
    requestAcknowledged: KUALI_FINALIZATION_ASSERTIONS.requestAcknowledged,
    timekeeperName: variables.timekeeperName,
    lastDayWorked: variables.lastDayWorked,
    separationDate: variables.separationDate,
    terminationEffectiveDate: variables.terminationEffectiveDate,
    submittedTerminationTemplate: KUALI_FINALIZATION_ASSERTIONS.submittedTerminationTemplate,
    transactionNumber: variables.transactionNumber,
    finalPay: KUALI_FINALIZATION_ASSERTIONS.finalPay,
    timekeeperComments: variables.timekeeperComments,
  });
}

export const KualiObservedFinalizationFieldsSchema = z.strictObject({
  department: z.string(),
  payrollTitleCode: z.string(),
  payrollTitle: z.string(),
  requestAcknowledged: z.boolean(),
  timekeeperName: z.string(),
  lastDayWorked: z.string(),
  separationDate: z.string(),
  terminationEffectiveDate: z.string(),
  submittedTerminationTemplate: z.boolean(),
  transactionNumber: z.string(),
  finalPay: KualiFinalPayChoiceSchema.nullable(),
  timekeeperComments: z.string(),
});
export type KualiObservedFinalizationFields = z.infer<typeof KualiObservedFinalizationFieldsSchema>;

export const KualiFinalizationMismatchSchema = z.strictObject({
  field: KualiFinalizationFieldNameSchema,
  expected: z.string(),
  observed: z.string(),
});
export type KualiFinalizationMismatch = z.infer<typeof KualiFinalizationMismatchSchema>;

function renderFieldValue(value: string | boolean | null): string {
  if (value === null) return "<none selected>";
  if (typeof value === "boolean") return value ? "checked" : "unchecked";
  return value.length === 0 ? "<empty>" : value;
}

export function compareKualiFinalizationFields(
  expected: KualiFinalizationFields,
  observed: KualiObservedFinalizationFields,
): readonly KualiFinalizationMismatch[] {
  const mismatches: KualiFinalizationMismatch[] = [];
  for (const field of KUALI_FINALIZATION_FIELD_NAMES) {
    const want = expected[field];
    const got = observed[field];
    if (want === got) continue;
    mismatches.push(KualiFinalizationMismatchSchema.parse({
      field,
      expected: renderFieldValue(want),
      observed: renderFieldValue(got),
    }));
  }
  return Object.freeze(mismatches);
}

export const KUALI_RRSS_FINALIZATION_FORM_KEYS: Readonly<
  Record<KualiFinalizationFieldName, string | null>
> = Object.freeze({
  department: "JPYGckVxcf",
  payrollTitleCode: "2FlOeR5pd9",
  payrollTitle: "sVmpq6tG9X",
  requestAcknowledged: "xKRU6vmYSY",
  timekeeperName: KUALI_RRSS_TIMEKEEPER_FORM_KEY,
  lastDayWorked: "ER1WhBzjcm",
  separationDate: "oEcp1xtQkj",
  terminationEffectiveDate: "DoWSfJhpRm",
  submittedTerminationTemplate: "6Ejy-1rfQJ",
  transactionNumber: "wPyuyY0wT0",
  finalPay: "8CXaCSIvx5",
  timekeeperComments: "J_upFRq074",
});

export const KUALI_RRSS_FINALIZATION_WIRE_ASSERTED: readonly KualiFinalizationFieldName[] =
  Object.freeze([
    "payrollTitleCode",
    "payrollTitle",
    "timekeeperName",
    "transactionNumber",
    "timekeeperComments",
  ]);

export const KualiFinalizationTargetSchema = z.strictObject({
  protectedBindings: SeparationsProtectedInputBindingsSchema.optional(),
  actionId: KualiActionIdSchema,
  documentNumber: KualiDocumentNumberSchema,
  emplId: EidSchema,
  variables: KualiFinalizationVariablesSchema,
});
export type KualiFinalizationTarget = z.infer<typeof KualiFinalizationTargetSchema>;

export const KualiSavedFinalizationProofSchema = z.strictObject({
  kind: z.literal("kuali-saved-finalization"),
  actionId: KualiActionIdSchema,
  documentNumber: KualiDocumentNumberSchema,
  observedEid: EidSchema,
  fields: KualiFinalizationFieldsSchema,
  source: z.literal("reload-read-back"),
});
export type KualiSavedFinalizationProof = z.infer<typeof KualiSavedFinalizationProofSchema>;

export const KualiFinalizationStagingSchema = z.strictObject({
  stagedPageState: z.literal(KUALI_RRSS_FINALIZATION_STAGED),
  actionId: KualiActionIdSchema,
  documentNumber: KualiDocumentNumberSchema,
  observedEid: EidSchema,
  previousFields: KualiObservedFinalizationFieldsSchema,
  stagedFields: KualiFinalizationFieldsSchema,
  observedDepartmentOptions: z.array(z.string().min(1)).min(1),
  observedAt: IsoInstantSchema,
});
export type KualiFinalizationStaging = z.infer<typeof KualiFinalizationStagingSchema>;

export const KualiFinalizationReadBackSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    proof: KualiSavedFinalizationProofSchema,
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("absent"),
    actionId: KualiActionIdSchema,
    documentNumber: KualiDocumentNumberSchema,
    observedEid: EidSchema,
    observedFields: KualiObservedFinalizationFieldsSchema,
    mismatches: z.array(KualiFinalizationMismatchSchema).min(1),
    observedAt: IsoInstantSchema,
  }),
  z.strictObject({
    state: z.literal("unknown"),
    reason: z.string().min(1),
    observedAt: IsoInstantSchema,
  }),
]);
export type KualiFinalizationReadBack = z.infer<typeof KualiFinalizationReadBackSchema>;
export const StageSeparationFinalizationOperationSchema = z.custom<(
  input: KualiFinalizationTarget,
) => Promise<KualiFinalizationStaging>>((value) => typeof value === "function");

export const ReadSavedSeparationFinalizationOperationSchema = z.custom<(
  input: KualiFinalizationTarget,
) => Promise<KualiFinalizationReadBack>>((value) => typeof value === "function");
